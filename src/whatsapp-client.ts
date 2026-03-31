import { EventEmitter } from "events";
import {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  WASocket,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { Boom } from "@hapi/boom";
import { config } from "./config.js";
import logger from "./logger.js";

export type ConnectionStatus = "disconnected" | "connecting" | "open";

export class WhatsAppClient extends EventEmitter {
  private sock: WASocket | null = null;
  private _status: ConnectionStatus = "disconnected";
  private logger = pino({ level: config.logLevel });

  get status(): ConnectionStatus {
    return this._status;
  }

  async connect(): Promise<void> {
    this._status = "connecting";

    const { state, saveCreds } = await useMultiFileAuthState(
      config.authStateDir
    );
    const { version } = await fetchLatestBaileysVersion();

    this.sock = makeWASocket({
      version,
      auth: state,
      logger: this.logger,
    });

    this.sock.ev.on("creds.update", saveCreds);

    this.sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info("Scan the QR code below to link your device:");
        qrcode.generate(qr, { small: true });
      }

      if (connection === "close") {
        this._status = "disconnected";
        const reason = (lastDisconnect?.error as Boom)?.output?.statusCode;

        if (reason === DisconnectReason.loggedOut) {
          this.logger.error("Device logged out — delete auth_state and re-scan QR");
          this.emit("logged-out");
          return;
        }

        this.logger.info("Disconnected, reconnecting...");
        setTimeout(() => this.connect(), 3000);
      } else if (connection === "open") {
        this._status = "open";
        this.logger.info("WhatsApp connection open");
        this.emit("open");
      }
    });

    this.sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        const jid = msg.key.remoteJid;
        if (!jid || !jid.endsWith("@g.us")) continue;
        if (!this.isAllowed(jid)) continue;

        this.emit("message", {
          groupId: jid,
          sender: msg.pushName || msg.key.participant || msg.key.remoteJid,
          text:
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            "",
          timestamp: msg.messageTimestamp,
          raw: msg,
        });
      }
    });
  }

  async sendMessage(
    groupId: string,
    text: string
  ): Promise<void> {
    if (!this.sock) throw new Error("Client not connected");
    if (!this.isAllowed(groupId)) {
      throw new Error(`Group ${groupId} is not in the allowlist`);
    }
    await this.sock.sendMessage(groupId, { text });
  }

  async sendPoll(
    groupId: string,
    name: string,
    values: string[],
    selectableCount = 1
  ): Promise<void> {
    if (!this.sock) throw new Error("Client not connected");
    if (!this.isAllowed(groupId)) {
      throw new Error(`Group ${groupId} is not in the allowlist`);
    }
    await this.sock.sendMessage(groupId, {
      poll: { name, values, selectableCount },
    });
  }

  async getGroups(): Promise<
    Array<{ id: string; subject: string; participants: number }>
  > {
    if (!this.sock) throw new Error("Client not connected");

    const all = await this.sock.groupFetchAllParticipating();
    const allowed = config.allowedGroupIds;

    return Object.values(all)
      .filter((g) => allowed.length === 0 || allowed.includes(g.id))
      .map((g) => ({
        id: g.id,
        subject: g.subject,
        participants: g.participants.length,
      }));
  }

  private isAllowed(jid: string): boolean {
    if (config.allowedGroupIds.length === 0) return true;
    return config.allowedGroupIds.includes(jid);
  }
}
