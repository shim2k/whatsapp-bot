import { mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import pino from "pino";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = join(__dirname, "..", "logs");
const LOG_FILE = join(LOG_DIR, "bot.log");

mkdirSync(LOG_DIR, { recursive: true });

const transport = pino.transport({
  targets: [
    {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss",
        ignore: "pid,hostname",
      },
    },
    {
      target: "pino/file",
      options: { destination: LOG_FILE },
    },
  ],
});

const logger = pino({ level: "info" }, transport);

export default logger;
