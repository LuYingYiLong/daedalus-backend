import { resolveWebSearchRuntimeConfig } from "../web-search-settings-store.js";
import {
	getWebSearchProviderAdapter,
	type WebFetchResult,
	type WebFetchToolArgs,
	type WebSearchProviderAdapter,
	type WebSearchResult,
	type WebSearchResultItem,
	type WebSearchToolArgs
} from "./web-search-adapter.js";
import "./web-search-adapters.js";

export type { WebFetchResult, WebFetchToolArgs, WebSearchResult, WebSearchResultItem, WebSearchToolArgs } from "./web-search-adapter.js";

const MAX_FETCH_URL_LENGTH: number = 8192;
const MIN_RESULTS: number = 0;
const MAX_RESULTS: number = 100;

function getString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function getNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampInteger(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.floor(value)));
}

export function parseWebSearchToolArgs(args: Record<string, unknown>): WebSearchToolArgs {
	const query: string | undefined = getString(args.query);
	if (query === undefined) {
		throw new Error("Web search requires a non-empty query.");
	}

	const rawMaxResults: number | undefined = getNumber(args.maxResults);
	return {
		query,
		reason: getString(args.reason),
		maxResults: rawMaxResults === undefined ? undefined : clampInteger(rawMaxResults, MIN_RESULTS, MAX_RESULTS)
	};
}

export function parseWebFetchToolArgs(args: Record<string, unknown>): WebFetchToolArgs {
	const url: string | undefined = getString(args.url);
	if (url === undefined || url.length > MAX_FETCH_URL_LENGTH) {
		throw new Error(`Web fetch requires a URL of 1-${MAX_FETCH_URL_LENGTH} characters.`);
	}

	const authority: string | undefined = /^https?:\/\/([^/\\?#]+)/iu.exec(url)?.[1];
	const parsed: URL | null = URL.parse(url);
	if (
		authority === undefined || authority.includes("@") || !url.isWellFormed() || /[\x00-\x20\x7f]/u.test(url)
		|| parsed === null || parsed.hostname === "" || parsed.username !== "" || parsed.password !== ""
	) {
		throw new Error("Web fetch requires an HTTP or HTTPS URL with a host and no credentials.");
	}
	return { url };
}

export async function executeWebFetch(input: WebFetchToolArgs, abortSignal?: AbortSignal | undefined): Promise<WebFetchResult> {
	const config = await resolveWebSearchRuntimeConfig();
	if (config === null) {
		throw new Error("Web fetch is not enabled or the configured search provider is missing an API key.");
	}
	const adapter: WebSearchProviderAdapter | undefined = getWebSearchProviderAdapter(config.provider);
	if (adapter?.executeFetch === undefined) {
		throw new Error(`Provider does not support Daedalus web fetch: ${config.provider}`);
	}
	return adapter.executeFetch(config, input, abortSignal);
}

export async function executeWebSearch(input: WebSearchToolArgs, abortSignal?: AbortSignal | undefined): Promise<WebSearchResult> {
	const config = await resolveWebSearchRuntimeConfig();
	if (config === null) {
		throw new Error("Web search is not enabled or the configured search provider is missing an API key.");
	}

	const adapter: WebSearchProviderAdapter | undefined = getWebSearchProviderAdapter(config.provider);
	if (adapter === undefined) {
		throw new Error(`Provider does not support Daedalus web search: ${config.provider}`);
	}
	return adapter.execute(config, input, abortSignal);
}
