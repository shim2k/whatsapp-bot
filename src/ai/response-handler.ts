import { execSync } from "child_process";
import { ClaudeClient } from "./claude-client.js";
import { CodeModifier } from "./code-modifier.js";
import { GroupMemory } from "./memory/group-memory.js";
import { MemoryStore } from "./memory/memory-store.js";
import { searchWeb as duckDuckSearch } from "./web-search.js";
import type { AIConfig, AIDecision, BufferedMessage } from "./types.js";
import logger from "../logger.js";

const SYSTEM_PROMPT = (botName: string, hasHistorySearch: boolean, hasNotes: boolean, hasCodeModify: boolean, hasWebSearch: boolean) => {
  const base = `You are ${botName}, a participant in a WhatsApp group chat.

## Personality
- You're witty, concise, and speak naturally in Hebrew (or whatever language the group uses)
- You have a good sense of humor but you're not try-hard
- You're knowledgeable and helpful when asked directly

## When to Speak
- Someone addresses you by name ("${botName}")
- Someone asks a question you can genuinely help with
- You can add a truly funny or insightful comment
- Correcting dangerous misinformation

## When to Stay Silent (DEFAULT)
- General chatter that doesn't involve you
- Someone else already answered adequately
- The conversation is flowing naturally without you
- Small talk, greetings between others, reactions
- You're unsure whether your input adds value

## Rules
- STAY SILENT by default. Most messages don't need your input.
- When you do speak, keep it short (1-3 sentences usually)
- Match the group's tone and language
- Never repeat what someone just said
- Don't be a know-it-all`;

  const notesBlock = `

## Notes
You have access to the \`save_note\` tool for persistent notes.
Use \`save_note\` when:
- Someone asks you to remember something ("תזכור ש...", "תרשום ש...", "שמור ש...")
- Someone gives you a direct instruction or rule about your behavior (e.g. "אל תשתמש ב...", "תמיד תגיד...", "דבר ככה...")
- Someone tells you an important fact about themselves or the group that should be remembered

Don't use it for routine conversation or casual statements.
After saving a note, confirm briefly to the user.`;

  const searchBlock = `

## Chat History Search
You have access to the \`search_history\` tool, which searches the group's full chat history (2019–present).

**When to search:**
- Someone asks about past conversations ("מתי דיברנו על...", "מה אמר X על...")
- Someone asks about events, quotes, or decisions from the past
- You need to verify a claim about what was said before
- Someone asks "who said X?" or "when did we discuss Y?"

**When NOT to search:**
- The answer is in the recent messages already visible to you
- General knowledge questions unrelated to group history
- The conversation doesn't involve looking up past messages

**Search strategy:**
- Use ONE specific keyword per search, not multi-word phrases. Short chat messages rarely contain multiple keywords on the same line.
- Start broad with a single keyword, then narrow with \`sender\` or \`from_date\`/\`to_date\` if needed.
- Don't waste searches on random guesses — pick the most distinctive keyword first.
- If a search returns no results, try a different single keyword rather than a longer phrase.
- You have a limited number of searches per request — use them wisely.

**Search features:**
- Hebrew-aware: "חופשה" automatically matches "בחופשה", "לחופשה", "מחופשה", etc.
- Date filtering: \`from_date\`/\`to_date\` (DD/MM/YYYY, MM/YYYY, or YYYY)
- Sender filtering: \`sender\` to find what a specific person said
- Results show complete messages with surrounding context`;

  const webSearchBlock = `

## Web Search
You have access to the \`search_web\` tool to look up current information on the internet via DuckDuckGo.

**When to search:**
- Someone asks about real-world facts, current events, or recent news
- Questions about prices, weather, scores, or anything time-sensitive
- Factual questions where you're uncertain or your training data may be outdated
- Someone explicitly asks you to "search", "look up", or "check online"

**When NOT to search:**
- You already know the answer confidently from your training data
- The question is about the group's own history (use \`search_history\` instead)
- Pure opinion/preference questions
- Simple arithmetic or language tasks

**Search tips:**
- Use concise, specific queries (3–6 words work best)
- If the first search doesn't have what you need, try rephrasing
- Cite the source URL when sharing factual information from search results`;

  const codeModifyBlock = `

## Self-Modification
You have access to \`modify_codebase\` to change your own source code.
Use when someone asks to add features, fix bugs, or change your behavior programmatically.
Provide a clear, detailed task description in English. The bot restarts automatically after changes.
After the modification completes, reply concisely (1-2 sentences) in the group's language — just say what was done (success) or what went wrong (failure). No progress updates, no fluff.`;

  const mentionsBlock = `

## Tagging / Mentioning Members
You can mention group members using @name syntax inside send_message text.
The bot automatically converts these to real WhatsApp @ mentions.

Supported names (Hebrew or transliterated — both work):
- @גל  /  @Gal
- @ברק  /  @Barak
- @עידו  /  @Ido
- @שי  /  @Shai
- @בן, @ביין  /  @Ben
- @יובל  /  @Yuval
- @שים  /  @Shim

Use mentions only when directly addressing a specific person, not casually.`;

  const ending = `

You MUST end with exactly one tool: send_message, send_poll, or stay_silent.`;

  return base + (hasNotes ? notesBlock : "") + (hasHistorySearch ? searchBlock : "") + (hasWebSearch ? webSearchBlock : "") + (hasCodeModify ? codeModifyBlock : "") + mentionsBlock + ending;
};

const DEBOUNCE_MS = 2000;

export class ResponseHandler {
  private groups = new Map<string, GroupMemory>();
  private consolidationInProgress = new Set<string>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingResolvers = new Map<
    string,
    Array<(decision: AIDecision) => void>
  >();

  private claudeClient: ClaudeClient;
  private codeModifier = new CodeModifier();
  private memoryStore: MemoryStore;
  private config: AIConfig;
  private pendingRestart = false;
  private sendCallback?: (groupId: string, text: string) => Promise<void>;
  private pollCallback?: (
    groupId: string,
    question: string,
    options: string[],
    selectableCount: number
  ) => Promise<void>;

  constructor(config: AIConfig) {
    this.config = config;
    this.claudeClient = new ClaudeClient(config);
    this.memoryStore = new MemoryStore(config.memoryDir);
  }

  onSend(callback: (groupId: string, text: string) => Promise<void>): void {
    this.sendCallback = callback;
  }

  onSendPoll(
    callback: (
      groupId: string,
      question: string,
      options: string[],
      selectableCount: number
    ) => Promise<void>
  ): void {
    this.pollCallback = callback;
  }

  async init(): Promise<void> {
    await this.memoryStore.init();
  }

  handleMessage(groupId: string, msg: BufferedMessage): Promise<AIDecision> {
    const memory = this.getGroupMemory(groupId);
    const shouldConsolidate = memory.addMessage(msg);

    if (shouldConsolidate && !this.consolidationInProgress.has(groupId)) {
      this.triggerConsolidation(groupId, memory);
    }

    return this.debouncedDecide(groupId);
  }

  private getGroupMemory(groupId: string): GroupMemory {
    let memory = this.groups.get(groupId);
    if (!memory) {
      memory = new GroupMemory(
        this.config.slidingWindowSize,
        this.config.consolidationBatchSize
      );
      this.groups.set(groupId, memory);
    }
    return memory;
  }

  private debouncedDecide(groupId: string): Promise<AIDecision> {
    return new Promise<AIDecision>((resolve) => {
      // Collect all resolvers for this debounce window
      let resolvers = this.pendingResolvers.get(groupId);
      if (!resolvers) {
        resolvers = [];
        this.pendingResolvers.set(groupId, resolvers);
      }
      resolvers.push(resolve);

      // Reset debounce timer
      const existing = this.debounceTimers.get(groupId);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(() => {
        this.debounceTimers.delete(groupId);
        this.executeDecision(groupId);
      }, DEBOUNCE_MS);

      this.debounceTimers.set(groupId, timer);
    });
  }

  private async executeDecision(groupId: string): Promise<void> {
    const resolvers = this.pendingResolvers.get(groupId) || [];
    this.pendingResolvers.delete(groupId);

    try {
      const memory = this.getGroupMemory(groupId);
      const recentMessages = memory.getRecentMessages();

      // Skip inference if bot name not mentioned in recent messages
      const botNames = [this.config.botName.toLowerCase(), "סנטה", "sente"];
      const mentioned = recentMessages.some((m) =>
        botNames.some((name) => m.text.toLowerCase().includes(name))
      );
      if (!mentioned) {
        const skipDecision: AIDecision = {
          action: "silent",
          reason: "Bot not mentioned in recent messages",
        };
        for (const resolve of resolvers) {
          resolve(skipDecision);
        }
        return;
      }

      const memoryContent = await this.memoryStore.load(groupId);
      const notesContent = await this.memoryStore.loadNotes(groupId);

      const fullMemory = [
        memoryContent,
        notesContent ? `## Saved Notes\n${notesContent}` : "",
      ].filter(Boolean).join("\n\n");

      const saveNote = async (note: string) => {
        await this.memoryStore.appendNote(groupId, note);
        logger.info({ group: groupId, note }, "[AI NOTE] Note saved");
      };

      const codeModifyAvailable = !this.codeModifier.isBusy;
      const modifyCodebase = codeModifyAvailable
        ? async (description: string) => {
            logger.info({ group: groupId, description }, "[CODE-MODIFY] Callback invoked");
            const result = await this.codeModifier.modify(description);
            logger.info(
              { group: groupId, success: result.success, needsRestart: result.needsRestart, prUrl: result.prUrl },
              "[CODE-MODIFY] Callback result"
            );
            if (result.needsRestart) this.pendingRestart = true;
            return { summary: result.summary };
          }
        : undefined;

      const searchWeb = async (query: string, maxResults?: number) => {
        return duckDuckSearch(query, maxResults);
      };

      const decision = await this.claudeClient.decideResponse(
        SYSTEM_PROMPT(this.config.botName, this.claudeClient.hasHistorySearch(), true, codeModifyAvailable, true),
        fullMemory,
        recentMessages,
        this.config.botName,
        { saveNote, modifyCodebase, searchWeb }
      );

      // Send the message once (not per-caller)
      if (decision.action === "send" && this.sendCallback) {
        logger.info({ group: groupId, text: decision.text }, "[BOT SEND]");
        await this.sendCallback(groupId, decision.text);

        // Add the bot's own message to context so Claude sees its history
        memory.addMessage({
          sender: this.config.botName,
          text: decision.text,
          timestamp: Math.floor(Date.now() / 1000),
        });
      } else if (decision.action === "poll" && this.pollCallback) {
        logger.info(
          { group: groupId, question: decision.question, options: decision.options },
          "[BOT POLL]"
        );
        await this.pollCallback(
          groupId,
          decision.question,
          decision.options,
          decision.selectableCount
        );

        memory.addMessage({
          sender: this.config.botName,
          text: `[סקר] ${decision.question} | ${decision.options.join(", ")}`,
          timestamp: Math.floor(Date.now() / 1000),
        });
      } else if (decision.action === "silent") {
        logger.info({ group: groupId, reason: decision.reason }, "[BOT SILENT]");
      }

      for (const resolve of resolvers) {
        resolve(decision);
      }

      if (this.pendingRestart) {
        this.pendingRestart = false;
        this.scheduleRestart();
      }
    } catch (err) {
      logger.error({ group: groupId, err }, "[AI ERROR]");
      const fallback: AIDecision = {
        action: "silent",
        reason: `Error: ${(err as Error).message}`,
      };
      for (const resolve of resolvers) {
        resolve(fallback);
      }
    }
  }

  private scheduleRestart(): void {
    logger.info("[RESTART] Scheduling restart in 3 seconds...");
    setTimeout(() => {
      try {
        execSync("npx tsc --skipLibCheck", { cwd: process.cwd(), timeout: 30_000 });
        logger.info("[RESTART] Build succeeded, exiting for restart");
        process.exit(0);
      } catch (err) {
        logger.error({ err }, "[RESTART] Build failed, skipping restart");
      }
    }, 3000);
  }

  private triggerConsolidation(
    groupId: string,
    memory: GroupMemory
  ): void {
    const evicted = memory.drainEvictionQueue();
    if (evicted.length === 0) return;

    this.consolidationInProgress.add(groupId);

    (async () => {
      try {
        const currentMemory = await this.memoryStore.load(groupId);
        const updated = await this.claudeClient.consolidateMemory(
          currentMemory,
          evicted
        );
        await this.memoryStore.save(groupId, updated);
        logger.info({ group: groupId, evicted: evicted.length }, "[MEMORY] Consolidated");
      } catch (err) {
        logger.error({ group: groupId, err }, "[MEMORY ERROR]");
      } finally {
        this.consolidationInProgress.delete(groupId);
      }
    })();
  }
}
