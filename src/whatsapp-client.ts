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
import { ParticipantCache } from "./participant-cache.js";

export type ConnectionStatus = "disconnected" | "connecting" | "open";

export class WhatsAppClient extends EventEmitter {
  private sock: WASocket | null = null;
  private _status: ConnectionStatus = "disconnected";
  private logger = pino({ level: config.logLevel });

  /** Public so index.ts / response-handler can read group member lists if needed. */
  readonly participantCache = new ParticipantCache();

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

    // ── Contact name discovery ─────────────────────────────────────────────
    // Baileys fires this on start-up with the local contact store and
    // whenever a push-name changes.
    this.sock.ev.on("contacts.upsert", (contacts) => {
      for (const contact of contacts) {
        const pushName =
          (contact as { notify?: string }).notify ??
          (contact as { name?: string }).name ??
          "";
        if (pushName) {
          this.participantCache.updateContact(contact.id, pushName);
        }
      }
    });

    // ── Group participant list changes ────────────────────────────────────
    this.sock.ev.on("group-participants.update", (update) => {
      const { id: groupJid, participants, action } = update;
      if (!this.isAllowed(groupJid)) return;

      if (action === "remove") {
        for (const jid of participants) {
          this.participantCache.removeGroupMember(groupJid, jid);
        }
        logger.debug(
          { group: groupJid, removed: participants },
          "[PARTICIPANTS] Members removed"
        );
      } else {
        // "add" | "promote" | "demote" — ensure they are in the cache
        for (const jid of participants) {
          this.participantCache.addGroupMember(groupJid, jid);
        }
        logger.debug(
          { group: groupJid, action, added: participants },
          "[PARTICIPANTS] Members updated"
        );
      }
    });

    // ── Connection lifecycle ───────────────────────────────────────────────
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

        // Pre-populate participant JIDs for all allowed groups so mention
        // resolution works even before the first message arrives.
        this.refreshAllGroupParticipants();
      }
    });

    // ── Incoming messages ─────────────────────────────────────────────────
    this.sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        const jid = msg.key.remoteJid;
        if (!jid || !jid.endsWith("@g.us")) continue;
        if (!this.isAllowed(jid)) continue;

        // Keep the participant cache warm from live traffic
        const participantJid = msg.key.participant ?? "";
        const pushName = msg.pushName ?? "";
        if (participantJid) {
          this.participantCache.recordMessage(jid, participantJid, pushName);
        }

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

  /**
   * Send a text message. If the text contains `@name` patterns, they are
   * automatically resolved to real WhatsApp JID mentions via the participant
   * cache before sending.
   */
  async sendMessage(groupId: string, text: string): Promise<void> {
    if (!this.sock) throw new Error("Client not connected");
    if (!this.isAllowed(groupId)) {
      throw new Error(`Group ${groupId} is not in the allowlist`);
    }

    if (text.includes("@")) {
      // Lazy-fetch participants if the cache is cold for this group
      if (this.participantCache.getParticipants(groupId).length === 0) {
        await this.refreshGroupParticipants(groupId);
      }

      const { text: resolvedText, mentions } =
        this.participantCache.resolveMentions(groupId, text);

      if (mentions.length > 0) {
        logger.info(
          { group: groupId, mentions },
          "[MENTIONS] Sending message with mentions"
        );
        await this.sock.sendMessage(groupId, { text: resolvedText, mentions });
        return;
      }
    }

    await this.sock.sendMessage(groupId, { text });
  }

  /**
   * Send a "composing" (typing) presence update to a group so members see
   * the "typing…" animation while the bot is preparing a response.
   * Safe to call repeatedly — WhatsApp resets the 25-second timer each time.
   */
  async sendTyping(groupId: string): Promise<void> {
    if (!this.sock) return;
    try {
      await this.sock.sendPresenceUpdate("composing", groupId);
    } catch (err) {
      logger.warn({ group: groupId, err }, "[TYPING] Failed to send typing indicator");
    }
  }

  /**
   * Clear the typing indicator by sending a "paused" presence update.
   * Called after the bot sends its response (or decides to stay silent).
   */
  async clearTyping(groupId: string): Promise<void> {
    if (!this.sock) return;
    try {
      await this.sock.sendPresenceUpdate("paused", groupId);
    } catch (err) {
      logger.warn({ group: groupId, err }, "[TYPING] Failed to clear typing indicator");
    }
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

  // ── Private helpers ──────────────────────────────────────────────────────

  private isAllowed(jid: string): boolean {
    if (config.allowedGroupIds.length === 0) return true;
    return config.allowedGroupIds.includes(jid);
  }

  /** Fetch and cache participant JIDs for a single group. */
  private async refreshGroupParticipants(groupJid: string): Promise<void> {
    if (!this.sock) return;
    try {
      const metadata = await this.sock.groupMetadata(groupJid);
      const jids = metadata.participants.map((p) => p.id);
      this.participantCache.setGroupMembers(groupJid, jids);
      logger.debug(
        { group: groupJid, count: jids.length },
        "[PARTICIPANTS] Fetched via groupMetadata"
      );
    } catch (err) {
      logger.warn(
        { group: groupJid, err },
        "[PARTICIPANTS] Failed to fetch groupMetadata"
      );
    }
  }

  /** Fire-and-forget: refresh all allowed groups on connection open. */
  private refreshAllGroupParticipants(): void {
    (async () => {
      if (!this.sock) return;
      try {
        const all = await this.sock.groupFetchAllParticipating();
        for (const [groupJid, meta] of Object.entries(all)) {
          if (!this.isAllowed(groupJid)) continue;
          const jids = meta.participants.map((p) => p.id);
          this.participantCache.setGroupMembers(groupJid, jids);
        }
        logger.info("[PARTICIPANTS] All group participant lists pre-cached");
      } catch (err) {
        logger.warn(
          { err },
          "[PARTICIPANTS] Failed to pre-cache group participants"
        );
      }
    })();
  }
}
