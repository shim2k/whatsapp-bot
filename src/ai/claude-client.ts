import Anthropic from "@anthropic-ai/sdk";
import type { AIConfig, AIDecision, BufferedMessage } from "./types.js";
import { HistorySearcher } from "./history-search.js";
import logger from "../logger.js";

const TERMINAL_TOOLS: Anthropic.Tool[] = [
  {
    name: "send_message",
    description: "Send a message to the group chat.",
    input_schema: {
      type: "object" as const,
      properties: {
        text: {
          type: "string",
          description: "The message text to send.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "send_poll",
    description:
      "Create a poll in the group chat. Use when a vote, survey, or group decision would be helpful.",
    input_schema: {
      type: "object" as const,
      properties: {
        question: {
          type: "string",
          description: "The poll question.",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Poll answer options (2–12 choices).",
        },
        selectable_count: {
          type: "number",
          description:
            "How many options each person can select. 1 for single-choice (default), higher for multi-select.",
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "stay_silent",
    description:
      "Choose not to respond. Use this when the conversation doesn't need the bot's input.",
    input_schema: {
      type: "object" as const,
      properties: {
        reason: {
          type: "string",
          description: "Brief reason for staying silent (for debugging logs).",
        },
      },
      required: ["reason"],
    },
  },
];

const MODIFY_CODEBASE_TOOL: Anthropic.Tool = {
  name: "modify_codebase",
  description:
    "Modify the bot's own source code using Claude Code. Use when someone asks to add a feature, fix a bug, or change behavior.",
  input_schema: {
    type: "object" as const,
    properties: {
      task_description: {
        type: "string",
        description:
          "A clear, detailed description in English of what code changes to make.",
      },
    },
    required: ["task_description"],
  },
};

const SAVE_NOTE_TOOL: Anthropic.Tool = {
  name: "save_note",
  description:
    "Save a note to the group's persistent memory when someone explicitly asks you to remember something.",
  input_schema: {
    type: "object" as const,
    properties: {
      note: {
        type: "string",
        description: "The note to save.",
      },
    },
    required: ["note"],
  },
};

const SEARCH_WEB_TOOL: Anthropic.Tool = {
  name: "search_web",
  description:
    "Search the internet via DuckDuckGo for current information, news, facts, or anything not in the chat history. Use when someone asks about real-world facts, recent events, or any topic that benefits from up-to-date web results.",
  input_schema: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description: "The search query. Keep it concise and specific for best results.",
      },
      max_results: {
        type: "number",
        description: "Maximum number of results to return (1–10, default 8).",
      },
    },
    required: ["query"],
  },
};

const SEARCH_TOOL: Anthropic.Tool = {
  name: "search_history",
  description:
    "Search the group's full chat history (2019–present). Hebrew-aware: automatically matches words with common prefixes (ב,ה,ו,ל,מ,ש,כ). Returns complete messages with surrounding context.",
  input_schema: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description:
          "Search term or phrase. Hebrew prefixes are expanded automatically (e.g. 'חופשה' also matches 'בחופשה', 'לחופשה'). For multi-word queries, all words must appear on the same line.",
      },
      sender: {
        type: "string",
        description:
          "Filter results to match groups containing messages from this sender.",
      },
      from_date: {
        type: "string",
        description:
          "Start date filter (inclusive). Formats: DD/MM/YYYY, MM/YYYY, or YYYY.",
      },
      to_date: {
        type: "string",
        description:
          "End date filter (inclusive). Formats: DD/MM/YYYY, MM/YYYY, or YYYY.",
      },
      max_results: {
        type: "number",
        description:
          "Maximum match groups to return (default 30). Use fewer for broad queries.",
      },
    },
    required: ["query"],
  },
};

export class ClaudeClient {
  private client: Anthropic;
  private responseModel: string;
  private consolidationModel: string;
  private historySearcher: HistorySearcher;
  private maxSearchIterations: number;

  constructor(config: AIConfig) {
    this.client = new Anthropic({
      apiKey: config.anthropicApiKey,
      timeout: 60_000, // 60s timeout per request
    });
    this.responseModel = config.responseModel;
    this.consolidationModel = config.consolidationModel;
    this.historySearcher = new HistorySearcher(config.chatHistoryFile || "");
    this.maxSearchIterations = config.maxSearchIterations ?? 5;
  }

  hasHistorySearch(): boolean {
    return this.historySearcher.isAvailable();
  }

  async decideResponse(
    systemPrompt: string,
    memoryContent: string,
    recentMessages: BufferedMessage[],
    botName: string,
    toolCallbacks?: {
      saveNote?: (note: string) => Promise<void>;
      modifyCodebase?: (description: string) => Promise<{ summary: string }>;
      searchWeb?: (query: string, maxResults?: number) => Promise<string>;
    }
  ): Promise<AIDecision> {
    const formattedMessages = recentMessages
      .map(
        (m) =>
          `[${new Date(m.timestamp * 1000).toLocaleTimeString("he-IL")}] ${m.sender}: ${m.text}`
      )
      .join("\n");

    const userContent = [
      memoryContent
        ? `## Group Memory\n${memoryContent}\n\n`
        : "",
      `## Recent Messages\n${formattedMessages}`,
    ]
      .filter(Boolean)
      .join("");

    const hasSearch = this.historySearcher.isAvailable();
    const hasSaveNote = !!toolCallbacks?.saveNote;
    const hasModifyCodebase = !!toolCallbacks?.modifyCodebase;
    const hasSearchWeb = !!toolCallbacks?.searchWeb;
    const intermediateTools: Anthropic.Tool[] = [
      ...(hasSearch ? [SEARCH_TOOL] : []),
      ...(hasSearchWeb ? [SEARCH_WEB_TOOL] : []),
      ...(hasSaveNote ? [SAVE_NOTE_TOOL] : []),
      ...(hasModifyCodebase ? [MODIFY_CODEBASE_TOOL] : []),
    ];
    const allTools = [...intermediateTools, ...TERMINAL_TOOLS];

    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: userContent },
    ];

    // Phase 1: Agentic search loop — Claude can search up to maxSearchIterations times
    for (let iteration = 0; iteration < this.maxSearchIterations; iteration++) {
      logger.info({ iteration, model: this.responseModel, msgCount: messages.length }, "[AI] Calling Claude API");
      const startMs = Date.now();
      const response = await this.client.messages.create({
        model: this.responseModel,
        max_tokens: 2048,
        system: systemPrompt,
        tool_choice: { type: "any" },
        tools: allTools,
        messages,
      });
      logger.info(
        { iteration, durationMs: Date.now() - startMs, stopReason: response.stop_reason, contentTypes: response.content.map(b => b.type) },
        "[AI] Claude API responded"
      );

      const decision = this.extractTerminalDecision(response, iteration);
      if (decision) return decision;

      const toolResults = await this.processIntermediateTools(
        response,
        iteration,
        toolCallbacks
      );

      if (toolResults.length > 0) {
        messages.push({ role: "assistant", content: response.content });
        messages.push({ role: "user", content: toolResults });
      } else {
        // Check if Claude returned text without any tool — use it directly
        const textFallback = response.content.find((b) => b.type === "text");
        if (textFallback && textFallback.text.trim()) {
          logger.warn({ iteration }, "[AI] No tool call in loop, using text content as response");
          return { action: "send", text: textFallback.text };
        }
        logger.warn({ iteration }, "[AI] No recognized tool in response, forcing terminal");
        break;
      }
    }

    // Phase 2: Force terminal decision — only send_message / stay_silent available
    logger.info("[AI SEARCH] Search iterations exhausted, forcing terminal decision");
    const finalStartMs = Date.now();
    const finalResponse = await this.client.messages.create({
      model: this.responseModel,
      max_tokens: 2048,
      system: systemPrompt,
      tool_choice: { type: "any" },
      tools: TERMINAL_TOOLS,
      messages,
    });
    logger.info(
      { durationMs: Date.now() - finalStartMs, stopReason: finalResponse.stop_reason, contentTypes: finalResponse.content.map(b => b.type) },
      "[AI] Forced terminal API responded"
    );

    const finalDecision = this.extractTerminalDecision(finalResponse, this.maxSearchIterations);
    if (finalDecision) return finalDecision;

    // Fallback: if Claude returned text but no tool call, use the text as a response
    const textBlock = finalResponse.content.find((b) => b.type === "text");
    if (textBlock && textBlock.text.trim()) {
      logger.warn(
        { stopReason: finalResponse.stop_reason, text: textBlock.text.slice(0, 200) },
        "[AI] No tool call in forced terminal, using text content as response"
      );
      return { action: "send", text: textBlock.text };
    }

    const toolNames = finalResponse.content
      .filter((b) => b.type === "tool_use")
      .map((b) => (b as Anthropic.ToolUseBlock).name);
    logger.error(
      {
        stopReason: finalResponse.stop_reason,
        contentTypes: finalResponse.content.map((b) => b.type),
        toolNames,
        content: JSON.stringify(finalResponse.content).slice(0, 500),
      },
      "[AI] Failed to get terminal decision even with forced tools"
    );
    return { action: "silent", reason: "Failed to get decision" };
  }

  private extractTerminalDecision(
    response: Anthropic.Message,
    iteration: number
  ): AIDecision | null {
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      if (block.name === "send_message") {
        const input = block.input as { text: string };
        if (iteration > 0) {
          logger.info({ iterations: iteration }, "[AI SEARCH] Completed agentic loop");
        }
        return { action: "send", text: input.text };
      }
      if (block.name === "send_poll") {
        const input = block.input as {
          question: string;
          options: string[];
          selectable_count?: number;
        };
        if (iteration > 0) {
          logger.info({ iterations: iteration }, "[AI SEARCH] Completed agentic loop");
        }
        return {
          action: "poll",
          question: input.question,
          options: input.options,
          selectableCount: input.selectable_count ?? 1,
        };
      }
      if (block.name === "stay_silent") {
        const input = block.input as { reason: string };
        if (iteration > 0) {
          logger.info({ iterations: iteration }, "[AI SEARCH] Completed agentic loop");
        }
        return { action: "silent", reason: input.reason };
      }
    }
    return null;
  }

  private async processIntermediateTools(
    response: Anthropic.Message,
    iteration: number,
    toolCallbacks?: {
      saveNote?: (note: string) => Promise<void>;
      modifyCodebase?: (description: string) => Promise<{ summary: string }>;
      searchWeb?: (query: string, maxResults?: number) => Promise<string>;
    }
  ): Promise<Anthropic.ToolResultBlockParam[]> {
    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const block of response.content) {
      if (block.type !== "tool_use") continue;

      if (block.name === "search_history") {
        const input = block.input as {
          query: string;
          sender?: string;
          from_date?: string;
          to_date?: string;
          max_results?: number;
        };

        logger.info(
          { query: input.query, sender: input.sender, iteration },
          "[AI SEARCH] Claude requested search"
        );

        const result = this.historySearcher.search(input);

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: [
            `Found ${result.match_count} match group(s)${result.truncated ? " (truncated to most recent)" : ""}.`,
            "",
            result.matches,
          ].join("\n"),
        });
      }

      if (block.name === "search_web" && toolCallbacks?.searchWeb) {
        const input = block.input as { query: string; max_results?: number };

        logger.info(
          { query: input.query, maxResults: input.max_results, iteration },
          "[AI WEB] Claude requested web search"
        );

        const result = await toolCallbacks.searchWeb(input.query, input.max_results);

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: result,
        });
      }

      if (block.name === "save_note" && toolCallbacks?.saveNote) {
        const input = block.input as { note: string };

        logger.info({ note: input.note, iteration }, "[AI NOTE] Saving note");

        await toolCallbacks.saveNote(input.note);

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: "Note saved successfully.",
        });
      }

      if (block.name === "modify_codebase" && toolCallbacks?.modifyCodebase) {
        const input = block.input as { task_description: string };

        logger.info(
          { task: input.task_description, iteration },
          "[AI CODE-MODIFY] Modifying codebase"
        );

        const result = await toolCallbacks.modifyCodebase(input.task_description);

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: result.summary,
        });
      }
    }

    return toolResults;
  }

  async consolidateMemory(
    currentMemory: string,
    evictedMessages: BufferedMessage[]
  ): Promise<string> {
    const formattedMessages = evictedMessages
      .map(
        (m) =>
          `[${new Date(m.timestamp * 1000).toLocaleTimeString("he-IL")}] ${m.sender}: ${m.text}`
      )
      .join("\n");

    const prompt = `You are a memory consolidation assistant for a WhatsApp group chat bot.

Your job is to update the group's memory document based on new messages that have scrolled out of the recent conversation window.

## Current Memory
${currentMemory || "(empty — this is the first consolidation)"}

## Messages to Process
${formattedMessages}

## Instructions
Update the memory document in markdown format with these sections:
- **People**: Key participants and notable traits/roles
- **Ongoing Topics**: Active discussion threads and their status
- **Important Facts**: Decisions made, links shared, important information
- **Context**: Group dynamics, inside jokes, recurring themes

Rules:
- Keep it concise — this is a reference document, not a transcript
- Merge new info with existing content, don't just append
- Remove outdated information
- Write in the same language the group uses (likely Hebrew)
- Maximum ~500 words

Return ONLY the updated markdown document, nothing else.`;

    const response = await this.client.messages.create({
      model: this.consolidationModel,
      max_tokens: 2048,
      messages: [{ role: "user", content: prompt }],
    });

    const textBlock = response.content.find((b) => b.type === "text");
    return textBlock ? textBlock.text : currentMemory;
  }
}
