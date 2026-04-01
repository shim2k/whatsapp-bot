import "dotenv/config";
import type { AIConfig } from "./ai/types.js";

export interface AppConfig {
  port: number;
  allowedGroupIds: string[];
  logLevel: string;
  authStateDir: string;
  ai: AIConfig;
}

export const config: AppConfig = {
  port: parseInt(process.env.PORT || "3000", 10),
  allowedGroupIds: [
    "972556641685-1568479342@g.us", // אני לא רואה אותך בתפריט
  ],
  logLevel: process.env.LOG_LEVEL || "info",
  authStateDir: process.env.AUTH_STATE_DIR || "./auth_state",
  ai: {
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
    responseModel:
      process.env.AI_RESPONSE_MODEL || "claude-sonnet-4-6",
    consolidationModel:
      process.env.AI_CONSOLIDATION_MODEL || "claude-haiku-4-5-20251001",
    slidingWindowSize: parseInt(process.env.AI_WINDOW_SIZE || "50", 10),
    consolidationBatchSize: parseInt(
      process.env.AI_CONSOLIDATION_BATCH || "25",
      10
    ),
    memoryDir: process.env.AI_MEMORY_DIR || "./data/memory",
    botName: process.env.AI_BOT_NAME || "Santa",
    chatHistoryFile: process.env.CHAT_HISTORY_FILE || "./data/group_history.txt",
    maxSearchIterations: parseInt(process.env.AI_MAX_SEARCH_ITERATIONS || "5", 10),
    dailySummariesFile: process.env.DAILY_SUMMARIES_FILE || "./data/daily_summaries.json",
  },
};
