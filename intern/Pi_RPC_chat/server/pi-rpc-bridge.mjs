import { EventEmitter } from "node:events";
import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";

import { attachJsonlLineReader, serializeJsonLine } from "./jsonl-reader.mjs";
import { DEMO_TOOL_CATALOG, DEMO_TOOL_NAMES } from "./tool-catalog.mjs";

export const PI_DEMO_TOOLS_EXTENSION = fileURLToPath(new URL("./pi-demo-tools.mjs", import.meta.url));

export const PI_RPC_ARGS = Object.freeze([
	"--offline",
	"--no-session",
	"--no-tools",
	"--tools",
	DEMO_TOOL_NAMES.join(","),
	"--no-extensions",
	"--extension",
	PI_DEMO_TOOLS_EXTENSION,
	"--no-skills",
	"--no-prompt-templates",
	"--no-context-files",
	"--no-approve",
]);

const BRIDGE_STATUSES = new Set(["starting", "idle", "running", "dead"]);
const SENSITIVE_KEYS = new Set([
	"apikey",
	"authorization",
	"baseurl",
	"cookie",
	"credentials",
	"headers",
	"password",
	"proxyurl",
	"secret",
	"sessionfile",
	"token",
]);
const THINKING_KEYS = new Set(["analysis", "reasoningcontent", "thinking"]);

export class BridgeActionError extends Error {
	constructor(message, code = "INVALID_ACTION") {
		super(message);
		this.name = "BridgeActionError";
		this.code = code;
	}
}

export function resolvePiRpcEntry() {
	return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

function normalizedKey(key) {
	return key.toLowerCase().replaceAll("_", "").replaceAll("-", "");
}

function sanitizeValue(value, seen) {
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[circular]";
	seen.add(value);

	if (Array.isArray(value)) {
		const result = value.map((item) => sanitizeValue(item, seen));
		seen.delete(value);
		return result;
	}

	if (value.type === "thinking" || value.type === "thinking_delta") {
		seen.delete(value);
		return { type: value.type, hidden: true };
	}

	const result = {};
	for (const [key, child] of Object.entries(value)) {
		const compactKey = normalizedKey(key);
		if (SENSITIVE_KEYS.has(compactKey)) continue;
		if (THINKING_KEYS.has(compactKey) && typeof child !== "boolean") {
			result[key] = "[hidden]";
			continue;
		}
		result[key] = sanitizeValue(child, seen);
	}

	seen.delete(value);
	return result;
}

/**
 * Remove local configuration and hidden-reasoning content before a Pi record is
 * allowed to cross the WebSocket boundary.
 */
export function sanitizeRpcMessage(message) {
	if (
		message?.type === "response" &&
		message.command === "get_state" &&
		message.success === true
	) {
		const model = message.data?.model;
		return {
			id: message.id,
			type: "response",
			command: "get_state",
			success: true,
			data: {
				model: model ? { provider: model.provider ?? null, id: model.id ?? null } : null,
				thinkingLevel: message.data?.thinkingLevel ?? null,
				isStreaming: Boolean(message.data?.isStreaming),
			},
		};
	}

	return sanitizeValue(message, new WeakSet());
}

/** Return the visible text of an assistant message or message_end event. */
export function extractAssistantText(value) {
	const message = value?.type === "message_end" ? value.message : value;
	if (!message || message.role !== "assistant") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

function publicModelFromState(data) {
	if (!data?.model) return null;
	return {
		provider: data.model.provider ?? null,
		id: data.model.id ?? null,
		thinkingLevel: data.thinkingLevel ?? null,
	};
}

function asError(value) {
	return value instanceof Error ? value : new Error(String(value));
}

/**
 * One long-lived Pi RPC subprocess shared by the local web client.
 *
 * Public events:
 * - "message": a bridge_status or rpc_record WebSocket envelope
 * - "status": a bridge_status envelope
 * - "rpc_record": an rpc_record envelope
 * - "diagnostic": local-only stderr/transport diagnostics
 */
export class PiRpcBridge extends EventEmitter {
	constructor({
		spawnImpl = nodeSpawn,
		resolveRpcEntry: resolveRpcEntryImpl = resolvePiRpcEntry,
		now = () => new Date(),
		setTimeoutImpl = setTimeout,
		clearTimeoutImpl = clearTimeout,
		requestTimeoutMs = 30_000,
		turnTimeoutMs = 180_000,
		abortGraceMs = 5_000,
		forceKillMs = 1_000,
		cwd = process.cwd(),
		env = process.env,
	} = {}) {
		super();
		this.spawnImpl = spawnImpl;
		this.resolveRpcEntry = resolveRpcEntryImpl;
		this.now = now;
		this.setTimeoutImpl = setTimeoutImpl;
		this.clearTimeoutImpl = clearTimeoutImpl;
		this.requestTimeoutMs = requestTimeoutMs;
		this.turnTimeoutMs = turnTimeoutMs;
		this.abortGraceMs = abortGraceMs;
		this.forceKillMs = forceKillMs;
		this.cwd = cwd;
		this.env = env;

		this.status = "dead";
		this.turnState = null;
		this.model = null;
		this.child = null;
		this.activeTurn = null;
		this.pendingRequests = new Map();
		this.sessionResetPending = false;
		this.requestSequence = 0;
		this.turnSequence = 0;
		this.childCleanup = null;
		this.stopping = false;
	}

	getStatusMessage(error) {
		const turnId = this.activeTurn?.id ?? (this.turnState === "settled" ? this.lastTurnId ?? null : null);
		return {
			type: "bridge_status",
			status: this.status,
			turnId,
			turnState: this.turnState,
			model: this.model,
			tools: DEMO_TOOL_CATALOG,
			...(error ? { error: String(error) } : {}),
		};
	}

	async start() {
		if (this.status === "starting" || this.status === "idle" || this.status === "running") {
			throw new BridgeActionError("Pi is already running", "ALREADY_RUNNING");
		}

		this.stopping = false;
		this.model = null;
		this.turnState = null;
		this.lastTurnId = null;
		this.#emitStatus("starting");

		let entryPath;
		let child;
		try {
			entryPath = await this.resolveRpcEntry();
			child = this.spawnImpl(process.execPath, [entryPath, ...PI_RPC_ARGS], {
				cwd: this.cwd,
				env: this.env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			const failure = asError(error);
			this.#markDead(`无法启动 Pi RPC：${failure.message}`);
			throw failure;
		}

		this.child = child;
		this.#bindChild(child);

		try {
			const response = await this.#sendCommand({ type: "get_state" }, { turnId: null });
			if (child !== this.child) throw new Error("Pi RPC exited during startup");
			if (!response.success) throw new Error(response.error || "get_state failed");

			this.model = publicModelFromState(response.data);
			this.turnState = null;
			this.#emitStatus("idle");
			return this.getStatusMessage();
		} catch (error) {
			const failure = asError(error);
			if (child === this.child) {
				this.#failTransport(new Error(`Pi RPC 初始化失败：${failure.message}`), child, true);
			}
			throw failure;
		}
	}

	async restart() {
		if (this.status !== "dead") {
			throw new BridgeActionError("Only a dead Pi process can be restarted", "NOT_DEAD");
		}
		return this.start();
	}

	prompt(message) {
		if (this.status !== "idle" || this.activeTurn || this.sessionResetPending) {
			throw new BridgeActionError("Pi is busy; wait for agent_settled", "BUSY");
		}
		if (typeof message !== "string" || message.trim().length === 0) {
			throw new BridgeActionError("Message cannot be empty", "INVALID_MESSAGE");
		}
		if (message.length > 8_000) {
			throw new BridgeActionError("Message is limited to 8000 characters", "MESSAGE_TOO_LONG");
		}

		const turn = {
			id: `turn-${++this.turnSequence}`,
			phase: "sending",
			abortRequested: false,
			timedOut: false,
			timeoutHandle: null,
			forceHandle: null,
		};
		this.activeTurn = turn;
		this.turnState = "sending";
		this.#emitStatus("running");

		turn.timeoutHandle = this.setTimeoutImpl(() => {
			this.#onTurnTimeout(turn.id);
		}, this.turnTimeoutMs);

		this.#sendCommand(
			{ type: "prompt", message },
			{
				turnId: turn.id,
				onResponse: (response) => this.#onPromptResponse(turn.id, response),
			},
		).catch((error) => {
			if (this.activeTurn?.id === turn.id && this.status !== "dead") {
				this.#finishRejectedTurn(turn.id, asError(error).message);
			}
		});

		return { turnId: turn.id };
	}

	abort() {
		if (this.status !== "running" || !this.activeTurn) {
			throw new BridgeActionError("There is no running turn to abort", "NOT_RUNNING");
		}
		if (this.activeTurn.abortRequested) {
			throw new BridgeActionError("Abort has already been requested", "ABORT_PENDING");
		}
		return this.#sendAbort(this.activeTurn, "user");
	}

	async newSession() {
		if (this.status !== "idle" || this.activeTurn) {
			throw new BridgeActionError("New session is available only while idle", "BUSY");
		}
		if (this.sessionResetPending) {
			throw new BridgeActionError("A new-session request is already pending", "BUSY");
		}

		this.sessionResetPending = true;
		try {
			const response = await this.#sendCommand({ type: "new_session" }, { turnId: null });
			if (!response.success) throw new BridgeActionError(response.error || "new_session failed", "RPC_ERROR");
			if (response.data?.cancelled) throw new BridgeActionError("Pi cancelled the new session", "RPC_CANCELLED");

			this.turnState = null;
			this.lastTurnId = null;
			this.#emitStatus("idle");
			return response;
		} finally {
			this.sessionResetPending = false;
		}
	}

	async handleClientAction(action) {
		if (!action || typeof action !== "object" || Array.isArray(action) || typeof action.type !== "string") {
			throw new BridgeActionError("WebSocket message must be an action object", "INVALID_ACTION");
		}

		switch (action.type) {
			case "prompt":
				return this.prompt(action.message);
			case "abort":
				return this.abort();
			case "new_session":
				return this.newSession();
			case "restart":
				return this.restart();
			default:
				throw new BridgeActionError(`Unsupported browser action: ${action.type}`, "UNSUPPORTED_ACTION");
		}
	}

	async stop() {
		this.stopping = true;
		this.#clearActiveTurn();
		this.#rejectAllPending(new Error("Bridge is shutting down"));

		const child = this.child;
		this.child = null;
		this.childCleanup?.();
		this.childCleanup = null;
		if (!child) return;

		try {
			child.stdin?.end();
		} catch {
			// The process may already have closed its stdin.
		}
		this.#terminateChild(child);
	}

	#bindChild(child) {
		const detachStdout = attachJsonlLineReader(
			child.stdout,
			(line) => this.#onStdoutLine(child, line),
			{ onError: (error) => this.#failTransport(asError(error), child, true) },
		);

		const stderrDecoder = new StringDecoder("utf8");
		const onStderrData = (chunk) => {
			const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
			if (text) this.emit("diagnostic", { stream: "stderr", message: text, time: this.#isoNow() });
		};
		const onStderrEnd = () => {
			const text = stderrDecoder.end();
			if (text) this.emit("diagnostic", { stream: "stderr", message: text, time: this.#isoNow() });
		};
		child.stderr?.on("data", onStderrData);
		child.stderr?.on("end", onStderrEnd);

		const onError = (error) => this.#failTransport(asError(error), child, false);
		const onClose = (code, signal) => {
			if (child !== this.child) return;
			if (this.stopping) {
				this.child = null;
				return;
			}
			const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
			this.#failTransport(new Error(`Pi RPC process closed (${detail})`), child, false);
		};
		child.once("error", onError);
		child.once("close", onClose);

		this.childCleanup = () => {
			detachStdout();
			child.stderr?.off("data", onStderrData);
			child.stderr?.off("end", onStderrEnd);
			child.off("error", onError);
			child.off("close", onClose);
		};
	}

	#onStdoutLine(child, line) {
		if (child !== this.child) return;
		let message;
		try {
			message = JSON.parse(line);
		} catch (error) {
			this.#failTransport(new Error(`Invalid JSONL from Pi RPC: ${asError(error).message}`), child, true);
			return;
		}

		if (!message || typeof message !== "object" || Array.isArray(message)) {
			this.#failTransport(new Error("Pi RPC emitted a non-object JSON record"), child, true);
			return;
		}

		this.#onRpcMessage(message);
	}

	#onRpcMessage(message) {
		let pending = null;
		let turnId = this.activeTurn?.id ?? null;
		if (message.type === "response") {
			pending = typeof message.id === "string" ? this.pendingRequests.get(message.id) : null;
			turnId = pending?.turnId ?? null;
		}

		this.#emitRpcRecord("pi_to_web", turnId, message);

		if (message.type === "response") {
			if (!pending) {
				this.emit("diagnostic", {
					stream: "protocol",
					message: `Unmatched RPC response id: ${String(message.id)}`,
					time: this.#isoNow(),
				});
				return;
			}

			this.pendingRequests.delete(message.id);
			if (pending.timeoutHandle !== null) this.clearTimeoutImpl(pending.timeoutHandle);
			try {
				pending.onResponse?.(message);
			} finally {
				pending.resolve(message);
			}
			return;
		}

		if (!this.activeTurn) return;
		const assistantEventType = message.assistantMessageEvent?.type;
		const startsVisibleActivity =
			message.type === "tool_execution_start" ||
			(message.type === "message_update" &&
				["text_delta", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(assistantEventType));
		if (startsVisibleActivity && this.activeTurn.phase !== "streaming") {
			this.activeTurn.phase = "streaming";
			this.turnState = "streaming";
			this.#emitStatus("running");
		}

		if (message.type === "agent_settled") {
			this.#finishSettledTurn(this.activeTurn.id);
		}
	}

	#onPromptResponse(turnId, response) {
		if (this.activeTurn?.id !== turnId) return;
		if (!response.success) {
			this.#finishRejectedTurn(turnId, response.error || "Prompt was rejected before acceptance");
			return;
		}

		if (this.activeTurn.phase === "sending") {
			this.activeTurn.phase = "accepted";
			this.turnState = "accepted";
			this.#emitStatus("running");
		}
	}

	#finishRejectedTurn(turnId, error) {
		if (this.activeTurn?.id !== turnId) return;
		this.#clearActiveTurn();
		this.turnState = null;
		this.lastTurnId = null;
		this.#emitStatus("idle", error);
	}

	#finishSettledTurn(turnId) {
		if (this.activeTurn?.id !== turnId) return;
		this.#clearActiveTurn();
		this.lastTurnId = turnId;
		this.turnState = "settled";
		this.#emitStatus("idle");
	}

	#clearActiveTurn() {
		const turn = this.activeTurn;
		if (!turn) return;
		if (turn.timeoutHandle !== null) this.clearTimeoutImpl(turn.timeoutHandle);
		if (turn.forceHandle !== null) this.clearTimeoutImpl(turn.forceHandle);
		this.activeTurn = null;
	}

	#onTurnTimeout(turnId) {
		const turn = this.activeTurn;
		if (!turn || turn.id !== turnId) return;
		turn.timedOut = true;
		this.#emitStatus("running", "本轮超过 180 秒，已请求 Pi 中止");

		if (!turn.abortRequested) {
			this.#sendAbort(turn, "timeout").catch((error) => {
				this.emit("diagnostic", {
					stream: "protocol",
					message: `Timeout abort failed: ${asError(error).message}`,
					time: this.#isoNow(),
				});
			});
		}

		turn.forceHandle = this.setTimeoutImpl(() => {
			if (this.activeTurn?.id !== turnId) return;
			const child = this.child;
			if (child) {
				this.#failTransport(new Error("Pi did not settle within 5 seconds after timeout abort"), child, true);
			}
		}, this.abortGraceMs);
	}

	#sendAbort(turn, reason) {
		turn.abortRequested = true;
		return this.#sendCommand(
			{ type: "abort" },
			{
				turnId: turn.id,
				onResponse: (response) => {
					if (!response.success) {
						this.emit("diagnostic", {
							stream: "protocol",
							message: `${reason} abort rejected: ${response.error || "unknown error"}`,
							time: this.#isoNow(),
						});
					}
				},
			},
		);
	}

	#sendCommand(command, { turnId = null, onResponse } = {}) {
		const child = this.child;
		if (!child || this.status === "dead") {
			return Promise.reject(new Error("Pi RPC process is not available"));
		}
		if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
			return Promise.reject(new Error("Pi RPC stdin is not writable"));
		}

		const id = `req-${++this.requestSequence}`;
		const rpcCommand = { id, ...command };
		let resolveRequest;
		let rejectRequest;
		const result = new Promise((resolve, reject) => {
			resolveRequest = resolve;
			rejectRequest = reject;
		});
		this.pendingRequests.set(id, {
			command: command.type,
			turnId,
			onResponse,
			resolve: resolveRequest,
			reject: rejectRequest,
			timeoutHandle: null,
		});
		const pending = this.pendingRequests.get(id);
		pending.timeoutHandle = this.setTimeoutImpl(() => {
			if (!this.pendingRequests.has(id) || child !== this.child) return;
			this.#failTransport(
				new Error(`Pi RPC command timed out after ${this.requestTimeoutMs} ms: ${command.type}`),
				child,
				true,
			);
		}, this.requestTimeoutMs);

		this.#emitRpcRecord("web_to_pi", turnId, rpcCommand);
		try {
			child.stdin.write(serializeJsonLine(rpcCommand), (error) => {
				if (error && child === this.child) this.#failTransport(asError(error), child, true);
			});
		} catch (error) {
			this.#failTransport(asError(error), child, true);
		}
		return result;
	}

	#rejectAllPending(error) {
		for (const pending of this.pendingRequests.values()) {
			if (pending.timeoutHandle !== null) this.clearTimeoutImpl(pending.timeoutHandle);
			pending.reject(error);
		}
		this.pendingRequests.clear();
	}

	#failTransport(error, child, killChild) {
		if (child !== this.child) return;
		this.child = null;
		this.childCleanup?.();
		this.childCleanup = null;
		this.#clearActiveTurn();
		this.#rejectAllPending(error);
		if (killChild) this.#terminateChild(child);
		this.#markDead(error.message);
	}

	#terminateChild(child) {
		let closed = false;
		let forceHandle = null;
		const onClose = () => {
			closed = true;
			if (forceHandle !== null) this.clearTimeoutImpl(forceHandle);
		};
		child.once?.("close", onClose);

		try {
			child.kill("SIGTERM");
		} catch {
			child.off?.("close", onClose);
			return;
		}

		forceHandle = this.setTimeoutImpl(() => {
			if (closed) return;
			try {
				child.kill("SIGKILL");
			} catch {
				// The child exited between the grace check and the kill call.
			}
		}, this.forceKillMs);
		if (closed) this.clearTimeoutImpl(forceHandle);
		forceHandle?.unref?.();
	}

	#markDead(error) {
		this.status = "dead";
		this.turnState = null;
		this.activeTurn = null;
		this.emit("diagnostic", { stream: "transport", message: error, time: this.#isoNow() });
		this.#emitStatus("dead", error);
	}

	#emitStatus(status, error) {
		if (!BRIDGE_STATUSES.has(status)) throw new Error(`Invalid bridge status: ${status}`);
		this.status = status;
		const envelope = this.getStatusMessage(error);
		this.emit("status", envelope);
		this.emit("message", envelope);
	}

	#emitRpcRecord(direction, turnId, message) {
		const envelope = {
			type: "rpc_record",
			direction,
			turnId,
			time: this.#isoNow(),
			message: sanitizeRpcMessage(message),
		};
		this.emit("rpc_record", envelope);
		this.emit("message", envelope);
	}

	#isoNow() {
		const value = this.now();
		return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
	}
}
