import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import registerDemoTools, {
	DEMO_DEPENDENCY_FAILURE_PROFILE,
	DEMO_DEPENDENCY_RETRY_EXHAUSTED_PROFILE,
	DEMO_DEPENDENCY_RETRY_PROFILE,
	DEMO_TIMEOUT_PROFILE,
	getTextStats,
	listWorkspaceFiles,
	readWorkspaceFile,
	runDependencyFailureDemo,
	runDependencyRetryDemo,
	runTimeoutDemo,
	searchWorkspace,
} from "../server/pi-demo-tools.mjs";
import { DEMO_TOOL_CATALOG, DEMO_TOOL_NAMES } from "../server/tool-catalog.mjs";

const MAX_READ_BYTES = 32 * 1024;

async function createWorkspace(t) {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "pi-rpc-tools-"));
	const cwd = path.join(temporaryDirectory, "workspace");
	await Promise.all(
		["server", "public", "test"].map((directory) =>
			mkdir(path.join(cwd, directory), { recursive: true }),
		),
	);
	t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
	return { cwd, temporaryDirectory };
}

test("workspace listing exposes only approved project files and skips symbolic links", async (t) => {
	const { cwd, temporaryDirectory } = await createWorkspace(t);
	const outsideDirectory = path.join(temporaryDirectory, "outside");
	await mkdir(outsideDirectory);
	await Promise.all([
		writeFile(path.join(cwd, "README.md"), "readme"),
		writeFile(path.join(cwd, "package.json"), "{}"),
		writeFile(path.join(cwd, "notes.md"), "not an approved top-level file"),
		writeFile(path.join(cwd, "server", "allowed.mjs"), "export const allowed = true;"),
		writeFile(path.join(cwd, "server", "auth-token.txt"), "sensitive name"),
		writeFile(path.join(cwd, "server", "binary.exe"), "not an approved extension"),
		writeFile(path.join(cwd, "public", "index.html"), "<main>demo</main>"),
		writeFile(path.join(cwd, "test", "allowed.test.mjs"), "// test"),
		writeFile(path.join(outsideDirectory, "outside.txt"), "outside"),
	]);
	await symlink(outsideDirectory, path.join(cwd, "server", "outside-link"), "junction");

	assert.deepEqual(await listWorkspaceFiles(cwd), [
		"package.json",
		"public/index.html",
		"README.md",
		"server/allowed.mjs",
		"test/allowed.test.mjs",
	]);
});

test("workspace reads reject path traversal, absolute paths, and symlink escapes", async (t) => {
	const { cwd, temporaryDirectory } = await createWorkspace(t);
	const outsideDirectory = path.join(temporaryDirectory, "outside");
	const outsideFile = path.join(outsideDirectory, "outside.txt");
	await mkdir(outsideDirectory);
	await writeFile(outsideFile, "outside secret");
	await symlink(outsideDirectory, path.join(cwd, "server", "outside-link"), "junction");

	await assert.rejects(
		readWorkspaceFile(cwd, "../outside/outside.txt"),
		/path 不能越过项目根目录/,
	);
	await assert.rejects(readWorkspaceFile(cwd, outsideFile), /只允许项目内相对路径/);
	await assert.rejects(
		readWorkspaceFile(cwd, "server/outside-link/outside.txt"),
		/文件真实路径越过了项目根目录/,
	);
});

test("workspace reads enforce the allowlist, text requirement, and 32 KiB byte limit", async (t) => {
	const { cwd } = await createWorkspace(t);
	const allowedContent = "你好，RPC\n";
	await Promise.all([
		writeFile(path.join(cwd, "server", "allowed.mjs"), allowedContent),
		writeFile(path.join(cwd, "notes.md"), "top-level markdown is not allow-listed"),
		writeFile(path.join(cwd, "server", "exact-limit.txt"), "x".repeat(MAX_READ_BYTES)),
		writeFile(path.join(cwd, "server", "too-large.txt"), "x".repeat(MAX_READ_BYTES + 1)),
		writeFile(path.join(cwd, "server", "contains-nul.txt"), "text\0binary"),
	]);

	const file = await readWorkspaceFile(cwd, "server\\allowed.mjs");
	assert.deepEqual(file, {
		path: "server/allowed.mjs",
		bytes: Buffer.byteLength(allowedContent, "utf8"),
		content: allowedContent,
	});
	assert.equal((await readWorkspaceFile(cwd, "server/exact-limit.txt")).bytes, MAX_READ_BYTES);
	await assert.rejects(readWorkspaceFile(cwd, "notes.md"), /不允许读取 notes\.md/);
	await assert.rejects(
		readWorkspaceFile(cwd, "server/too-large.txt"),
		new RegExp(`超过 ${MAX_READ_BYTES} 字节读取上限`),
	);
	await assert.rejects(readWorkspaceFile(cwd, "server/contains-nul.txt"), /不是可读取的文本文件/);
});

test("workspace search is literal, supports case sensitivity, and caps matches and query length", async (t) => {
	const { cwd } = await createWorkspace(t);
	await Promise.all([
		writeFile(path.join(cwd, "server", "literal.txt"), "a.b\naxb\nA.B\n"),
		writeFile(
			path.join(cwd, "server", "many.txt"),
			Array.from({ length: 45 }, (_, index) => `needle ${index + 1}`).join("\n"),
		),
	]);

	const insensitive = await searchWorkspace(cwd, "a.b");
	assert.deepEqual(
		insensitive.matches.map(({ line, text }) => ({ line, text })),
		[
			{ line: 1, text: "a.b" },
			{ line: 3, text: "A.B" },
		],
	);
	const sensitive = await searchWorkspace(cwd, "a.b", { caseSensitive: true });
	assert.deepEqual(
		sensitive.matches.map(({ line, text }) => ({ line, text })),
		[{ line: 1, text: "a.b" }],
	);

	const capped = await searchWorkspace(cwd, "needle");
	assert.equal(capped.matches.length, 40);
	assert.equal(capped.truncated, true);
	await assert.rejects(searchWorkspace(cwd, "x".repeat(121)), /query 最多 120 个字符/);
	await assert.rejects(searchWorkspace(cwd, "   "), /query 不能为空/);
});

test("workspace search reads at most the first 80 allow-listed files", async (t) => {
	const { cwd } = await createWorkspace(t);
	await Promise.all(
		Array.from({ length: 81 }, (_, index) =>
			writeFile(
				path.join(cwd, "server", `file-${String(index).padStart(3, "0")}.txt`),
				index === 80 ? "only-in-file-eighty-one" : `file ${index}`,
			),
		),
	);

	const result = await searchWorkspace(cwd, "only-in-file-eighty-one");
	assert.deepEqual(result.matches, []);
});

test("text_stats counts Unicode code points, words, whitespace, and lines within its input cap", () => {
	assert.deepEqual(getTextStats("你好🙂\nPi RPC"), {
		characters: 10,
		nonWhitespaceCharacters: 8,
		words: 3,
		lines: 2,
	});
	assert.deepEqual(getTextStats(""), {
		characters: 0,
		nonWhitespaceCharacters: 0,
		words: 0,
		lines: 0,
	});
	assert.throws(() => getTextStats("x".repeat(20_001)), /text 最多 20000 个 UTF-16 code units/);
	assert.throws(() => getTextStats(null), /text 必须是字符串/);
});

test("demo_timeout emits a progress snapshot and rejects with a scoped timeout", async () => {
	const updates = [];
	await assert.rejects(
		runTimeoutDemo({
			workMs: 30,
			timeoutMs: 5,
			onUpdate: (update) => updates.push(update),
		}),
		(error) => {
			assert.equal(error.name, "DemoToolTimeoutError");
			assert.match(error.message, /DEMO_TOOL_TIMEOUT/);
			assert.match(error.message, /影响仅限当前工具调用/);
			assert.match(error.message, /仍须等待 agent_settled/);
			return true;
		},
	);

	assert.equal(updates.length, 1);
	assert.match(updates[0].content[0].text, /工具截止时间为 5 ms/);
	assert.deepEqual(updates[0].details, {
		errorType: "TIMEOUT",
		errorCode: "DEMO_TOOL_TIMEOUT",
		scope: "tool_call",
		recoverable: true,
		timeoutMs: 5,
		simulatedWorkMs: 30,
		status: "waiting",
	});
	assert.throws(() => runTimeoutDemo({ workMs: 0, timeoutMs: 5 }), /workMs 必须是正整数/);
});

test("demo_timeout preserves abort semantics instead of relabelling abort as TIMEOUT", async () => {
	const controller = new AbortController();
	const operation = runTimeoutDemo({
		workMs: 100,
		timeoutMs: 50,
		signal: controller.signal,
	});
	controller.abort(new Error("user aborted demo"));
	await assert.rejects(operation, /user aborted demo/);
});

test("demo_dependency_failure emits a connection snapshot and rejects with a simulated scoped 503", async () => {
	const updates = [];
	await assert.rejects(
		runDependencyFailureDemo({
			delayMs: 5,
			onUpdate: (update) => updates.push(update),
		}),
		(error) => {
			assert.equal(error.name, "DemoDependencyUnavailableError");
			assert.match(error.message, /DEMO_DEPENDENCY_UNAVAILABLE/);
			assert.match(error.message, /HTTP 503/);
			assert.match(error.message, /影响仅限当前工具调用/);
			assert.match(error.message, /agent_settled/);
			return true;
		},
	);

	assert.equal(updates.length, 1);
	assert.match(updates[0].content[0].text, /模拟上游 mock_profile_service/);
	assert.deepEqual(updates[0].details, {
		...DEMO_DEPENDENCY_FAILURE_PROFILE,
		failureDelayMs: 5,
		status: "connecting",
	});
	assert.throws(() => runDependencyFailureDemo({ delayMs: 0 }), /delayMs 必须是正整数/);
});

test("demo_dependency_failure preserves abort semantics instead of relabelling abort as HTTP 503", async () => {
	const controller = new AbortController();
	const operation = runDependencyFailureDemo({
		delayMs: 50,
		signal: controller.signal,
	});
	controller.abort(new Error("user aborted dependency demo"));
	await assert.rejects(operation, /user aborted dependency demo/);
});

test("demo_dependency_retry retries one simulated 503 and succeeds on the second bounded attempt", async () => {
	const updates = [];
	const result = await runDependencyRetryDemo({
		attemptDelayMs: 2,
		retryDelayMs: 2,
		onUpdate: (update) => updates.push(update),
	});

	assert.equal(updates.length, 3);
	assert.deepEqual(
		updates.map((update) => update.details.retry.phase),
		["attempting", "backoff", "retrying"],
	);
	assert.deepEqual(updates[1].details.retry.attempts, [
		{
			attempt: 1,
			outcome: "error",
			errorType: "UPSTREAM_UNAVAILABLE",
			errorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
			statusCode: 503,
			retryable: true,
		},
	]);
	assert.equal(result.details.scenarioCode, DEMO_DEPENDENCY_RETRY_PROFILE.scenarioCode);
	assert.equal(result.details.autoRetrySucceeded, true);
	assert.equal(result.details.attempts, 2);
	assert.equal(result.details.retryCount, 1);
	assert.equal(result.details.finalStatusCode, 200);
	assert.equal(result.details.retry.phase, "succeeded");
	assert.deepEqual(result.details.retry.attempts, [
		{
			attempt: 1,
			outcome: "error",
			errorType: "UPSTREAM_UNAVAILABLE",
			errorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
			statusCode: 503,
			retryable: true,
		},
		{ attempt: 2, outcome: "success", statusCode: 200 },
	]);
	assert.match(result.content[0].text, /HTTP 503/);
	assert.match(result.content[0].text, /HTTP 200/);
	assert.match(result.content[0].text, /agent_settled/);
});

test("demo_dependency_retry aborts during backoff without starting the second attempt", async () => {
	const controller = new AbortController();
	const updates = [];
	let resolveBackoff;
	const backoffSeen = new Promise((resolve) => {
		resolveBackoff = resolve;
	});
	const operation = runDependencyRetryDemo({
		attemptDelayMs: 2,
		retryDelayMs: 100,
		signal: controller.signal,
		onUpdate(update) {
			updates.push(update);
			if (update.details.retry.phase === "backoff") resolveBackoff();
		},
	});

	await backoffSeen;
	controller.abort(new Error("user aborted retry backoff"));
	await assert.rejects(operation, /user aborted retry backoff/);
	assert.deepEqual(
		updates.map((update) => update.details.retry.phase),
		["attempting", "backoff"],
	);
	assert.equal(updates.some((update) => update.details.retry.attempt === 2), false);
});

test("demo_dependency_retry stops after two attempts and exposes an exhaustion marker", async () => {
	const updates = [];
	await assert.rejects(
		runDependencyRetryDemo({
			attemptDelayMs: 2,
			retryDelayMs: 2,
			succeedOnAttempt: null,
			onUpdate: (update) => updates.push(update),
		}),
		(error) => {
			assert.equal(error.name, "DemoDependencyRetryExhaustedError");
			assert.match(error.message, /DEMO_DEPENDENCY_RETRY_EXHAUSTED/);
			assert.match(error.message, /连续 2 次返回 HTTP 503/);
			return true;
		},
	);
	assert.deepEqual(
		updates.map((update) => update.details.retry.phase),
		["attempting", "backoff", "retrying", "exhausted"],
	);
	assert.equal(updates.at(-1).details.retry.attempts.length, 2);
});

test("demo_dependency_retry keeps retry state isolated across invocations", async () => {
	const first = await runDependencyRetryDemo({ attemptDelayMs: 1, retryDelayMs: 1 });
	const second = await runDependencyRetryDemo({ attemptDelayMs: 1, retryDelayMs: 1 });
	assert.deepEqual(first.details.retry.attempts, second.details.retry.attempts);
	assert.equal(first.details.retry.attempts[0].attempt, 1);
	assert.equal(second.details.retry.attempts[0].attempt, 1);
});

test("the extension registers exactly the catalogued safe tool names and annotates known demo failures", () => {
	const registeredTools = [];
	const handlers = new Map();
	registerDemoTools({
		registerTool(toolDefinition) {
			registeredTools.push(toolDefinition);
		},
		on(eventName, handler) {
			handlers.set(eventName, handler);
		},
	});

	assert.deepEqual(
		registeredTools.map((tool) => tool.name),
		DEMO_TOOL_NAMES,
	);
	assert.deepEqual(
		registeredTools.map(({ name, label, description }) => ({ name, label, description })),
		DEMO_TOOL_CATALOG,
	);
	assert.equal(new Set(registeredTools.map((tool) => tool.name)).size, registeredTools.length);
	assert.equal(registeredTools.every((tool) => typeof tool.execute === "function"), true);
	assert.deepEqual(
		registeredTools.map((tool) => tool.name).filter((name) => ["bash", "edit", "write"].includes(name)),
		[],
	);

	const timeoutTool = registeredTools.find((tool) => tool.name === "demo_timeout");
	assert.equal(timeoutTool.executionMode, "sequential");
	assert.match(timeoutTool.promptGuidelines.join(" "), /Do not retry it automatically/);
	const dependencyTool = registeredTools.find((tool) => tool.name === "demo_dependency_failure");
	assert.equal(dependencyTool.executionMode, "sequential");
	assert.match(dependencyTool.promptGuidelines.join(" "), /without making a network request/);
	assert.match(dependencyTool.promptGuidelines.join(" "), /Do not retry it automatically/);
	const dependencyRetryTool = registeredTools.find((tool) => tool.name === "demo_dependency_retry");
	assert.equal(dependencyRetryTool.executionMode, "sequential");
	assert.match(dependencyRetryTool.promptGuidelines.join(" "), /same toolCallId/);
	assert.match(dependencyRetryTool.promptGuidelines.join(" "), /without network access/);
	assert.match(dependencyRetryTool.promptGuidelines.join(" "), /Call this tool exactly once/);

	const toolResultHandler = handlers.get("tool_result");
	assert.equal(typeof toolResultHandler, "function");
	assert.equal(
		toolResultHandler({ toolName: "workspace_read", isError: true, details: {}, content: [] }),
		undefined,
	);
	assert.equal(
		toolResultHandler({
			toolName: "demo_timeout",
			isError: true,
			details: {},
			content: [{ type: "text", text: "Operation aborted" }],
		}),
		undefined,
	);
	assert.deepEqual(
		toolResultHandler({
			toolName: "demo_timeout",
			isError: true,
			details: { preserved: true },
			content: [{ type: "text", text: "[DEMO_TOOL_TIMEOUT] expected failure" }],
		}),
		{
			details: {
				preserved: true,
				...DEMO_TIMEOUT_PROFILE,
			},
		},
	);
	assert.equal(
		toolResultHandler({
			toolName: "demo_dependency_failure",
			isError: true,
			details: {},
			content: [{ type: "text", text: "Operation aborted" }],
		}),
		undefined,
	);
	assert.deepEqual(
		toolResultHandler({
			toolName: "demo_dependency_failure",
			isError: true,
			details: { preserved: true },
			content: [{ type: "text", text: "[DEMO_DEPENDENCY_UNAVAILABLE] expected failure" }],
		}),
		{
			details: {
				preserved: true,
				...DEMO_DEPENDENCY_FAILURE_PROFILE,
			},
		},
	);
	assert.deepEqual(
		toolResultHandler({
			toolName: "demo_dependency_retry",
			isError: true,
			details: { preserved: true },
			content: [{ type: "text", text: "[DEMO_DEPENDENCY_RETRY_EXHAUSTED] expected failure" }],
		}),
		{
			details: {
				preserved: true,
				...DEMO_DEPENDENCY_RETRY_EXHAUSTED_PROFILE,
			},
		},
	);
});
