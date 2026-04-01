import { query } from "@anthropic-ai/claude-agent-sdk";
import { execSync } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import logger from "../logger.js";

// import.meta.url → dist/ai/code-modifier.js (or src/ai/code-modifier.ts under tsx)
// Go up 3 levels from the file to reach the project root: ai/ → dist/ → project/
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SYSTEM_PROMPT = `You are modifying the source code of a WhatsApp group chat bot. The bot uses:
- TypeScript with ES modules (.js extensions in imports)
- Baileys for WhatsApp connectivity (src/whatsapp-client.ts)
- Express REST API (src/routes.ts)
- Anthropic SDK for AI responses (src/ai/claude-client.ts)
- Response orchestrator with debounce (src/ai/response-handler.ts)
- Per-group memory with ring buffer (src/ai/memory/)

Key files:
- src/index.ts — entry point
- src/config.ts — env-backed configuration (env vars with defaults)
- src/ai/types.ts — shared types
- src/logger.ts — pino logger

Rules:
- Only modify files under src/. NEVER touch .env, auth_state/, data/, or node_modules/
- To change config values (e.g. model name), change the DEFAULT in src/config.ts, NOT the .env file
- Keep existing code style: 2-space indent, double quotes, semicolons
- Use .js extensions in all import paths
- Test your changes mentally — they must compile with \`npx tsc\`
- Be concise and focused — make the minimal changes needed
- NEVER restart the process, run pm2 commands, kill processes, or call process.exit(). The bot framework handles restarts automatically after your changes are committed.`;

export interface ModifyResult {
  success: boolean;
  summary: string;
  prUrl?: string;
  needsRestart: boolean;
}

export class CodeModifier {
  private busy = false;

  get isBusy(): boolean {
    return this.busy;
  }

  async modify(taskDescription: string): Promise<ModifyResult> {
    if (this.busy) {
      logger.warn({ task: taskDescription }, "[CODE-MODIFY] Rejected — already busy");
      return {
        success: false,
        summary: "Another code modification is already in progress.",
        needsRestart: false,
      };
    }

    this.busy = true;
    const startTime = Date.now();

    try {
      const result = await this.doModify(taskDescription);
      logger.info(
        { success: result.success, needsRestart: result.needsRestart, prUrl: result.prUrl, durationMs: Date.now() - startTime },
        "[CODE-MODIFY] Finished"
      );
      return result;
    } catch (err) {
      logger.error({ err, durationMs: Date.now() - startTime }, "[CODE-MODIFY] Unexpected error");
      this.cleanup();
      return {
        success: false,
        summary: `Error: ${(err as Error).message}`,
        needsRestart: false,
      };
    } finally {
      this.busy = false;
    }
  }

  private async doModify(taskDescription: string): Promise<ModifyResult> {
    logger.info({ task: taskDescription }, "[CODE-MODIFY] Starting Claude Code");

    // Run Claude Code via Agent SDK
    let resultText = "";
    const conversation = query({
      prompt: taskDescription,
      options: {
        cwd: PROJECT_ROOT,
        systemPrompt: SYSTEM_PROMPT,
        allowedTools: [
          "Read",
          "Edit",
          "Write",
          "Bash",
          "Glob",
          "Grep",
          "WebSearch",
          "WebFetch",
        ],
        disallowedTools: ["AskUserQuestion"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        maxTurns: 50,
        maxBudgetUsd: 5,
        persistSession: false,
      },
    });

    for await (const message of conversation) {
      if (message.type === "result") {
        logger.info(
          {
            subtype: message.subtype,
            turns: message.num_turns,
            costUsd: message.total_cost_usd,
            durationMs: message.duration_ms,
            durationApiMs: message.duration_api_ms,
          },
          "[CODE-MODIFY] Claude Code finished"
        );

        if ("result" in message && message.subtype === "success") {
          resultText = message.result;
        } else if ("errors" in message) {
          const errors = (message.errors as string[]).join("; ");
          logger.error({ errors, subtype: message.subtype }, "[CODE-MODIFY] Claude Code returned error");
          this.cleanup();
          return {
            success: false,
            summary: `Claude Code error: ${errors}`,
            needsRestart: false,
          };
        }
      }
    }

    // Check if any files were changed
    const status = this.git("status --porcelain").trim();
    if (!status) {
      logger.info("[CODE-MODIFY] No files changed");
      return {
        success: true,
        summary: resultText || "No code changes were needed.",
        needsRestart: false,
      };
    }

    logger.info({ status }, "[CODE-MODIFY] Files changed, validating build");

    // Validate TypeScript compilation
    try {
      const buildOutput = this.exec("npx tsc --skipLibCheck");
      logger.info({ buildOutput: buildOutput.trim() }, "[CODE-MODIFY] Build succeeded");
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr || "";
      const stdout = (err as { stdout?: string }).stdout || "";
      logger.error({ stderr, stdout }, "[CODE-MODIFY] Build failed, reverting");
      this.git("checkout .");
      return {
        success: false,
        summary: "Code changes failed TypeScript compilation and were reverted.",
        needsRestart: false,
      };
    }

    // Git workflow: branch → commit → push → PR → merge
    const slug = taskDescription
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      .replace(/-$/, "");
    const branch = `feature/${slug}-${Date.now()}`;

    try {
      logger.info({ branch }, "[CODE-MODIFY] Creating branch");
      this.git(`checkout -b ${branch}`);

      this.git("add .");
      this.git(`commit -m "bot: ${taskDescription.slice(0, 72)}"`);

      logger.info({ branch }, "[CODE-MODIFY] Pushing to origin");
      this.git(`push -u origin ${branch}`);

      logger.info("[CODE-MODIFY] Creating PR");
      const prUrl = this.exec(
        `gh pr create --title "bot: ${taskDescription.slice(0, 60)}" --body "Auto-generated by Sante bot via Claude Code.\n\nTask: ${taskDescription}"`
      ).trim();
      logger.info({ prUrl, branch }, "[CODE-MODIFY] PR created");

      // Update branch with latest main before merging to avoid "base branch was modified" errors
      logger.info("[CODE-MODIFY] Rebasing on main before merge");
      this.git("fetch origin main");
      try {
        this.git("rebase origin/main");
        this.git(`push --force-with-lease origin ${branch}`);
      } catch {
        this.git("rebase --abort");
        logger.warn("[CODE-MODIFY] Rebase failed, attempting merge anyway");
      }

      logger.info("[CODE-MODIFY] Merging PR");
      this.exec("gh pr merge --squash --delete-branch");

      logger.info("[CODE-MODIFY] Checking out main");
      this.git("checkout main");
      this.git("pull origin main");

      return {
        success: true,
        summary: resultText || "Code changes applied successfully.",
        prUrl,
        needsRestart: true,
      };
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr || "";
      logger.error({ err, stderr }, "[CODE-MODIFY] Git workflow failed");
      this.cleanup();
      return {
        success: false,
        summary: `Git workflow failed: ${(err as Error).message}`,
        needsRestart: false,
      };
    }
  }

  private git(args: string): string {
    return this.exec(`git ${args}`);
  }

  private exec(cmd: string): string {
    return execSync(cmd, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 60_000,
    });
  }

  private cleanup(): void {
    try {
      this.git("checkout main");
      this.git("checkout .");
      logger.info("[CODE-MODIFY] Cleanup succeeded");
    } catch (err) {
      logger.warn({ err }, "[CODE-MODIFY] Cleanup failed (best-effort)");
    }
  }
}
