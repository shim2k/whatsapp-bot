import { search, SafeSearchType } from "duck-duck-scrape";
import logger from "../logger.js";

const DEFAULT_MAX_RESULTS = 8;

/**
 * Performs a web search via DuckDuckGo (no API key required) and returns
 * a formatted string of results suitable for feeding back to Claude.
 */
export async function searchWeb(query: string, maxResults = DEFAULT_MAX_RESULTS): Promise<string> {
  const limit = Math.min(Math.max(1, maxResults), 10);

  logger.info({ query, limit }, "[WEB SEARCH] Querying DuckDuckGo");

  try {
    const results = await search(query, {
      safeSearch: SafeSearchType.OFF,
      locale: "he-il",
      region: "il-he",
    });

    if (results.noResults || results.results.length === 0) {
      return `No web results found for: "${query}"`;
    }

    const top = results.results.slice(0, limit);

    const formatted = top
      .map(
        (r, i) =>
          `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.description || "(no description)"}`,
      )
      .join("\n\n");

    logger.info({ query, returned: top.length }, "[WEB SEARCH] Results ready");
    return `Web search results for "${query}" (${top.length} results):\n\n${formatted}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ query, err }, "[WEB SEARCH] Search failed");
    return `Web search failed for "${query}": ${message}. Please try a different query or answer from your training data.`;
  }
}
