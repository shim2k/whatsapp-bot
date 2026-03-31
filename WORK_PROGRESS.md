# Init Memory — Work Progress

## Goal
Process the group chat history file (32MB, ~431K lines, Sep 2019 → Mar 2026) through Claude to create an initial memory.md file for the bot. The bot's continuous consolidation pipeline will then keep it updated going forward.

## Chat History
- **File**: `/Users/shimrazilov/Desktop/group_chat_history.txt`
- **Format**: `[DD/MM/YYYY, HH:MM:SS] Sender: message text` (WhatsApp export)
- **Lines**: ~431,000
- **Group**: `972556641685-1568479342@g.us` ("אני לא רואה אותך בתפריט")
- **People seen**: Shim, Ben Arcane, Gal, Barak Raz, Ido Lamer, Shai Gorilla, ~ Sente (the bot)

## Architecture Verification
The bot's continuous memory system is confirmed working:
- `ResponseHandler` adds messages to a `RingBuffer(50)` per group
- When 25+ messages evict → `ClaudeClient.consolidateMemory()` runs in background
- Memory stored at `data/memory/<sanitized-groupId>.md` via `MemoryStore`
- On each response decision, memory.md is loaded and included in context
- **This means**: once we seed the initial memory.md, the bot will keep it updated automatically

## Plan
1. [x] Verify architecture supports continuous memory updates
2. [x] Create `src/scripts/init-memory.ts`
3. [x] Consolidate memory manually (read chat history + wrote memory.md directly, without Claude API)
4. [x] Verify the resulting memory.md is comprehensive and well-structured
5. [ ] Test with `yarn dev` — bot should have full group context from day one

## Key Decisions
- **Scope**: Last 10,000 messages only (not all 400K) — from ~Mar 13, 2026
- **Batch size**: 500 messages per consolidation call (~20 batches)
- **Model**: Uses `AI_CONSOLIDATION_MODEL` from .env (currently `claude-sonnet-4-6`)
- **Memory format**: Hebrew markdown (People, Topics, Facts, Context & Vibes)
- **Skip**: system messages, "image/video/sticker omitted", "deleted this message"
- **Script**: `src/scripts/init-memory.ts`

## Resume Instructions
If conversation hits context limit, start a new chat and say:
> "Read /Users/shimrazilov/whatsapp-bot/WORK_PROGRESS.md and continue where we left off"
