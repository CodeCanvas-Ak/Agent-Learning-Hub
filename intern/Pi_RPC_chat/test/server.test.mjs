import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import WebSocket from "ws";

import { createPiRpcServer } from "../server/index.mjs";

class FakeBridge extends EventEmitter {
	constructor() {
		super();
		this.status = "idle";
		this.actions = [];
	}

	getStatusMessage(error) {
		return {
			type: "bridge_status",
			status: this.status,
			turnId: null,
			turnState: null,
			model: { provider: "fake", id: "test-model", thinkingLevel: "off" },
			...(error ? { error } : {}),
		};
	}

	async start() {
		const status = this.getStatusMessage();
		this.emit("message", status);
		return status;
	}

	async stop() {}

	async handleClientAction(action) {
		this.actions.push(action);
	}
}

function firstWebSocketMessage(url, origin) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url, { origin });
		const timer = setTimeout(() => reject(new Error("WebSocket message timeout")), 5_000);
		socket.once("message", (data) => {
			clearTimeout(timer);
			const value = JSON.parse(data.toString());
			socket.close();
			resolve(value);
		});
		socket.once("error", reject);
	});
}

function nextWebSocketMessage(socket) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("WebSocket message timeout")), 5_000);
		const onMessage = (data) => {
			clearTimeout(timer);
			socket.off("error", onError);
			resolve(JSON.parse(data.toString()));
		};
		const onError = (error) => {
			clearTimeout(timer);
			socket.off("message", onMessage);
			reject(error);
		};
		socket.once("message", onMessage);
		socket.once("error", onError);
	});
}

test("local server serves the UI with security headers and /ws status", async (t) => {
	const bridge = new FakeBridge();
	const runtime = createPiRpcServer({ bridge, port: 0, logger: { error() {} } });
	t.after(() => runtime.stop());
	const listening = await runtime.start();
	await listening.bridgeReady;

	const response = await fetch(listening.url);
	assert.equal(response.status, 200);
	const html = await response.text();
	assert.match(html, /Pi RPC 对话实验台/);
	assert.match(html, /FAULT LAB · BLACK BOX/);
	assert.match(html, /demo_dependency_failure/);
	assert.match(html, /demo_dependency_retry/);
	assert.match(html, /503 自动重试/);
	assert.match(html, /生成中点击“停止”/);
	assert.equal(response.headers.get("x-powered-by"), null);
	assert.equal(response.headers.get("x-content-type-options"), "nosniff");
	assert.match(response.headers.get("content-security-policy"), /connect-src 'self' ws:/);

	const status = await firstWebSocketMessage(
		listening.url.replace("http://", "ws://") + "/ws",
		listening.url,
	);
	assert.equal(status.type, "bridge_status");
	assert.equal(status.status, "idle");
	assert.equal(status.model.id, "test-model");
});

test("server broadcasts tool lifecycle rpc_records without changing their turn correlation", async (t) => {
	const bridge = new FakeBridge();
	const runtime = createPiRpcServer({ bridge, port: 0, logger: { error() {} } });
	t.after(() => runtime.stop());
	const listening = await runtime.start();
	await listening.bridgeReady;

	const socket = new WebSocket(listening.url.replace("http://", "ws://") + "/ws", {
		origin: listening.url,
	});
	t.after(() => socket.terminate());
	assert.equal((await nextWebSocketMessage(socket)).type, "bridge_status");

	const record = {
		type: "rpc_record",
		direction: "pi_to_web",
		turnId: "turn-7",
		time: "2026-08-05T07:00:00.000Z",
		message: {
			type: "tool_execution_update",
			toolCallId: "tool-call-3",
			toolName: "workspace_read",
			partialResult: {
				content: [{ type: "text", text: "正在读取 server/index.mjs…" }],
			},
		},
	};
	const broadcast = nextWebSocketMessage(socket);
	bridge.emit("message", record);
	assert.deepEqual(await broadcast, record);
});

test("WebSocket endpoint rejects a cross-origin browser connection", async (t) => {
	const runtime = createPiRpcServer({ bridge: new FakeBridge(), port: 0, logger: { error() {} } });
	t.after(() => runtime.stop());
	const listening = await runtime.start();
	await listening.bridgeReady;

	const status = await new Promise((resolve) => {
		const socket = new WebSocket(listening.url.replace("http://", "ws://") + "/ws", {
			origin: "http://untrusted.example",
		});
		socket.once("unexpected-response", (_request, response) => resolve(response.statusCode));
		socket.once("error", () => resolve("error"));
	});

	assert.equal(status, 401);
});
