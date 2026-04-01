import Anthropic from "@anthropic-ai/sdk";
import type { AIConfig, AIDecision, BufferedMessage } from "./types.js";
import { HistorySearcher } from "./history-search.js";
import { searchWeb, formatSearchResults } from "./web-search.js";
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

const CLAUDE_TOOL: Anthropic.Tool = {
  name: "claude",
  description:
    "Run Claude Code to perform any task: modify code, research, analyze files, run commands, etc. Claude Code operates in the bot's project directory with full access.",
  input_schema: {
    type: "object" as const,
    properties: {
      prompt: {
        type: "string",
        description:
          "A clear, detailed prompt in English describing what Claude Code should do.",
      },
    },
    required: ["prompt"],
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
    "Search the web using DuckDuckGo. Use when you need current information, news, facts, prices, weather, or anything that requires up-to-date external knowledge not available in the chat history.",
  input_schema: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description:
          "The search query. Be specific and concise — treat it like a search engine query. English or Hebrew both work.",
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
      runClaude?: (prompt: string) => Promise<{ summary: string }>;
      searchWeb?: (query: string) => Promise<string>;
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
    const hasClaude = !!toolCallbacks?.runClaude;
    const hasWebSearch = !!toolCallbacks?.searchWeb;
    const intermediateTools: Anthropic.Tool[] = [
      ...(hasWebSearch ? [SEARCH_WEB_TOOL] : []),
      ...(hasSearch ? [SEARCH_TOOL] : []),
      ...(hasSaveNote ? [SAVE_NOTE_TOOL] : []),
      ...(hasClaude ? [CLAUDE_TOOL] : []),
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
      runClaude?: (prompt: string) => Promise<{ summary: string }>;
      searchWeb?: (query: string) => Promise<string>;
    }
  ): Promise<Anthropic.ToolResultBlockParam[]> {
    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const block of response.content) {
      if (block.type !== "tool_use") continue;

      if (block.name === "search_web" && toolCallbacks?.searchWeb) {
        const input = block.input as { query: string };

        logger.info(
          { query: input.query, iteration },
          "[WEB SEARCH] Claude requested web search"
        );

        const result = await toolCallbacks.searchWeb(input.query);

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: result,
        });
      }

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

      if (block.name === "claude" && toolCallbacks?.runClaude) {
        const input = block.input as { prompt: string };

        logger.info(
          { prompt: input.prompt, iteration },
          "[AI CLAUDE] Running Claude Code"
        );

        const result = await toolCallbacks.runClaude(input.prompt);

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

  async summarizeFiveDayPeriod(
    rawConversation: string,
    existingSummary: string,
    periodStart: Date,
    periodEnd: Date
  ): Promise<string> {
    const prompt = `You are a memory summarization assistant for a WhatsApp group chat bot.

Summarize the following 5-day conversation period into a concise bullet-point summary.

## Period
${periodStart.toLocaleDateString("he-IL")} — ${periodEnd.toLocaleDateString("he-IL")}

## Existing Summary (previous periods)
${existingSummary || "(none)"}

## Raw Conversation
${rawConversation}

## Instructions
Produce a 100-200 word bullet-point summary covering:
- Key discussions and topics
- Notable events or decisions
- Group dynamics and interactions
- Action items or plans mentioned

Rules:
- Write in the same language the group uses (likely Hebrew)
- Be concise — focus on what matters
- Don't repeat information already in the existing summary
- Return ONLY the bullet points, no headers or extra formatting`;

    const response = await this.client.messages.create({
      model: this.consolidationModel,
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    });

    const textBlock = response.content.find((b) => b.type === "text");
    return textBlock ? textBlock.text : "";
  }
}
