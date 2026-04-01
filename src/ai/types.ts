export interface BufferedMessage {
  sender: string;
  text: string;
  timestamp: number;
}

export interface AIConfig {
  anthropicApiKey: string;
  responseModel: string;
  consolidationModel: string;
  slidingWindowSize: number;
  consolidationBatchSize: number;
  memoryDir: string;
  botName: string;
  chatHistoryFile?: string;
  maxSearchIterations?: number;
  dailySummariesFile?: string;
}

export type AIDecision =
  | { action: "send"; text: string }
  | { action: "poll"; question: string; options: string[]; selectableCount: number }
  | { action: "silent"; reason: string };
