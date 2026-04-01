import logger from "../logger.js";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  query: string;
  results: WebSearchResult[];
  error?: string;
}

const SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESULTS = 8;
const DDG_HTML_URL = "https://html.duckduckgo.com/html/";

// Mimic a real browser so DuckDuckGo doesn't block the request
const REQUEST_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept":
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "identity",  // avoid gzip so we get plain text back
  "Cache-Control": "no-cache",
  "Pragma": "no-cache",
};

// ── HTML helpers ─────────────────────────────────────────────────────────────

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCharCode(parseInt(code, 10))
    )
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Extract the real destination URL from a DuckDuckGo redirect href.
 * DDG hrefs look like: /l/?uddg=https%3A%2F%2Fexample.com&rut=...
 */
function extractUrl(raw: string): string {
  const uddgMatch = /[?&]uddg=([^&]+)/.exec(raw);
  if (uddgMatch) {
    try {
      return decodeURIComponent(uddgMatch[1]);
    } catch {
      // fall through to raw
    }
  }
  // Already a proper URL or unrecognised format — return as-is
  return raw.startsWith("http") ? raw : `https://duckduckgo.com${raw}`;
}

// ── HTML parser ───────────────────────────────────────────────────────────────

function parseResults(html: string, maxResults: number): WebSearchResult[] {
  // result__a anchors contain the page title and DDG redirect href
  const titleRe =
    /<a[^>]+class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  // result__snippet anchors contain the description text
  const snippetRe =
    /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;

  const titles: Array<{ url: string; title: string }> = [];
  const snippets: string[] = [];

  let m: RegExpExecArray | null;

  while ((m = titleRe.exec(html)) !== null && titles.length < maxResults) {
    const url = extractUrl(decodeHtmlEntities(m[1]));
    const title = decodeHtmlEntities(stripTags(m[2]));
    if (title && url) titles.push({ url, title });
  }

  while ((m = snippetRe.exec(html)) !== null) {
    const snippet = decodeHtmlEntities(stripTags(m[1]));
    if (snippet) snippets.push(snippet);
  }

  // Titles and snippets appear in document order — zip them together
  return titles.map((t, i) => ({
    ...t,
    snippet: snippets[i] ?? "",
  }));
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Search DuckDuckGo and return structured results.
 * Uses the no-JS HTML endpoint — no API key required.
 */
export async function searchWeb(
  query: string,
  maxResults = DEFAULT_MAX_RESULTS
): Promise<WebSearchResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

  try {
    const params = new URLSearchParams({ q: query });
    const url = `${DDG_HTML_URL}?${params}`;

    logger.info({ query }, "[WEB SEARCH] Querying DuckDuckGo");

    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: REQUEST_HEADERS,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const html = await response.text();

    if (html.includes("CAPTCHA") || html.includes("captcha")) {
      throw new Error("DuckDuckGo returned a CAPTCHA — try again later");
    }

    const results = parseResults(html, maxResults);
    logger.info({ query, count: results.length }, "[WEB SEARCH] Done");

    return { query, results };
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    logger.error({ query, err: message }, "[WEB SEARCH] Failed");
    return { query, results: [], error: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Format a WebSearchResponse into a clean text block suitable for Claude.
 */
export function formatSearchResults(response: WebSearchResponse): string {
  if (response.error) {
    return `Web search failed: ${response.error}`;
  }
  if (response.results.length === 0) {
    return `No results found for: "${response.query}"`;
  }

  const lines: string[] = [`Web search results for: "${response.query}"\n`];
  response.results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
    lines.push("");
  });

  return lines.join("\n").trim();
}
