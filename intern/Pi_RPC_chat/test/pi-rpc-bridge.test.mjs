import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
	BridgeActionError,
	PI_DEMO_TOOLS_EXTENSION,
	PI_RPC_ARGS,
	PiRpcBridge,
	extractAssistantText,
	sanitizeRpcMessage,
} from "../server/pi-rpc-bridge.mjs";
import {
	DEMO_DEPENDENCY_FAILURE_PROFILE,
	DEMO_DEPENDENCY_RETRY_PROFILE,
} from "../server/pi-demo-tools.mjs";
import { DEMO_TOOL_NAMES } from "../server/tool-catalog.mjs";

class FakePiChild extends EventEmitter {
	constructor() {
		super();
		this.stdout = new PassThrough();
		this.stderr = new PassThrough();
		this.writes = [];
		this.killSignals = [];
		this.stdin = {
			destroyed: false,
			writableEnded: false,
			write: (chunk, callback) => {
				this.writes.push(String(chunk));
				callback?.();
				return true;
			},
			end: () => {
				this.stdin.writableEnded = true;
			},
		};
	}

	get commands() {
		return this.writes.map((line) => JSON.parse(line));
	}

	command(type) {
		return this.commands.findLast((entry) => entry.type === type);
	}

	send(message, { crlf = false, chunks } = {}) {
		const encoded = Buffer.from(`${JSON.stringify(message)}${crlf ? "\r\n" : "\n"}`, "utf8");
		if (!chunks) {
			this.stdout.write(encoded);
			return;
		}

		let offset = 0;
		for (const size of chunks) {
			this.stdout.write(encoded.subarray(offset, offset + size));
			offset += size;
		}
		if (offset < encoded.length) this.stdout.write(encoded.subarray(offset));
	}

	close(code = 0, signal = null) {
		this.emit("close", code, signal);
	}

	kill(signal) {
		this.killSignals.push(signal);
		return true;
	}
}

class ManualTimers {
	constructor() {
		this.tasks = [];
		this.setTimeout = (callback, delay) => {
			const task = { callback, delay, cleared: false, ran: false };
			this.tasks.push(task);
			return task;
		};
		this.clearTimeout = (task) => {
			if (task) task.cleared = true;
		};
	}

	run(delay) {
		const task = this.tasks.find(
			(candidate) => !candidate.cleared && !candidate.ran && candidate.delay === delay,
		);
		assert.ok(task, `expected a pending ${delay}ms timer`);
		task.ran = true;
		task.callback();
		return task;
	}
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function startHarness(overrides = {}) {
	const child = new FakePiChild();
	const spawnCalls = [];
	const statuses = [];
	const records = [];
	const diagnostics = [];
	const bridge = new PiRpcBridge({
		spawnImpl: (command, args, options) => {
			spawnCalls.push({ command, args, options });
			return child;
		},
		resolveRpcEntry: () => "C:\\virtual\\pi-rpc-entry.js",
		now: () => new Date("2026-08-05T07:00:00.000Z"),
		...overrides,
	});
	bridge.on("status", (message) => statuses.push(message));
	bridge.on("rpc_record", (message) => records.push(message));
	bridge.on("diagnostic", (message) => diagnostics.push(message));

	const started = bridge.start();
	await nextTurn();
	const getState = child.command("get_state");
	assert.ok(getState, "start() should first request get_state");
	child.send({
		id: getState.id,
		type: "response",
		command: "get_state",
		success: true,
		data: {
			model: {
				provider: "demo-provider",
				id: "demo-model",
				baseUrl: "https://private.example.test",
				apiKey: "never-forward-this",
			},
			thinkingLevel: "medium",
			isStreaming: false,
			sessionFile: "C:\\private\\session.jsonl",
		},
	});
	await started;

	return { bridge, child, spawnCalls, statuses, records, diagnostics };
}

function promptAndGetCommand(harness, message = "你好，Pi") {
	const result = harness.bridge.prompt(message);
	const command = harness.child.command("prompt");
	assert.ok(command, "prompt() should write an RPC command");
	assert.equal(command.message, message);
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "sending");
	return { result, command };
}

test("start launches the pinned RPC entry with fixed safe arguments and waits for get_state", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());

	assert.equal(harness.spawnCalls.length, 1);
	assert.equal(harness.spawnCalls[0].command, process.execPath);
	assert.deepEqual(harness.spawnCalls[0].args, [
		"C:\\virtual\\pi-rpc-entry.js",
		...PI_RPC_ARGS,
	]);
	const rpcArguments = harness.spawnCalls[0].args.slice(1);
	assert.equal(rpcArguments.includes("--no-tools"), true);
	assert.equal(rpcArguments.filter((argument) => argument === "--tools").length, 1);
	const toolsIndex = rpcArguments.indexOf("--tools");
	const enabledTools = rpcArguments[toolsIndex + 1].split(",");
	assert.deepEqual(enabledTools, DEMO_TOOL_NAMES);
	assert.deepEqual(
		enabledTools.filter((name) => ["bash", "edit", "write"].includes(name)),
		[],
	);
	assert.equal(rpcArguments.filter((argument) => argument === "--extension").length, 1);
	const extensionIndex = rpcArguments.indexOf("--extension");
	assert.equal(rpcArguments[extensionIndex + 1], PI_DEMO_TOOLS_EXTENSION);
	assert.equal(path.isAbsolute(PI_DEMO_TOOLS_EXTENSION), true);
	assert.equal(
		PI_DEMO_TOOLS_EXTENSION.endsWith(path.join("server", "pi-demo-tools.mjs")),
		true,
	);
	assert.equal(
		rpcArguments.filter((argument) => argument === PI_DEMO_TOOLS_EXTENSION).length,
		1,
	);
	assert.deepEqual(harness.spawnCalls[0].options.stdio, ["pipe", "pipe", "pipe"]);
	assert.equal(harness.spawnCalls[0].options.windowsHide, true);
	assert.equal(harness.bridge.status, "idle");
	assert.deepEqual(harness.bridge.model, {
		provider: "demo-provider",
		id: "demo-model",
		thinkingLevel: "medium",
	});

	const stateRecord = harness.records.find(
		(record) => record.direction === "pi_to_web" && record.message.command === "get_state",
	);
	assert.deepEqual(stateRecord.message.data, {
		model: { provider: "demo-provider", id: "demo-model" },
		thinkingLevel: "medium",
		isStreaming: false,
	});
	assert.equal(JSON.stringify(stateRecord).includes("private.example"), false);
	assert.equal(JSON.stringify(stateRecord).includes("never-forward"), false);
});

test("response ids are correlated, accepted is not completion, and only agent_settled unlocks", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { result, command } = promptAndGetCommand(harness);

	assert.equal(result.turnId, "turn-1");
	assert.equal(
		harness.records.find((record) => record.message.id === command.id)?.turnId,
		"turn-1",
	);

	harness.child.send({
		id: "req-not-pending",
		type: "response",
		command: "prompt",
		success: true,
	});
	assert.equal(harness.bridge.turnState, "sending");
	assert.match(harness.diagnostics.at(-1).message, /Unmatched RPC response id/);

	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "accepted");
	assert.throws(() => harness.bridge.prompt("不能并发"), (error) => {
		assert.ok(error instanceof BridgeActionError);
		return error.code === "BUSY";
	});

	harness.child.send({ type: "agent_end", messages: [], willRetry: false });
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "accepted");

	harness.child.send({
		type: "message_update",
		message: { role: "assistant", content: [{ type: "text", text: "流" }] },
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "流" },
	});
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "streaming");

	const finalMessage = {
		type: "message_end",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal chain" },
				{ type: "text", text: "最终校准文本" },
			],
		},
	};
	harness.child.send(finalMessage);
	const messageEndRecord = harness.records.find((record) => record.message.type === "message_end");
	assert.equal(messageEndRecord.turnId, "turn-1");
	assert.equal(extractAssistantText(finalMessage), "最终校准文本");
	assert.deepEqual(messageEndRecord.message.message.content[0], {
		type: "thinking",
		hidden: true,
	});
	assert.equal(extractAssistantText(messageEndRecord.message), "最终校准文本");
	assert.equal(harness.bridge.status, "running");

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
	assert.equal(harness.bridge.activeTurn, null);
	assert.equal(harness.statuses.at(-1).turnId, "turn-1");
});

test("tool execution records keep one turnId, start streaming, and wait for agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness, "搜索项目中的 agent_settled");
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});
	assert.equal(harness.bridge.turnState, "accepted");

	const toolEvents = [
		{
			type: "tool_execution_start",
			toolCallId: "tool-call-1",
			toolName: "workspace_search",
			args: { query: "agent_settled" },
		},
		{
			type: "tool_execution_update",
			toolCallId: "tool-call-1",
			toolName: "workspace_search",
			args: { query: "agent_settled" },
			partialResult: {
				content: [{ type: "text", text: "正在搜索…" }],
				details: { status: "searching" },
			},
		},
		{
			type: "tool_execution_end",
			toolCallId: "tool-call-1",
			toolName: "workspace_search",
			result: {
				content: [{ type: "text", text: "server/pi-rpc-bridge.mjs:472" }],
				details: { matches: 1 },
			},
			isError: false,
		},
	];

	for (const [index, event] of toolEvents.entries()) {
		harness.child.send(event);
		assert.equal(harness.bridge.status, "running");
		assert.equal(
			harness.bridge.turnState,
			"streaming",
			`tool lifecycle event ${index + 1} must not settle the turn`,
		);
		assert.equal(harness.bridge.activeTurn?.id, "turn-1");
	}

	const toolRecords = harness.records.filter((record) =>
		toolEvents.some((event) => event.type === record.message.type),
	);
	assert.deepEqual(
		toolRecords.map((record) => record.message.type),
		toolEvents.map((event) => event.type),
	);
	assert.deepEqual(
		toolRecords.map((record) => record.turnId),
		["turn-1", "turn-1", "turn-1"],
	);
	assert.deepEqual(
		toolRecords.map((record) => record.message.toolCallId),
		["tool-call-1", "tool-call-1", "tool-call-1"],
	);
	assert.throws(() => harness.bridge.prompt("工具结束也不能抢跑"), (error) => error.code === "BUSY");

	harness.child.send({ type: "agent_end", messages: [], willRetry: false });
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "streaming");

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
	assert.equal(harness.bridge.activeTurn, null);
});

test("a tool timeout stays local, reaches the recovery turn, and settles only at agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness, "演练工具超时");
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	const toolCallId = "timeout-call-1";
	const timeoutDetails = {
		errorType: "TIMEOUT",
		errorCode: "DEMO_TOOL_TIMEOUT",
		scope: "tool_call",
		recoverable: true,
		timeoutMs: 700,
		simulatedWorkMs: 2_000,
	};
	harness.child.send({
		type: "tool_execution_start",
		toolCallId,
		toolName: "demo_timeout",
		args: {},
	});
	harness.child.send({
		type: "tool_execution_update",
		toolCallId,
		toolName: "demo_timeout",
		args: {},
		partialResult: {
			content: [{ type: "text", text: "等待 700 ms 截止时间…" }],
			details: { ...timeoutDetails, status: "waiting" },
		},
	});
	harness.child.send({
		type: "tool_execution_end",
		toolCallId,
		toolName: "demo_timeout",
		result: {
			content: [{ type: "text", text: "[DEMO_TOOL_TIMEOUT] 当前工具调用超时" }],
			details: timeoutDetails,
		},
		isError: true,
	});
	harness.child.send({
		type: "message_end",
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "demo_timeout",
			content: [{ type: "text", text: "[DEMO_TOOL_TIMEOUT] 当前工具调用超时" }],
			details: timeoutDetails,
			isError: true,
		},
	});

	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "streaming");
	assert.equal(harness.bridge.activeTurn?.id, "turn-1");
	assert.throws(() => harness.bridge.prompt("异常后仍不能并发"), (error) => error.code === "BUSY");

	harness.child.send({ type: "turn_start" });
	harness.child.send({
		type: "message_update",
		message: { role: "assistant", content: [{ type: "text", text: "这是局部工具超时，Pi 仍在运行。" }] },
		assistantMessageEvent: {
			type: "text_delta",
			contentIndex: 0,
			delta: "这是局部工具超时，Pi 仍在运行。",
		},
	});
	harness.child.send({ type: "agent_end", messages: [], willRetry: false });
	assert.equal(harness.bridge.status, "running");

	const timeoutRecord = harness.records.find(
		(record) => record.message.type === "tool_execution_end" && record.message.toolCallId === toolCallId,
	);
	assert.equal(timeoutRecord.turnId, "turn-1");
	assert.equal(timeoutRecord.message.isError, true);
	assert.deepEqual(timeoutRecord.message.result.details, timeoutDetails);

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
});

test("a simulated upstream 503 becomes toolResult, supports degraded output, and settles only at agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness, "演练上游依赖不可用");
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	const toolCallId = "dependency-call-1";
	const details = { ...DEMO_DEPENDENCY_FAILURE_PROFILE };
	const errorText = "[DEMO_DEPENDENCY_UNAVAILABLE] mock_profile_service returned HTTP 503";
	const events = [
		{ type: "turn_start" },
		{
			type: "tool_execution_start",
			toolCallId,
			toolName: "demo_dependency_failure",
			args: {},
		},
		{
			type: "tool_execution_update",
			toolCallId,
			toolName: "demo_dependency_failure",
			args: {},
			partialResult: {
				content: [{ type: "text", text: "正在连接模拟上游…" }],
				details: { ...details, status: "connecting" },
			},
		},
		{
			type: "tool_execution_end",
			toolCallId,
			toolName: "demo_dependency_failure",
			result: { content: [{ type: "text", text: errorText }], details },
			isError: true,
		},
		{
			type: "message_start",
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "demo_dependency_failure",
				content: [{ type: "text", text: errorText }],
				details,
				isError: true,
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "demo_dependency_failure",
				content: [{ type: "text", text: errorText }],
				details,
				isError: true,
			},
		},
		{ type: "turn_end", message: {}, toolResults: [] },
		{ type: "turn_start" },
		{
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "依赖不可用，以下为降级回答。" }] },
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "依赖不可用，以下为降级回答。",
			},
		},
		{ type: "turn_end", message: {}, toolResults: [] },
		{ type: "agent_end", messages: [], willRetry: false },
	];

	for (const event of events) harness.child.send(event);
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "streaming");
	assert.equal(harness.bridge.activeTurn?.id, "turn-1");
	assert.throws(() => harness.bridge.prompt("降级回答后仍不能并发"), (error) => error.code === "BUSY");

	const correlated = harness.records.filter((record) =>
		[
			"tool_execution_start",
			"tool_execution_update",
			"tool_execution_end",
			"message_start",
			"message_end",
		].includes(record.message.type) &&
		(record.message.toolCallId === toolCallId || record.message.message?.toolCallId === toolCallId),
	);
	assert.equal(correlated.length, 5);
	assert.equal(correlated.every((record) => record.turnId === "turn-1"), true);
	assert.deepEqual(
		correlated.find((record) => record.message.type === "tool_execution_end").message.result.details,
		details,
	);

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
});

test("a simulated 503 is retried inside one toolCall, ends successfully, and still waits for agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness, "演练上游 503 自动重试");
	harness.child.send({ id: command.id, type: "response", command: "prompt", success: true });

	const toolCallId = "dependency-retry-call-1";
	const attemptOne = {
		attempt: 1,
		outcome: "error",
		errorType: "UPSTREAM_UNAVAILABLE",
		errorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
		statusCode: 503,
		retryable: true,
	};
	const attemptTwo = { attempt: 2, outcome: "success", statusCode: 200 };
	const resultDetails = {
		...DEMO_DEPENDENCY_RETRY_PROFILE,
		status: "succeeded",
		attempts: 2,
		retryCount: 1,
		autoRetrySucceeded: true,
		recoveryMode: "tool_internal_retry",
		finalStatusCode: 200,
		retry: {
			phase: "succeeded",
			attempt: 2,
			maxAttempts: 2,
			maxRetries: 1,
			backoffMs: DEMO_DEPENDENCY_RETRY_PROFILE.retryDelayMs,
			autoRetrySucceeded: true,
			attempts: [attemptOne, attemptTwo],
		},
	};
	const toolResultText = "Attempt 1 HTTP 503; bounded retry; Attempt 2 HTTP 200";
	const events = [
		{ type: "turn_start" },
		{
			type: "tool_execution_start",
			toolCallId,
			toolName: "demo_dependency_retry",
			args: {},
		},
		{
			type: "tool_execution_update",
			toolCallId,
			toolName: "demo_dependency_retry",
			args: {},
			partialResult: {
				content: [{ type: "text", text: "Attempt 1/2 connecting" }],
				details: {
					...DEMO_DEPENDENCY_RETRY_PROFILE,
					status: "attempting",
					retry: { phase: "attempting", attempt: 1, maxAttempts: 2, maxRetries: 1, backoffMs: 450, attempts: [] },
				},
			},
		},
		{
			type: "tool_execution_update",
			toolCallId,
			toolName: "demo_dependency_retry",
			args: {},
			partialResult: {
				content: [{ type: "text", text: "Attempt 1/2 HTTP 503; backoff 450ms" }],
				details: {
					...DEMO_DEPENDENCY_RETRY_PROFILE,
					status: "backoff",
					retry: { phase: "backoff", attempt: 1, maxAttempts: 2, maxRetries: 1, backoffMs: 450, attempts: [attemptOne] },
				},
			},
		},
		{
			type: "tool_execution_update",
			toolCallId,
			toolName: "demo_dependency_retry",
			args: {},
			partialResult: {
				content: [{ type: "text", text: "Attempt 2/2 retrying" }],
				details: {
					...DEMO_DEPENDENCY_RETRY_PROFILE,
					status: "retrying",
					retry: { phase: "retrying", attempt: 2, maxAttempts: 2, maxRetries: 1, backoffMs: 450, attempts: [attemptOne] },
				},
			},
		},
		{
			type: "tool_execution_end",
			toolCallId,
			toolName: "demo_dependency_retry",
			result: { content: [{ type: "text", text: toolResultText }], details: resultDetails },
			isError: false,
		},
		{
			type: "message_start",
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "demo_dependency_retry",
				content: [{ type: "text", text: toolResultText }],
				details: resultDetails,
				isError: false,
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "demo_dependency_retry",
				content: [{ type: "text", text: toolResultText }],
				details: resultDetails,
				isError: false,
			},
		},
		{ type: "turn_end", message: {}, toolResults: [] },
		{ type: "turn_start" },
		{
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "第一次模拟 503，第二次模拟成功。" }] },
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "第一次模拟 503，第二次模拟成功。",
			},
		},
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "第一次模拟 503，第二次模拟成功。" }] } },
		{ type: "turn_end", message: {}, toolResults: [] },
		{ type: "agent_end", messages: [], willRetry: false },
	];

	for (const event of events) harness.child.send(event);
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "streaming");
	assert.throws(() => harness.bridge.prompt("工具成功后仍不能并发"), (error) => error.code === "BUSY");

	const toolEvents = harness.records.filter(
		(record) => record.message.toolCallId === toolCallId && record.message.type.startsWith("tool_execution_"),
	);
	assert.deepEqual(
		toolEvents.map((record) => record.message.type),
		[
			"tool_execution_start",
			"tool_execution_update",
			"tool_execution_update",
			"tool_execution_update",
			"tool_execution_end",
		],
	);
	assert.equal(toolEvents.every((record) => record.turnId === "turn-1"), true);
	assert.equal(toolEvents.at(-1).message.isError, false);
	assert.deepEqual(toolEvents.at(-1).message.result.details.retry.attempts, [attemptOne, attemptTwo]);
	assert.equal(
		harness.records.some(
			(record) => record.message.type === "tool_execution_end" && record.message.isError === true,
		),
		false,
	);

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
});

test("a prompt rejected before acceptance returns the bridge to idle without agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness, "会被拒绝");

	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: false,
		error: "provider unavailable",
	});

	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, null);
	assert.equal(harness.bridge.activeTurn, null);
	assert.match(harness.statuses.at(-1).error, /provider unavailable/);
});

test("abort response is only acknowledgement; the turn remains locked until agent_settled", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command: promptCommand } = promptAndGetCommand(harness, "请生成长回答");
	harness.child.send({
		id: promptCommand.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	const abortResult = harness.bridge.abort();
	const abortCommand = harness.child.command("abort");
	assert.ok(abortCommand);
	assert.equal(
		harness.records.find((record) => record.message.id === abortCommand.id)?.turnId,
		"turn-1",
	);
	assert.throws(() => harness.bridge.abort(), (error) => error.code === "ABORT_PENDING");

	harness.child.send({
		id: abortCommand.id,
		type: "response",
		command: "abort",
		success: true,
	});
	await abortResult;
	assert.equal(harness.bridge.status, "running");
	assert.equal(harness.bridge.turnState, "accepted");

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
});

test("abort response may arrive after agent_settled without reopening the turn", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());
	const { command: promptCommand } = promptAndGetCommand(harness, "请生成长回答");
	harness.child.send({
		id: promptCommand.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	const abortResult = harness.bridge.abort();
	const abortCommand = harness.child.command("abort");
	assert.ok(abortCommand);

	harness.child.send({ type: "agent_settled" });
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");

	harness.child.send({
		id: abortCommand.id,
		type: "response",
		command: "abort",
		success: true,
	});
	await abortResult;
	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
});

test("an unexpected child exit clears the active turn and marks the bridge dead", async () => {
	const harness = await startHarness();
	const { command } = promptAndGetCommand(harness);
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	harness.child.close(7, null);

	assert.equal(harness.bridge.status, "dead");
	assert.equal(harness.bridge.turnState, null);
	assert.equal(harness.bridge.activeTurn, null);
	assert.match(harness.statuses.at(-1).error, /exit code 7/);
	assert.match(harness.diagnostics.at(-1).message, /exit code 7/);
});

test("turn timeout sends abort, then kills Pi if the grace period expires", async () => {
	const timers = new ManualTimers();
	const harness = await startHarness({
		setTimeoutImpl: timers.setTimeout,
		clearTimeoutImpl: timers.clearTimeout,
		turnTimeoutMs: 25,
		abortGraceMs: 5,
	});
	const { command } = promptAndGetCommand(harness, "不会结束的请求");
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	timers.run(25);
	const abortCommand = harness.child.command("abort");
	assert.ok(abortCommand, "timeout should send abort before killing the process");
	assert.equal(harness.bridge.status, "running");
	assert.match(harness.statuses.at(-1).error, /超过 180 秒/);

	timers.run(5);
	assert.deepEqual(harness.child.killSignals, ["SIGTERM"]);
	assert.equal(harness.bridge.status, "dead");
	assert.match(harness.statuses.at(-1).error, /did not settle within 5 seconds/);
});

test("an RPC command response timeout fails startup without calling a real model", async () => {
	const timers = new ManualTimers();
	const child = new FakePiChild();
	const statuses = [];
	const bridge = new PiRpcBridge({
		spawnImpl: () => child,
		resolveRpcEntry: () => "C:\\virtual\\pi-rpc-entry.js",
		setTimeoutImpl: timers.setTimeout,
		clearTimeoutImpl: timers.clearTimeout,
		requestTimeoutMs: 12,
		forceKillMs: 1,
	});
	bridge.on("status", (message) => statuses.push(message));

	const started = bridge.start();
	await nextTurn();
	assert.ok(child.command("get_state"));

	timers.run(12);
	await assert.rejects(started, /command timed out after 12 ms: get_state/);
	assert.equal(bridge.status, "dead");
	assert.deepEqual(child.killSignals, ["SIGTERM"]);
	assert.match(statuses.at(-1).error, /command timed out/);

	timers.run(1);
	assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
});

test("agent_settled during timeout grace cancels the forced kill", async (t) => {
	const timers = new ManualTimers();
	const harness = await startHarness({
		setTimeoutImpl: timers.setTimeout,
		clearTimeoutImpl: timers.clearTimeout,
		turnTimeoutMs: 25,
		abortGraceMs: 5,
	});
	t.after(() => harness.bridge.stop());
	const { command } = promptAndGetCommand(harness);
	harness.child.send({
		id: command.id,
		type: "response",
		command: "prompt",
		success: true,
	});

	timers.run(25);
	harness.child.send({ type: "agent_settled" });

	assert.equal(harness.bridge.status, "idle");
	assert.equal(harness.bridge.turnState, "settled");
	assert.equal(timers.tasks.find((task) => task.delay === 5).cleared, true);
	assert.deepEqual(harness.child.killSignals, []);
});

test("browser actions are allow-listed and prompt input is bounded", async (t) => {
	const harness = await startHarness();
	t.after(() => harness.bridge.stop());

	await assert.rejects(
		harness.bridge.handleClientAction({ type: "set_model", provider: "x", modelId: "y" }),
		(error) => error.code === "UNSUPPORTED_ACTION",
	);
	assert.throws(() => harness.bridge.prompt("   "), (error) => error.code === "INVALID_MESSAGE");
	assert.throws(
		() => harness.bridge.prompt("x".repeat(8_001)),
		(error) => error.code === "MESSAGE_TOO_LONG",
	);
});

test("sanitization removes secrets and hidden reasoning while preserving visible text", () => {
	const sanitized = sanitizeRpcMessage({
		type: "message_end",
		apiKey: "top-secret",
		nested: {
			authorization: "Bearer secret",
			base_url: "https://private.example.test",
			content: [
				{ type: "thinking", thinking: "private thought" },
				{ type: "text", text: "public answer" },
			],
		},
	});

	assert.equal("apiKey" in sanitized, false);
	assert.equal("authorization" in sanitized.nested, false);
	assert.equal("base_url" in sanitized.nested, false);
	assert.deepEqual(sanitized.nested.content, [
		{ type: "thinking", hidden: true },
		{ type: "text", text: "public answer" },
	]);
	assert.equal(JSON.stringify(sanitized).includes("private thought"), false);
	assert.equal(extractAssistantText({ role: "assistant", content: "plain text" }), "plain text");
	assert.equal(extractAssistantText({ role: "user", content: "not assistant" }), "");
});
