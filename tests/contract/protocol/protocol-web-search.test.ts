import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type WebSocket from "ws";
import { clientRequestSchema } from "../../../src/protocol/schema.js";
import { handleCoreRequest } from "../../../src/server/handlers/core-handlers.js";
import type { WebSearchSettingsStatus } from "../../../src/web-search-settings-store.js";
import { installMemorySecretStore, resetSecretStoreDriver } from "../../helpers/secret-store.js";

test("Studio can discover, select, enable and disable Parallel over the existing settings RPC", async (t) => {
	const previous = process.env.USERPROFILE;
	const dir = await mkdtemp(join(tmpdir(), "daedalus-search-rpc-"));
	process.env.USERPROFILE = dir;
	installMemorySecretStore();
	t.after(async () => {
		if (previous === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previous;
		resetSecretStoreDriver();
		await rm(dir, { recursive: true, force: true });
	});
	const network = t.mock.method(globalThis, "fetch", () => assert.fail("Settings must stay offline"));
	async function settings(params?: Record<string, unknown>): Promise<WebSearchSettingsStatus> {
		const method = params ? "webSearchSettings.update" : "webSearchSettings.get";
		const request = clientRequestSchema.parse({ type: "request", id: "search", method, params });
		let response = "";
		const socket = { readyState: 1, send: (value: string) => { response = value; } } as WebSocket;
		await handleCoreRequest(socket, request, {} as never, {} as never);
		return JSON.parse(response).result;
	}
	const initial = await settings();
	assert.equal(initial.enabled, false);
	const option = initial.models.find(item => item.provider === "parallel");
	assert.ok(option?.configured);
	assert.equal(option.apiKeyMasked, null);
	assert.equal((await settings({ provider: option.provider, model: option.model })).available, false);
	assert.equal((await settings({ enabled: true })).available, true);
	assert.equal((await settings()).provider, "parallel");
	assert.equal((await settings({ enabled: false })).available, false);
	assert.equal(network.mock.callCount(), 0);
});
