import { existsSync } from "fs";
import { execSync } from "child_process";
import logger from "../logger.js";

export interface SearchParams {
  query: string;
  sender?: string;
  from_date?: string; // DD/MM/YYYY, MM/YYYY, or YYYY
  to_date?: string; // DD/MM/YYYY, MM/YYYY, or YYYY
  max_results?: number;
}

export interface SearchResult {
  matches: string;
  match_count: number;
  truncated: boolean;
}

const MAX_OUTPUT_CHARS = 8000;
const SEARCH_TIMEOUT_MS = 5000;

// Common Hebrew prefixes (prepositions, conjunctions, definite article combos)
const HEBREW_PREFIXES = [
  "ב", "ה", "ו", "ל", "מ", "ש", "כ",
  "וה", "בה", "לה", "מה", "שה", "כש",
];

const MSG_BOUNDARY_RE = /^\[\d{2}\/\d{2}\/\d{4}, \d{1,2}:\d{2}:\d{2}\]/;

function isHebrew(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x0590 && code <= 0x05ff;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Expand a Hebrew word to match common prefixed forms.
 * "חופשה" → "(חופשה|בחופשה|החופשה|וחופשה|לחופשה|...)"
 */
function expandHebrewWord(word: string): string {
  if (!word || !isHebrew(word[0])) return escapeRegex(word);
  const escaped = escapeRegex(word);
  const variants = [escaped, ...HEBREW_PREFIXES.map((p) => p + escaped)];
  return `(${variants.join("|")})`;
}

/**
 * Build grep -E pattern with Hebrew prefix expansion.
 * 1 word: full expansion. 2 words: both expanded, joined with .*
 * 3+ words: use the longest word only (most specific) to avoid
 * overly restrictive patterns that never match short chat messages.
 */
function buildGrepPattern(query: string): string {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return escapeRegex(query);
  if (words.length <= 2) {
    return words.map((w) => expandHebrewWord(w)).join(".*");
  }
  // 3+ words: pick the longest (most specific) word
  const longest = [...words].sort((a, b) => b.length - a.length)[0];
  return expandHebrewWord(longest);
}

/**
 * Convert date string to YYYYMMDD for awk comparison.
 * Supports DD/MM/YYYY, MM/YYYY, and YYYY.
 */
function toSortableDate(date: string, isEnd: boolean): string {
  const parts = date.split("/");
  if (parts.length === 3) return parts[2] + parts[1] + parts[0];
  if (parts.length === 2)
    return parts[1] + parts[0] + (isEnd ? "31" : "01");
  return date + (isEnd ? "1231" : "0101");
}

/**
 * Clean up grep output: ensure each result group starts at a message boundary.
 */
function cleanMessageBoundaries(groups: string[]): string[] {
  return groups
    .map((group) => {
      const lines = group.split("\n");
      let startIdx = 0;
      for (let i = 0; i < lines.length; i++) {
        if (MSG_BOUNDARY_RE.test(lines[i])) {
          startIdx = i;
          break;
        }
      }
      return lines.slice(startIdx).join("\n");
    })
    .filter((g) => g.trim());
}

export class HistorySearcher {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  isAvailable(): boolean {
    return !!this.filePath && existsSync(this.filePath);
  }

  search(params: SearchParams): SearchResult {
    const { query, sender, from_date, to_date, max_results = 30 } = params;

    if (!this.isAvailable()) {
      return {
        matches: "(history file not available)",
        match_count: 0,
        truncated: false,
      };
    }

    try {
      const pattern = buildGrepPattern(query);
      const escapedPattern = shellEscape(pattern);
      const escapedFile = shellEscape(this.filePath);

      let cmd: string;

      if (from_date || to_date) {
        // awk date-range pre-filter using substr on the fixed-format date
        // File format: [DD/MM/YYYY, ...] → positions 2-3=day, 5-6=month, 8-11=year
        const from = from_date ? toSortableDate(from_date, false) : "";
        const to = to_date ? toSortableDate(to_date, true) : "";
        cmd =
          `awk -v from='${from}' -v to='${to}' ` +
          `'BEGIN{f=(from==""?1:0)} /^\\[/{d=substr($0,8,4) substr($0,5,2) substr($0,2,2); if(from!="" && d>=from)f=1; if(to!="" && d>to)f=0} f' ` +
          `${escapedFile} | grep -i -E -a -C 3 ${escapedPattern}`;
      } else {
        cmd = `grep -i -E -a -C 3 ${escapedPattern} ${escapedFile}`;
      }

      // Generous tail for post-processing (sender filter may reduce count)
      cmd += ` | tail -n ${max_results * 15}`;

      logger.info(
        { query, sender, from_date, to_date, pattern },
        "[AI SEARCH] Executing"
      );

      const output = execSync(cmd, {
        encoding: "utf-8",
        timeout: SEARCH_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      });

      const raw = output.trim();
      if (!raw) {
        return {
          matches: "(no matches found)",
          match_count: 0,
          truncated: false,
        };
      }

      // Post-process: split into match groups, clean boundaries
      let groups = cleanMessageBoundaries(raw.split("\n--\n"));

      // Sender filter: keep groups that mention the sender (preserves context)
      if (sender) {
        const senderLower = sender.toLowerCase();
        groups = groups.filter((g) => g.toLowerCase().includes(senderLower));
      }

      // Keep most recent matches
      if (groups.length > max_results) {
        groups = groups.slice(-max_results);
      }

      if (groups.length === 0) {
        return {
          matches: sender
            ? `(no matches found for sender "${sender}")`
            : "(no matches found)",
          match_count: 0,
          truncated: false,
        };
      }

      const matchCount = groups.length;
      let result = groups.join("\n--\n");

      // Truncate from top to keep most recent
      let truncated = false;
      if (result.length > MAX_OUTPUT_CHARS) {
        truncated = true;
        result = result.slice(-MAX_OUTPUT_CHARS);
        const firstNewline = result.indexOf("\n");
        if (firstNewline > 0) {
          result = "...(truncated)\n" + result.slice(firstNewline + 1);
        }
      }

      logger.info(
        { query, matchCount, truncated, chars: result.length },
        "[AI SEARCH] Results"
      );

      return { matches: result, match_count: matchCount, truncated };
    } catch (err: unknown) {
      // grep exit code 1 = no matches
      if (
        err &&
        typeof err === "object" &&
        "status" in err &&
        (err as { status: number }).status === 1
      ) {
        return {
          matches: "(no matches found)",
          match_count: 0,
          truncated: false,
        };
      }
      logger.error({ err, query: params.query }, "[AI SEARCH] Error");
      return {
        matches: `(search error: ${(err as Error).message})`,
        match_count: 0,
        truncated: false,
      };
    }
  }
}
