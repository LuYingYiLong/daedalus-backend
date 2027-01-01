import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import manifest from "../../package.json" with { type: "json" };
import { MAX_TOOL_RESULT_CHARS } from "../tools/llm-tool-budget.js";
import type { WebSearchProviderAdapter, WebSearchResultItem } from "./web-search-adapter.js";

const ENDPOINT = "https://mcp.parallel.ai/mcp?tools=web_search";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const sourceSchema = z.object({
	url: z.string(),
	title: z.string().nullish(),
	publish_date: z.string().nullish(),
	excerpts: z.array(z.string()).optional()
});

function readSources(payload: unknown, limit: number, budget: number, site: string | undefined): WebSearchResultItem[] {
	const { results } = z.object({ results: z.array(z.unknown()) }).parse(payload);
	const sources: WebSearchResultItem[] = [];
	const seen = new Set<string>();
	for (const record of results) {
		if (sources.length >= limit) break;
		const source = sourceSchema.safeParse(record).data;
		if (!source) continue;
		const url = URL.parse(source.url);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
		if (site && url.hostname !== site && !url.hostname.endsWith(`.${site}`)) continue;
		const item: WebSearchResultItem = { title: source.title?.trim() || url.hostname, url: source.url };
		if (source.publish_date) item.publishedAt = source.publish_date;
		const summary = source.excerpts?.join("\n").trim();
		if (summary) item.summary = summary.slice(0, 1600);
		const size = JSON.stringify(item).length + 1;
		if (size > budget) continue;
		budget -= size;
		seen.add(url.href);
		sources.push(item);
	}
	if (!site && limit > 0 && results.length && !sources.length) throw new Error("No valid sources.");
	return sources;
}

function searchArguments(query: string) {
	const terms = query.replace(/"/gu, "").split(/\s+/u);
	const filters = terms.filter(term => /^-?site:/iu.test(term));
	const site = filters[0]?.slice(5).toLowerCase();
	if (filters.length && (filters.length > 1 || !site || site.length > 180 || !/^[a-z0-9.-]+$/u.test(site))) {
		throw new Error("Parallel search supports a single site: filter with a bare domain.");
	}
	// Keep the full intent, even when the keyword query must be shortened.
	const keywords = terms.filter(term => term !== filters[0]).slice(0, site ? 5 : 6);
	const focused = [...filters, ...keywords].join(" ").trim();
	if (!focused) throw new Error("Parallel search requires search terms.");
	return {
		site,
		args: { objective: query, search_queries: [Array.from(focused).slice(0, 200).join("")] }
	};
}

export const parallelAdapter: WebSearchProviderAdapter = {
	provider: "parallel",
	keylessModel: {
		providerDisplayName: "Parallel",
		model: "web_search",
		modelDisplayName: "Web Search (no API key)",
		baseUrl: ENDPOINT
	},
	async execute(config, input, abortSignal) {
		const query = input.query.trim();
		if (!query || query.length > 1000) throw new Error("Parallel search requires a query of 1-1000 characters.");
		const { args, site } = searchArguments(query);
		const timeout = AbortSignal.timeout(45_000);
		const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
		signal.throwIfAborted();
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
		const { name, version } = manifest;
		const client = new Client({ name, version });
		let failure: string | undefined;
		const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
			requestInit: { headers: { "User-Agent": `${name}/${version}` } },
			fetch: async (url, init) => {
				// The SDK also opens an optional GET stream. Apply the same policy to every request.
				const cleanup = init?.method === "DELETE";
				const requestSignal = cleanup ? AbortSignal.timeout(2000)
					: init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
				requestSignal.throwIfAborted();
				const response = await fetch(url, { ...init, signal: requestSignal, redirect: "error", credentials: "omit" });
				if (cleanup || (init?.method === "GET" && !response.ok)) return response;
				if (!response.ok) {
					const retry = response.headers.get("retry-after");
					failure = `Parallel search failed (HTTP ${response.status}).`;
					if (response.status === 429 && retry && /^\d{1,8}$/u.test(retry)) failure += ` Retry after ${retry} seconds.`;
					void response.body?.cancel().catch(() => undefined);
					throw new Error(failure);
				}
				if (!response.body) return response;
				let bytes = 0;
				const body = response.body.pipeThrough(new TransformStream({
					transform(chunk, controller) {
						bytes += chunk.byteLength;
						if (bytes > MAX_RESPONSE_BYTES) {
							failure = "Parallel search response too large.";
							throw new Error(failure);
						}
						controller.enqueue(chunk);
					}
				}));
				return new Response(body, { status: response.status, headers: response.headers });
			}
		});
		try {
			await client.connect(transport as unknown as Transport, { signal });
			const result = await client.callTool({ name: "web_search", arguments: args }, undefined, { signal }) as CallToolResult;
			if (result.isError) {
				failure = "Parallel web_search returned a tool error.";
				throw new Error(failure);
			}
			const text = result.content.find(block => block.type === "text");
			const payload = result.structuredContent ?? JSON.parse(text?.text ?? "");
			// The native tool envelope repeats the query in its summary. Keep its JSON intact.
			const budget = MAX_TOOL_RESULT_CHARS - 512 - 2 * JSON.stringify(query).length;
			const results = readSources(payload, input.maxResults ?? config.maxResults, budget, site);
			return {
				ok: true, type: "web_search", provider: config.provider, model: config.model, query, results,
				answer: `Web search returned ${results.length} result${results.length === 1 ? "" : "s"}.`
			};
		} catch {
			signal.throwIfAborted();
			// Do not forward arbitrary HTTP bodies or server diagnostics into tool output.
			throw new Error(failure ?? "Parallel search failed or returned an invalid response.");
		} finally {
			await transport.terminateSession().catch(() => undefined);
			await client.close();
		}
	}
};
