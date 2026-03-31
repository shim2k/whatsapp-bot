import "dotenv/config";
import { readFile, writeFile, mkdir } from "fs/promises";
import { join } from "path";
import Anthropic from "@anthropic-ai/sdk";

// --- Config ---
const CHAT_HISTORY_PATH = "/Users/shimrazilov/Desktop/group_chat_history.txt";
const GROUP_ID = "972556641685-1568479342@g.us";
const MEMORY_DIR = process.env.AI_MEMORY_DIR || "./data/memory";
const MODEL = process.env.AI_CONSOLIDATION_MODEL || "claude-sonnet-4-6";
const LAST_N_MESSAGES = 10_000;
const BATCH_SIZE = 500;

// --- Types ---
interface ParsedMessage {
  date: string;
  sender: string;
  text: string;
}

// --- Parse WhatsApp export ---
function parseMessages(raw: string): ParsedMessage[] {
  const lines = raw.split("\n");
  const messages: ParsedMessage[] = [];
  const msgRegex = /^\[(\d{2}\/\d{2}\/\d{4}, \d{1,2}:\d{2}:\d{2})\] ([^:]+): (.+)$/;

  let current: ParsedMessage | null = null;

  for (const line of lines) {
    // Strip zero-width chars that WhatsApp adds
    const clean = line.replace(/[\u200e\u200f\u202a\u202c]/g, "").trim();
    if (!clean) continue;

    const match = clean.match(msgRegex);
    if (match) {
      // Flush previous
      if (current) messages.push(current);
      current = { date: match[1], sender: match[2], text: match[3] };
    } else if (current) {
      // Continuation line
      current.text += "\n" + clean;
    }
  }
  if (current) messages.push(current);

  return messages;
}

function isUsefulMessage(msg: ParsedMessage): boolean {
  const dominated = /^(image|video|sticker|audio|GIF|document|Contact card) omitted$/i;
  const system = /^(Messages and calls are end-to-end encrypted|You deleted this message|This message was deleted|.+ created this group|.+ added .+|.+ left|.+ changed the|.+ removed .+)/;
  if (dominated.test(msg.text.trim())) return false;
  if (system.test(msg.text.trim())) return false;
  return true;
}

// --- Consolidation ---
async function consolidate(
  client: Anthropic,
  currentMemory: string,
  batch: ParsedMessage[],
  batchNum: number,
  totalBatches: number
): Promise<string> {
  const formatted = batch
    .map((m) => `[${m.date}] ${m.sender}: ${m.text}`)
    .join("\n");

  const prompt = `You are a memory consolidation assistant for a WhatsApp group chat bot named "Sante/סנטה".

Your job is to update the group's memory document based on a batch of messages from the chat history.

## Current Memory
${currentMemory || "(empty — this is the first batch)"}

## Messages to Process (batch ${batchNum}/${totalBatches})
${formatted}

## Instructions
Update the memory document in Hebrew markdown with these sections:
- **אנשים (People)**: Key participants — names, nicknames, personality traits, roles in the group, relationships
- **נושאים (Topics)**: Recurring discussion threads, interests, activities the group does together
- **עובדות חשובות (Important Facts)**: Decisions made, important events, links, shared knowledge
- **הקשר וויבים (Context & Vibes)**: Group dynamics, inside jokes, recurring memes, tone, how people interact

Rules:
- Keep it concise but rich — this is a reference document, not a transcript
- Merge new info with existing content, don't just append
- Remove or update information that has changed
- Write primarily in Hebrew (the group's language)
- Capture inside jokes, slang, and group culture — this is what makes the bot feel like a real member
- Maximum ~800 words
- This is batch ${batchNum} of ${totalBatches} — later batches have more recent (and thus more relevant) info

Return ONLY the updated markdown document, nothing else.`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  });

  const textBlock = response.content.find((b) => b.type === "text");
  return textBlock ? textBlock.text : currentMemory;
}

// --- Main ---
async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY is required in .env");
    process.exit(1);
  }

  console.log(`Reading chat history from ${CHAT_HISTORY_PATH}...`);
  const raw = await readFile(CHAT_HISTORY_PATH, "utf-8");

  console.log("Parsing messages...");
  const allMessages = parseMessages(raw);
  console.log(`Total parsed messages: ${allMessages.length}`);

  // Take last N and filter
  const recent = allMessages.slice(-LAST_N_MESSAGES);
  const useful = recent.filter(isUsefulMessage);
  console.log(`Last ${LAST_N_MESSAGES} messages → ${useful.length} useful (after filtering)`);
  console.log(`Date range: ${useful[0]?.date} → ${useful[useful.length - 1]?.date}`);

  // Split into batches
  const batches: ParsedMessage[][] = [];
  for (let i = 0; i < useful.length; i += BATCH_SIZE) {
    batches.push(useful.slice(i, i + BATCH_SIZE));
  }
  console.log(`Processing ${batches.length} batches of ~${BATCH_SIZE} messages each\n`);

  const client = new Anthropic({ apiKey });
  let memory = "";

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    console.log(
      `[${i + 1}/${batches.length}] Processing ${batch.length} messages (${batch[0].date} → ${batch[batch.length - 1].date})...`
    );

    memory = await consolidate(client, memory, batch, i + 1, batches.length);
    console.log(`  ✓ Memory updated (${memory.length} chars)\n`);
  }

  // Write to disk
  await mkdir(MEMORY_DIR, { recursive: true });
  const safeId = GROUP_ID.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outPath = join(MEMORY_DIR, `${safeId}.md`);
  await writeFile(outPath, memory, "utf-8");

  console.log(`\nDone! Memory written to ${outPath}`);
  console.log(`\n--- Preview (first 500 chars) ---\n${memory.slice(0, 500)}...`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
