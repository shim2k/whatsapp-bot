import express from "express";
import { config } from "./config.js";
import { WhatsAppClient } from "./whatsapp-client.js";
import { createRouter } from "./routes.js";
import { ResponseHandler } from "./ai/response-handler.js";
import type { BufferedMessage } from "./ai/types.js";
import logger from "./logger.js";

async function main() {
  if (!config.ai.anthropicApiKey) {
    logger.error("ANTHROPIC_API_KEY is required. Set it in .env");
    process.exit(1);
  }

  const client = new WhatsAppClient();
  const handler = new ResponseHandler(config.ai);
  await handler.init();

  handler.onSend(async (groupId, text) => {
    await client.sendMessage(groupId, text);
  });

  handler.onSendPoll(async (groupId, question, options, selectableCount) => {
    await client.sendPoll(groupId, question, options, selectableCount);
  });

  handler.onTyping(async (groupId) => {
    await client.sendTyping(groupId);
  });

  handler.onClearTyping(async (groupId) => {
    await client.clearTyping(groupId);
  });

  client.on("message", async (msg) => {
    logger.info({ group: msg.groupId, sender: msg.sender, text: msg.text }, "[MSG IN]");

    if (!msg.text) return;

    const buffered: BufferedMessage = {
      sender: msg.sender,
      text: msg.text,
      timestamp:
        typeof msg.timestamp === "number"
          ? msg.timestamp
          : Math.floor(Date.now() / 1000),
    };

    await handler.handleMessage(msg.groupId, buffered);
  });

  client.on("logged-out", () => {
    logger.error("Logged out. Delete auth_state/ and restart to re-scan QR.");
    process.exit(1);
  });

  // Announce when the bot comes online (fires on every connect / reconnect)
  client.on("open", async () => {
    for (const groupId of config.allowedGroupIds) {
      try {
        await client.sendMessage(groupId, "חזרתי");
      } catch (err) {
        logger.warn({ groupId, err }, "Failed to send startup announcement");
      }
    }
  });

  // Graceful shutdown — say goodbye before the process exits
  async function shutdown(signal: string): Promise<void> {
    logger.info(`Received ${signal}, shutting down`);
    for (const groupId of config.allowedGroupIds) {
      try {
        await client.sendMessage(groupId, "יורד");
      } catch (err) {
        logger.warn({ groupId, err }, "Failed to send shutdown announcement");
      }
    }
    process.exit(0);
  }

  process.on("SIGTERM", () => { shutdown("SIGTERM").catch(() => process.exit(1)); });
  process.on("SIGINT",  () => { shutdown("SIGINT").catch(() => process.exit(1)); });

  await client.connect();

  const app = express();
  app.use(express.json());
  app.use(createRouter(client));

  app.listen(config.port, () => {
    logger.info(`HTTP server listening on port ${config.port}`);
  });
}

main().catch((err) => {
  logger.error(err, "Fatal error");
  process.exit(1);
});
