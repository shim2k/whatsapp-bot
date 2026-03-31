# Self-Modifying Bot — Work Progress

## Feature Overview
Bot can modify its own codebase when WhatsApp group members request changes. Uses Claude Agent SDK to invoke Claude Code, validates the TypeScript build, creates a PR, merges it, and restarts.

## Files
- `src/ai/code-modifier.ts` — **NEW** — CodeModifier service (Agent SDK `query()`, git workflow, build validation)
- `src/ai/claude-client.ts` — **MODIFIED** — Added `modify_codebase` intermediate tool + handler
- `src/ai/response-handler.ts` — **MODIFIED** — Wired modifyCodebase callback, system prompt section, scheduleRestart()
- `package.json` — Added `@anthropic-ai/claude-agent-sdk` dependency

## Flow
1. User sends request in WhatsApp (e.g. "סנטה, תוסיף פיצ'ר...")
2. Claude decides to call `modify_codebase` tool with task description
3. Bot sends "עובד על זה, רגע..." progress message
4. `CodeModifier` invokes Claude Code via Agent SDK (bypass permissions, $5 budget, 50 turns)
5. Validates build with `npx tsc`
6. Git: branch → commit → push → `gh pr create` → `gh pr merge --squash` → checkout main
7. Claude responds to group concisely in Hebrew (1-3 sentences)
8. Bot rebuilds and restarts via `process.exit(0)` (PM2 auto-restarts)

## EC2 Prod Setup (3.95.154.18)
- [x] `@anthropic-ai/claude-agent-sdk` installed via npm
- [x] Git repo initialized at `/home/ec2-user/whatsapp-bot` tracking `origin/main`
- [x] `gh` CLI installed (v2.67.0) at `/usr/local/bin/gh`
- [x] `GH_TOKEN` in `.env` (dotenv loads it → process.env → inherited by child processes)
- [x] `GH_TOKEN` in `~/.bashrc` for interactive SSH use
- [x] Git credentials configured (`credential.helper store` + `~/.git-credentials`)
- [x] Git user: "Sante Bot" <bot@sante.dev>
- [x] `claude` CLI available via `npx @anthropic-ai/claude-code`

## Bugs Found & Fixed
1. **No git repo on EC2** — deploy uses tar/scp, not git clone → initialized repo manually
2. **No `gh` CLI** → installed binary from GitHub releases
3. **No GitHub auth** → set up GH_TOKEN + git credentials
4. **`PROJECT_ROOT` wrong** — `dirname(dirname(...))` only went up to `dist/`, not project root → fixed with `resolve(..., "..", "..")`
5. **`yarn` not on EC2** — `yarn build` failed → changed to `npx tsc` in both `code-modifier.ts` and `response-handler.ts`
6. **Deploy overwrites `.env`** → added `GH_TOKEN` to local `.env` so it persists across deploys

## Current Status
- **Local**: All changes compile clean (`npx tsc --noEmit` passes)
- **Prod**: Last deploy was BEFORE the `yarn build` → `npx tsc` fix
- **NEXT STEP**: Deploy the `npx tsc` fix and test the feature end-to-end

## What to Test
Send in WhatsApp: "סנטה, תשנה את השיסטם פרומפט שלך שאתה לופי מוואן פיס" (or any modification request)
Expected:
1. Bot sends "עובד על זה, רגע..."
2. Claude Code modifies files
3. `npx tsc` validates build
4. PR created + merged on GitHub
5. Bot responds with summary in Hebrew
6. Bot restarts with new code

## Deploy Command
```bash
bash /Users/shimrazilov/whatsapp-bot/deploy.sh
```

## Uncommitted Local Changes
- `src/ai/code-modifier.ts` — `yarn build` → `npx tsc`, PROJECT_ROOT fix
- `src/ai/response-handler.ts` — `yarn build` → `npx tsc`, Hebrew progress msg, system prompt tweaks

## Resume Instructions
If conversation hits context limit, start a new chat and say:
> "Read /Users/shimrazilov/whatsapp-bot/WORK_PROGRESS.md and continue where we left off"
