import logger from "./logger.js";

export interface Participant {
  id: string;       // full JID, e.g. 972501234567@s.whatsapp.net
  pushName: string; // display name
}

/**
 * Hardcoded phone-number → display-name seeds for group members whose push
 * name may not yet be in the live cache (e.g. they haven't sent a message
 * since the last restart and aren't saved as a contact on the bot's phone).
 *
 * Key: bare phone number — digits only, no "+" or "@…" suffix.
 * Live push names from contacts.upsert / message traffic always take priority
 * over these seeds; seeds are only used as a last-resort fallback.
 */
const STATIC_NAME_SEEDS: Record<string, string> = {
  "972525539354": "שי",  // Shai
};

/**
 * Known name aliases for the group — Hebrew names + common transliterations/nicknames.
 * Each entry: [aliases_to_match_on_input[], canonical_search_terms_for_pushname_lookup[]].
 * Add or extend these as the group's naming conventions evolve.
 */
const NAME_ALIASES: [string[], string[]][] = [
  [["גל", "gal"],                            ["גל", "gal"]],
  [["ברק", "barak", "brac", "baraq"],        ["ברק", "barak"]],
  [["עידו", "ido", "idu", "eido"],           ["עידו", "ido", "עידו"]],
  [["שי", "shai", "shay", "shy"],            ["שי", "shai", "shay"]],
  [["בן", "ביין", "ben", "bein", "beyn"],    ["בן", "ביין", "ben"]],
  [["יובל", "yuval", "juval", "jooval"],     ["יובל", "yuval"]],
  [["שים", "shim", "sheem"],                 ["שים", "shim"]],
];

// Build reverse map: lowercased alias → array of canonical search terms
function buildAliasMap(): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [aliases, canonicals] of NAME_ALIASES) {
    for (const alias of aliases) {
      const key = alias.toLowerCase();
      if (!map.has(key)) {
        map.set(key, canonicals.map((c) => c.toLowerCase()));
      }
    }
  }
  return map;
}

const ALIAS_MAP = buildAliasMap();

export class ParticipantCache {
  /** groupJid → set of participant JIDs */
  private groupMembers = new Map<string, Set<string>>();
  /** participantJid → latest known push name */
  private contacts = new Map<string, string>();

  /**
   * Bulk-set the member list for a group (called after groupMetadata fetch).
   * Only updates membership — does not clobber existing push names.
   */
  setGroupMembers(groupJid: string, participantJids: string[]): void {
    this.groupMembers.set(groupJid, new Set(participantJids));
    logger.debug(
      { group: groupJid, count: participantJids.length },
      "[PARTICIPANTS] Group members cached"
    );
  }

  /** Update (or add) a single participant to a group's member set. */
  addGroupMember(groupJid: string, participantJid: string): void {
    let members = this.groupMembers.get(groupJid);
    if (!members) {
      members = new Set();
      this.groupMembers.set(groupJid, members);
    }
    members.add(participantJid);
  }

  /** Remove a participant from a group (on kick/leave). */
  removeGroupMember(groupJid: string, participantJid: string): void {
    this.groupMembers.get(groupJid)?.delete(participantJid);
  }

  /** Update the push name for a JID (from contacts.upsert or message events). */
  updateContact(jid: string, pushName: string): void {
    if (pushName) this.contacts.set(jid, pushName);
  }

  /**
   * Record an incoming message — updates both group membership and push name
   * so the cache fills itself naturally from traffic.
   */
  recordMessage(groupJid: string, participantJid: string, pushName: string): void {
    this.addGroupMember(groupJid, participantJid);
    if (pushName) this.contacts.set(participantJid, pushName);
  }

  getParticipants(groupJid: string): Participant[] {
    const members = this.groupMembers.get(groupJid);
    if (!members) return [];
    return Array.from(members).map((jid) => {
      const liveName = this.contacts.get(jid) ?? "";
      // Fall back to static seed (keyed on bare phone number) when the live
      // cache has no name yet — e.g. member hasn't sent a message since restart.
      const phone = jid.split("@")[0];
      const pushName = liveName || STATIC_NAME_SEEDS[phone] || "";
      return { id: jid, pushName };
    });
  }

  /**
   * Find the best-matching participant in a group for a given mention name.
   *
   * Matching priority:
   *   1. Exact push-name match (case-insensitive)
   *   2. Alias-expanded exact push-name match
   *   3. Push name contains the search term
   *   4. Alias-expanded contains match
   */
  resolveName(groupJid: string, name: string): Participant | undefined {
    const participants = this.getParticipants(groupJid);
    if (participants.length === 0) return undefined;

    const nameLower = name.toLowerCase().trim();
    const aliasTerms = ALIAS_MAP.get(nameLower) ?? [];
    // All terms to try, de-duplicated, original first
    const terms = [...new Set([nameLower, ...aliasTerms])];

    // Pass 1 — exact push name match
    for (const term of terms) {
      for (const p of participants) {
        if (p.pushName.toLowerCase() === term) return p;
      }
    }

    // Pass 2 — push name contains term
    for (const term of terms) {
      if (term.length < 2) continue; // skip single-char to avoid false positives
      for (const p of participants) {
        if (p.pushName && p.pushName.toLowerCase().includes(term)) return p;
      }
    }

    // Nothing matched — log the full cache state so mention failures are debuggable
    logger.warn(
      {
        group: groupJid,
        inputName: name,
        termsTriedToMatch: terms,
        participantCount: participants.length,
        knownParticipants: participants.map((p) => ({
          jid: p.id,
          pushName: p.pushName || "(empty)",
        })),
      },
      "[MENTIONS] Could not resolve mention — dumping cache state"
    );
    return undefined;
  }

  /**
   * Scan `text` for `@name` patterns, resolve each to a real JID, and return:
   *  - `text`     — modified text with `@phoneNumber` substitutions
   *  - `mentions` — array of full JIDs for the Baileys `mentions` option
   *
   * Unresolved `@name` tokens are left unchanged.
   */
  resolveMentions(
    groupJid: string,
    text: string
  ): { text: string; mentions: string[] } {
    // Hebrew Unicode block: \u0590-\u05FF; also allow Latin word chars and digits
    const mentionPattern = /@([\u0590-\u05FF\w]+)/gu;
    const mentions: string[] = [];

    const resolvedText = text.replace(mentionPattern, (match, name: string) => {
      const participant = this.resolveName(groupJid, name);
      if (!participant) return match; // keep as-is

      const phone = participant.id.split("@")[0];
      if (!mentions.includes(participant.id)) {
        mentions.push(participant.id);
      }
      logger.debug(
        { name, jid: participant.id, pushName: participant.pushName },
        "[MENTIONS] Resolved mention"
      );
      return `@${phone}`;
    });

    return { text: resolvedText, mentions };
  }

  /**
   * Dump the full cache state for a group at warn level.
   * Call this from anywhere to diagnose mention resolution failures.
   */
  debugDump(groupJid: string): void {
    const members = this.groupMembers.get(groupJid);
    const participants = this.getParticipants(groupJid);
    logger.warn(
      {
        group: groupJid,
        memberJidCount: members?.size ?? 0,
        participantsWithNames: participants.filter((p) => p.pushName).length,
        participantsWithoutNames: participants.filter((p) => !p.pushName).length,
        all: participants.map((p) => ({
          jid: p.id,
          pushName: p.pushName || "(empty)",
        })),
      },
      "[PARTICIPANTS] debugDump"
    );
  }
}
