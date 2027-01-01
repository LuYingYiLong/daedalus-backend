import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import manifest from "../../../package.json" with { type: "json" };
import { executeWebFetch, executeWebSearch } from "../../../src/providers/web-search.js";
import { executeLlmToolWithIdempotency } from "../../../src/tools/tool-idempotency.js";
import { updateWebSearchSettings } from "../../../src/web-search-settings-store.js";
import { installMemorySecretStore, resetSecretStoreDriver } from "../../helpers/secret-store.js";

type ToolCall = { id: number; params: { name: string; arguments: Record<string, unknown> } };
type Reply = (call: ToolCall, init: RequestInit) => Response | Promise<Response>;

async function setup(t: TestContext, reply: Reply, session = true, cleanupStatus = 204) {
	const previous = process.env.USERPROFILE;
	const dir = await mkdtemp(join(tmpdir(), "daedalus-parallel-"));
	process.env.USERPROFILE = dir;
	installMemorySecretStore({ "provider:zhipu:api_key": "unused-test-key" });
	t.after(async () => {
		if (previous === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previous;
		resetSecretStoreDriver();
		await rm(dir, { recursive: true, force: true });
	});
	const methods: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
		const headers = new Headers(init.headers);
		assert.equal(String(url), "https://mcp.parallel.ai/mcp?tools=web_search");
		assert.equal(init.redirect, "error");
		assert.equal(init.credentials, "omit");
		assert.equal(headers.get("user-agent"), `${manifest.name}/${manifest.version}`);
		assert.equal(headers.has("authorization") || headers.has("cookie") || headers.has("x-api-key"), false);
		const rpc = init.body ? JSON.parse(String(init.body)) : {};
		methods.push(rpc.method ?? init.method);
		if (rpc.method === "initialize") {
			return Response.json({
				jsonrpc: "2.0", id: rpc.id,
				result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
			}, { headers: session ? { "mcp-session-id": "fixture" } : {} });
		}
		assert.equal(headers.get("mcp-protocol-version"), "2025-03-26");
		assert.equal(headers.has("mcp-session-id"), session);
		if (init.method === "GET") return new Response(null, { status: 405 });
		if (init.method === "DELETE") {
			assert.equal(init.signal?.aborted, false);
			return new Response(null, { status: cleanupStatus });
		}
		if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
		assert.equal(rpc.method, "tools/call");
		assert.equal(rpc.params.name, "web_search");
		return reply(rpc, init);
	});
	await updateWebSearchSettings({ provider: "parallel", enabled: true, maxResults: 1 });
	return methods;
}

const source = { title: "Godot 版本", url: "https://example.org/release", publish_date: "2026-01-01", excerpts: ["one", "two"] };
const payload = { results: [{ url: "file:///private" }, source, source, { title: null, url: "https://example.org/docs" }] };

test("native search sends only the query and returns bounded, deduplicated Parallel citations", async t => {
	const query = "Godot 最新版本 有哪些变化？";
	const methods = await setup(t, ({ id, params }) => {
		assert.deepEqual(Object.keys(params.arguments).sort(), ["objective", "search_queries"]);
		assert.equal(params.arguments.objective, query);
		return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: payload } });
	});
	const tool = await executeLlmToolWithIdempotency({} as never, "mcp_web_search", { query, reason: "private chat context" });
	const result = JSON.parse(tool.content);
	assert.equal(result.provider, "parallel");
	assert.deepEqual(result.results, [{ title: source.title, url: source.url, summary: "one\ntwo", publishedAt: source.publish_date }]);
	assert.deepEqual(methods, ["initialize", "notifications/initialized", "GET", "tools/call", "DELETE"]);
	assert.equal((await executeWebSearch({ query, maxResults: 2 })).results[1]?.title, "example.org");
	assert.deepEqual((await executeWebSearch({ query, maxResults: 0 })).results, []);
});

test("split SSE JSON text resolves by ID without an issued session", async t => {
	const methods = await setup(t, ({ id, params }) => {
		assert.deepEqual(params.arguments.search_queries, ["site:example.org Godot 4 release notes and"]);
		const data = JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ results: [{ url: "https://outside.test/" }, source] }) }] } });
		const stream = new ReadableStream({
			start(controller) {
				for (const part of ['data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"ok"}}\n\n', "data: " + data.slice(0, 20), data.slice(20) + "\n\n"]) {
					controller.enqueue(new TextEncoder().encode(part));
				}
				controller.close();
			}
		});
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	}, false);
	const result = await executeWebSearch({ query: "Godot 4 release notes and changes in editor site:example.org" });
	assert.equal(result.results[0]?.url, source.url);
	assert.equal(methods.includes("DELETE"), false);
});

test("disabled, invalid, pre-cancelled and unsupported fetch requests send nothing", async t => {
	const methods = await setup(t, () => assert.fail("unexpected network request"));
	await assert.rejects(executeWebFetch({ url: source.url }), /does not support/u);
	await assert.rejects(executeWebSearch({ query: "Godot site:example.org/docs" }), /bare domain/u);
	await assert.rejects(executeWebSearch({ query: " " }), /query/u);
	await assert.rejects(executeWebSearch({ query: "长".repeat(1001) }), /query/u);
	await assert.rejects(executeWebSearch({ query: "test" }, AbortSignal.abort()), { name: "AbortError" });
	await updateWebSearchSettings({ enabled: false });
	await assert.rejects(executeWebSearch({ query: "test" }), /not enabled/u);
	assert.deepEqual(methods, []);
});

test("cancellation reaches the HTTP request and still terminates the session", async t => {
	const controller = new AbortController();
	const methods = await setup(t, async (_, init) => {
		controller.abort();
		assert.ok(init.signal?.aborted);
		throw init.signal.reason;
	});
	await assert.rejects(executeWebSearch({ query: "Godot" }, controller.signal), { name: "AbortError" });
	assert.equal(methods.at(-1), "DELETE");
});

test("HTTP, protocol, tool and malformed response errors stay private and clean up", async t => {
	let reply: Reply = () => new Response("private", { status: 429, headers: { "Retry-After": "15" } });
	const methods = await setup(t, (call, init) => reply(call, init));
	const search = () => executeWebSearch({ query: "Godot" });
	await assert.rejects(search(), /HTTP 429.*15 seconds/u);
	reply = ({ id }) => Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "private" } });
	await assert.rejects(search(), /^Error: Parallel search failed or returned an invalid response\.$/u);
	reply = ({ id }) => Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "private" }] } });
	await assert.rejects(search(), /tool error/u);
	reply = () => new Response("private", { headers: { "content-type": "application/json" } });
	await assert.rejects(search(), /invalid response/u);
	reply = () => Response.json({ data: "a".repeat(2 ** 21) });
	await assert.rejects(search(), /too large/u);
	assert.equal(methods.filter(method => method === "DELETE").length, 5);
});

test("large excerpts stay within the native tool JSON budget even if session cleanup fails", async t => {
	const results = Array.from({ length: 100 }, (_, i) => ({
		url: `https://example.org/${i}`, excerpts: ["x".repeat(5000)]
	}));
	const methods = await setup(t, ({ id }) => Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: { results } } }), true, 500);
	const tool = await executeLlmToolWithIdempotency({} as never, "mcp_web_search", { query: "Godot", maxResults: 100 });
	assert.equal(tool.truncated, false);
	assert.ok(JSON.parse(tool.content).results.length > 0);
	assert.equal(methods.at(-1), "DELETE");
});
