import { readFile, writeFile, mkdir } from "fs/promises";
import { exec } from "child_process";
import { dirname } from "path";
import Anthropic from "@anthropic-ai/sdk";
import logger from "../logger.js";

export interface DailySummary {
  date: string;        // YYYY-MM-DD
  bullets: string[];   // Hebrew bullet points
  generatedAt: number; // Unix timestamp
}

type SummariesMap = Record<string, DailySummary>;

export class DailySummaryStore {
  private filePath: string;
  private summaries: SummariesMap = {};
  private client: Anthropic;
  private model: string;
  private historyFile: string;
  private initialized = false;

  constructor(
    summariesFile: string,
    apiKey: string,
    model: string,
    historyFile: string
  ) {
    this.filePath = summariesFile;
    this.client = new Anthropic({ apiKey });
    this.model = model;
    this.historyFile = historyFile;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    await this.load();
    this.initialized = true;
  }

  private async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf-8");
      this.summaries = JSON.parse(raw) as SummariesMap;
    } catch {
      this.summaries = {};
    }
  }

  private async persist(): Promise<void> {
    await writeFile(
      this.filePath,
      JSON.stringify(this.summaries, null, 2),
      "utf-8"
    );
  }

  private getMessagesForDay(date: Date): Promise<string> {
    if (!this.historyFile) return Promise.resolve("");
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const yyyy = date.getFullYear();
    const dateStr = `${dd}/${mm}/${yyyy},`;
    return new Promise((resolve) => {
      exec(
        `grep -F "${dateStr}" "${this.historyFile}" 2>/dev/null || true`,
        { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 },
        (_err, stdout) => {
          resolve(stdout ? stdout.toString().trim() : "");
        }
      );
    });
  }

  async generateSummary(date: Date): Promise<DailySummary | null> {
    const dateKey = this.toDateKey(date);
    const messages = await this.getMessagesForDay(date);
    if (!messages) {
      logger.info(
        { date: dateKey },
        "[DAILY-SUMMARY] No messages found for day, skipping"
      );
      return null;
    }

    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const yyyy = date.getFullYear();

    logger.info(
      { date: dateKey, lines: messages.split("\n").length },
      "[DAILY-SUMMARY] Generating summary"
    );

    const prompt = `You are summarizing a WhatsApp group chat for a specific day.

## Messages from ${dd}/${mm}/${yyyy}
${messages.slice(0, 30_000)}

## Task
Write a concise Hebrew summary of what happened in the group on this day.
Focus on: key topics discussed, decisions made, jokes or funny moments, notable events.

Rules:
- Write in Hebrew
- Use 3-8 bullet points, each starting with "- "
- Be concise — each bullet max 1-2 sentences
- Skip trivial small talk unless nothing else happened
- Return ONLY the bullet points, nothing else`;

    try {
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      });

      const textBlock = response.content.find((b) => b.type === "text");
      if (!textBlock || textBlock.type !== "text") return null;

      const bullets = textBlock.text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("-"));

      if (bullets.length === 0) return null;

      const summary: DailySummary = {
        date: dateKey,
        bullets,
        generatedAt: Math.floor(Date.now() / 1000),
      };

      this.summaries[dateKey] = summary;
      await this.persist();
      logger.info(
        { date: dateKey, bulletCount: bullets.length },
        "[DAILY-SUMMARY] Saved"
      );
      return summary;
    } catch (err) {
      logger.error({ date: dateKey, err }, "[DAILY-SUMMARY] Error generating summary");
      return null;
    }
  }

  async ensurePastDays(days = 5): Promise<void> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 1; i <= days; i++) {
      const date = new Date(today);
      date.setDate(today.getDate() - i);
      const key = this.toDateKey(date);
      if (!this.summaries[key]) {
        await this.generateSummary(date);
      }
    }
  }

  getSummariesBlock(days = 5): string {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const available: DailySummary[] = [];
    for (let i = 1; i <= days; i++) {
      const date = new Date(today);
      date.setDate(today.getDate() - i);
      const key = this.toDateKey(date);
      const summary = this.summaries[key];
      if (summary) available.push(summary);
    }

    if (available.length === 0) return "";

    const lines: string[] = ["## סיכומי ימים אחרונים (Daily Summaries)"];
    for (const summary of available) {
      const [yyyy, mm, dd] = summary.date.split("-");
      lines.push(`### ${dd}/${mm}/${yyyy}`);
      lines.push(...summary.bullets);
      lines.push("");
    }

    return lines.join("\n").trim();
  }

  scheduleMidnightJob(days = 5): void {
    const msUntilMidnight = (): number => {
      const now = new Date();
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      return midnight.getTime() - now.getTime();
    };

    const runDaily = async (): Promise<void> => {
      logger.info("[DAILY-SUMMARY] Running midnight summary generation");
      try {
        await this.ensurePastDays(days);
      } catch (err) {
        logger.error({ err }, "[DAILY-SUMMARY] Midnight job error");
      }
      setTimeout(() => {
        runDaily().catch(() => undefined);
      }, msUntilMidnight());
    };

    setTimeout(() => {
      runDaily().catch(() => undefined);
    }, msUntilMidnight());
    logger.info(
      { msUntilMidnight: msUntilMidnight() },
      "[DAILY-SUMMARY] Midnight job scheduled"
    );
  }

  private toDateKey(date: Date): string {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }
}
