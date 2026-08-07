import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { Type } from "typebox";

import { DEMO_TOOL_CATALOG } from "./tool-catalog.mjs";

const ALLOWED_ROOT_DIRECTORIES = Object.freeze(["server", "public", "test"]);
const ALLOWED_TOP_LEVEL_FILES = new Set(["README.md", "package.json"]);
const ALLOWED_EXTENSIONS = new Set([".css", ".html", ".js", ".json", ".md", ".mjs", ".txt"]);
const SENSITIVE_NAME_FRAGMENT = /(?:^|[._-])(auth|credential|env|key|password|secret|token)(?:[._-]|$)/i;
const MAX_LISTED_FILES = 200;
const MAX_READ_BYTES = 32 * 1024;
const MAX_SEARCH_FILES = 80;
const MAX_SEARCH_MATCHES = 40;
const MAX_SEARCH_QUERY_LENGTH = 120;
const MAX_TEXT_STATS_LENGTH = 20_000;

export const DEMO_TIMEOUT_PROFILE = Object.freeze({
	errorCode: "DEMO_TOOL_TIMEOUT",
	errorType: "TIMEOUT",
	scope: "tool_call",
	recoverable: true,
	timeoutMs: 700,
	simulatedWorkMs: 2_000,
});

export const DEMO_DEPENDENCY_FAILURE_PROFILE = Object.freeze({
	errorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
	errorType: "UPSTREAM_UNAVAILABLE",
	scope: "tool_call",
	recoverable: true,
	retryable: false,
	simulated: true,
	dependency: "mock_profile_service",
	statusCode: 503,
	failureDelayMs: 260,
});

export const DEMO_DEPENDENCY_RETRY_PROFILE = Object.freeze({
	scenarioCode: "DEMO_DEPENDENCY_AUTO_RETRY",
	scope: "tool_call",
	simulated: true,
	dependency: "mock_profile_service",
	maxAttempts: 2,
	maxRetries: 1,
	attemptDelayMs: 260,
	retryDelayMs: 450,
	initialErrorType: "UPSTREAM_UNAVAILABLE",
	initialErrorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
	initialStatusCode: 503,
	retryPolicy: "bounded_fixed_backoff",
});

export const DEMO_DEPENDENCY_RETRY_EXHAUSTED_PROFILE = Object.freeze({
	scenarioCode: DEMO_DEPENDENCY_RETRY_PROFILE.scenarioCode,
	errorCode: "DEMO_DEPENDENCY_RETRY_EXHAUSTED",
	errorType: "UPSTREAM_UNAVAILABLE",
	scope: "tool_call",
	recoverable: true,
	retryable: false,
	simulated: true,
	dependency: DEMO_DEPENDENCY_RETRY_PROFILE.dependency,
	statusCode: DEMO_DEPENDENCY_RETRY_PROFILE.initialStatusCode,
	maxAttempts: DEMO_DEPENDENCY_RETRY_PROFILE.maxAttempts,
	maxRetries: DEMO_DEPENDENCY_RETRY_PROFILE.maxRetries,
	attemptsExhausted: true,
	retry: Object.freeze({
		phase: "exhausted",
		attempt: DEMO_DEPENDENCY_RETRY_PROFILE.maxAttempts,
		maxAttempts: DEMO_DEPENDENCY_RETRY_PROFILE.maxAttempts,
		maxRetries: DEMO_DEPENDENCY_RETRY_PROFILE.maxRetries,
		backoffMs: DEMO_DEPENDENCY_RETRY_PROFILE.retryDelayMs,
		attempts: Object.freeze([]),
	}),
});

const catalogByName = new Map(DEMO_TOOL_CATALOG.map((tool) => [tool.name, tool]));

function textResult(text, details = {}) {
	return {
		content: [{ type: "text", text }],
		details,
	};
}

function normalizeRelativePath(value) {
	if (typeof value !== "string") throw new Error("path 必须是字符串");
	const trimmed = value.trim().replaceAll("\\", "/");
	if (!trimmed) throw new Error("path 不能为空");
	if (trimmed.startsWith("/") || /^[a-zA-Z]:\//.test(trimmed)) {
		throw new Error("只允许项目内相对路径");
	}

	const normalized = path.posix.normalize(trimmed.replace(/^\.\//, ""));
	if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
		throw new Error("path 不能越过项目根目录");
	}
	return normalized;
}

function isAllowedProjectFile(relativePath) {
	if (ALLOWED_TOP_LEVEL_FILES.has(relativePath)) return true;
	const segments = relativePath.split("/");
	if (segments.length < 2 || !ALLOWED_ROOT_DIRECTORIES.includes(segments[0])) return false;
	if (segments.some((segment) => !segment || segment.startsWith("."))) return false;
	if (segments.some((segment) => SENSITIVE_NAME_FRAGMENT.test(segment))) return false;
	const fileName = segments.at(-1);
	return ALLOWED_EXTENSIONS.has(path.posix.extname(fileName).toLowerCase());
}

function isInsideRoot(rootPath, targetPath) {
	const relative = path.relative(rootPath, targetPath);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveSafeProjectFile(cwd, requestedPath) {
	const relativePath = normalizeRelativePath(requestedPath);
	if (!isAllowedProjectFile(relativePath)) {
		throw new Error(`不允许读取 ${relativePath}；请先调用 workspace_list 查看白名单`);
	}

	const rootPath = await realpath(cwd);
	const candidatePath = path.resolve(rootPath, ...relativePath.split("/"));
	const targetPath = await realpath(candidatePath);
	if (!isInsideRoot(rootPath, targetPath)) throw new Error("文件真实路径越过了项目根目录");

	const fileStats = await stat(targetPath);
	if (!fileStats.isFile()) throw new Error(`${relativePath} 不是普通文件`);
	if (fileStats.size > MAX_READ_BYTES) {
		throw new Error(`${relativePath} 超过 ${MAX_READ_BYTES} 字节读取上限`);
	}

	return { relativePath, targetPath, size: fileStats.size };
}

async function collectDirectoryFiles(rootPath, rootName, output) {
	const directoryPath = path.join(rootPath, rootName);
	let entries;
	try {
		entries = await readdir(directoryPath, { withFileTypes: true });
	} catch (error) {
		if (error?.code === "ENOENT") return;
		throw error;
	}

	entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
	for (const entry of entries) {
		if (output.length >= MAX_LISTED_FILES) return;
		if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
		const relativePath = `${rootName}/${entry.name}`;
		if (entry.isDirectory()) {
			await collectDirectoryFiles(rootPath, relativePath, output);
			continue;
		}
		if (entry.isFile() && isAllowedProjectFile(relativePath)) output.push(relativePath);
	}
}

export async function listWorkspaceFiles(cwd) {
	const rootPath = await realpath(cwd);
	const files = [];

	for (const relativePath of [...ALLOWED_TOP_LEVEL_FILES].sort()) {
		try {
			const fileStats = await lstat(path.join(rootPath, relativePath));
			if (fileStats.isFile() && !fileStats.isSymbolicLink() && fileStats.size <= MAX_READ_BYTES) {
				files.push(relativePath);
			}
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
	}

	for (const rootName of ALLOWED_ROOT_DIRECTORIES) {
		await collectDirectoryFiles(rootPath, rootName, files);
	}

	return files.sort((left, right) => left.localeCompare(right, "en"));
}

export async function readWorkspaceFile(cwd, requestedPath) {
	const resolved = await resolveSafeProjectFile(cwd, requestedPath);
	const content = await readFile(resolved.targetPath, "utf8");
	if (content.includes("\0")) throw new Error(`${resolved.relativePath} 不是可读取的文本文件`);
	return {
		path: resolved.relativePath,
		bytes: Buffer.byteLength(content, "utf8"),
		content,
	};
}

export async function searchWorkspace(cwd, query, { caseSensitive = false } = {}) {
	if (typeof query !== "string" || !query.trim()) throw new Error("query 不能为空");
	if (query.length > MAX_SEARCH_QUERY_LENGTH) {
		throw new Error(`query 最多 ${MAX_SEARCH_QUERY_LENGTH} 个字符`);
	}

	const needle = caseSensitive ? query : query.toLocaleLowerCase();
	const files = (await listWorkspaceFiles(cwd)).slice(0, MAX_SEARCH_FILES);
	const matches = [];

	for (const relativePath of files) {
		const file = await readWorkspaceFile(cwd, relativePath);
		const lines = file.content.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const haystack = caseSensitive ? lines[index] : lines[index].toLocaleLowerCase();
			if (!haystack.includes(needle)) continue;
			matches.push({
				path: relativePath,
				line: index + 1,
				text: lines[index].trim().slice(0, 220),
			});
			if (matches.length >= MAX_SEARCH_MATCHES) {
				return { query, caseSensitive, matches, truncated: true };
			}
		}
	}

	return { query, caseSensitive, matches, truncated: false };
}

export function getTextStats(text) {
	if (typeof text !== "string") throw new Error("text 必须是字符串");
	if (text.length > MAX_TEXT_STATS_LENGTH) {
		throw new Error(`text 最多 ${MAX_TEXT_STATS_LENGTH} 个 UTF-16 code units`);
	}

	const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
	const words = [...segmenter.segment(text)].filter((segment) => segment.isWordLike).length;
	return {
		characters: [...text].length,
		nonWhitespaceCharacters: [...text].filter((character) => !/\s/u.test(character)).length,
		words,
		lines: text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length,
	};
}

function requirePositiveInteger(value, name) {
	if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 必须是正整数`);
	return value;
}

function waitForAbortableDelay(delayMs, signal) {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		let finished = false;
		let timer;
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (callback, value) => {
			if (finished) return;
			finished = true;
			cleanup();
			callback(value);
		};
		const onAbort = () => {
			let abortError = signal?.reason;
			if (!(abortError instanceof Error)) abortError = new Error("Operation aborted");
			finish(reject, abortError);
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}
		timer = setTimeout(() => finish(resolve), delayMs);
	});
}

/**
 * Run a deterministic, side-effect-free timeout scenario. The configurable
 * timings keep unit tests fast while the registered tool always uses the
 * public demo profile above.
 */
export function runTimeoutDemo({
	workMs = DEMO_TIMEOUT_PROFILE.simulatedWorkMs,
	timeoutMs = DEMO_TIMEOUT_PROFILE.timeoutMs,
	signal,
	onUpdate,
} = {}) {
	const validatedWorkMs = requirePositiveInteger(workMs, "workMs");
	const validatedTimeoutMs = requirePositiveInteger(timeoutMs, "timeoutMs");
	signal?.throwIfAborted();

	const details = {
		errorType: DEMO_TIMEOUT_PROFILE.errorType,
		errorCode: DEMO_TIMEOUT_PROFILE.errorCode,
		scope: DEMO_TIMEOUT_PROFILE.scope,
		recoverable: DEMO_TIMEOUT_PROFILE.recoverable,
		timeoutMs: validatedTimeoutMs,
		simulatedWorkMs: validatedWorkMs,
	};
	onUpdate?.(
		textResult(
			`正在模拟耗时 ${validatedWorkMs} ms 的工作；工具截止时间为 ${validatedTimeoutMs} ms…`,
			{ ...details, status: "waiting" },
		),
	);

	return new Promise((resolve, reject) => {
		let finished = false;
		let workTimer;
		let timeoutTimer;

		const cleanup = () => {
			clearTimeout(workTimer);
			clearTimeout(timeoutTimer);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (callback, value) => {
			if (finished) return;
			finished = true;
			cleanup();
			callback(value);
		};
		const onAbort = () => {
			let abortError = signal?.reason;
			if (!(abortError instanceof Error)) abortError = new Error("Operation aborted");
			finish(reject, abortError);
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}
		workTimer = setTimeout(() => {
			finish(
				resolve,
				textResult("模拟工作在截止时间内完成。", { ...details, status: "completed" }),
			);
		}, validatedWorkMs);
		timeoutTimer = setTimeout(() => {
			const error = new Error(
				`[${DEMO_TIMEOUT_PROFILE.errorCode}] demo_timeout 超过 ${validatedTimeoutMs} ms 截止时间；` +
					`模拟工作预计需要 ${validatedWorkMs} ms。影响仅限当前工具调用，Pi 进程仍可继续；请勿自动重试。` +
					"当前工具失败不等于整个 RPC 业务轮次完成，桥接仍须等待 agent_settled。",
			);
			error.name = "DemoToolTimeoutError";
			finish(reject, error);
		}, validatedTimeoutMs);
	});
}

/**
 * Inject a deterministic, side-effect-free upstream failure. The dependency
 * and HTTP 503 are explicitly simulated, while the tool throw, toolResult and
 * recovery turn travel through the real Pi Agent Loop.
 */
export function runDependencyFailureDemo({
	delayMs = DEMO_DEPENDENCY_FAILURE_PROFILE.failureDelayMs,
	signal,
	onUpdate,
} = {}) {
	const validatedDelayMs = requirePositiveInteger(delayMs, "delayMs");
	signal?.throwIfAborted();

	const details = {
		...DEMO_DEPENDENCY_FAILURE_PROFILE,
		failureDelayMs: validatedDelayMs,
	};
	onUpdate?.(
		textResult(
			`正在连接模拟上游 ${details.dependency}；预期返回 HTTP ${details.statusCode}…`,
			{ ...details, status: "connecting" },
		),
	);

	return new Promise((_resolve, reject) => {
		let finished = false;
		let failureTimer;

		const cleanup = () => {
			clearTimeout(failureTimer);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (error) => {
			if (finished) return;
			finished = true;
			cleanup();
			reject(error);
		};
		const onAbort = () => {
			let abortError = signal?.reason;
			if (!(abortError instanceof Error)) abortError = new Error("Operation aborted");
			finish(abortError);
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}

		failureTimer = setTimeout(() => {
			const error = new Error(
				`[${DEMO_DEPENDENCY_FAILURE_PROFILE.errorCode}] 模拟上游 ${details.dependency} 返回 HTTP ${details.statusCode}。` +
					"这是无网络、无副作用的故障注入；影响仅限当前工具调用。请勿自动重试，" +
					"应使用已有上下文给出降级回答，并继续等待 agent_settled 收口整个 RPC 业务轮次。",
			);
			error.name = "DemoDependencyUnavailableError";
			finish(error);
		}, validatedDelayMs);
	});
}

/**
 * Demonstrate a bounded retry inside one idempotent tool call. Attempt one
 * deterministically observes a simulated HTTP 503; after a fixed backoff,
 * attempt two succeeds by default. The dependency is simulated, while the
 * timers, AbortSignal handling, tool updates and final Pi toolResult are real.
 */
export async function runDependencyRetryDemo({
	attemptDelayMs = DEMO_DEPENDENCY_RETRY_PROFILE.attemptDelayMs,
	retryDelayMs = DEMO_DEPENDENCY_RETRY_PROFILE.retryDelayMs,
	succeedOnAttempt = 2,
	signal,
	onUpdate,
} = {}) {
	const validatedAttemptDelayMs = requirePositiveInteger(attemptDelayMs, "attemptDelayMs");
	const validatedRetryDelayMs = requirePositiveInteger(retryDelayMs, "retryDelayMs");
	if (succeedOnAttempt !== null && succeedOnAttempt !== DEMO_DEPENDENCY_RETRY_PROFILE.maxAttempts) {
		throw new Error(`succeedOnAttempt 只能是 ${DEMO_DEPENDENCY_RETRY_PROFILE.maxAttempts} 或 null`);
	}
	signal?.throwIfAborted();

	const profile = {
		...DEMO_DEPENDENCY_RETRY_PROFILE,
		attemptDelayMs: validatedAttemptDelayMs,
		retryDelayMs: validatedRetryDelayMs,
	};
	const attemptHistory = [];
	const retryDetails = (phase, attempt, extra = {}) => ({
		...profile,
		status: phase,
		retry: {
			phase,
			attempt,
			maxAttempts: profile.maxAttempts,
			maxRetries: profile.maxRetries,
			backoffMs: profile.retryDelayMs,
			attempts: attemptHistory.map((entry) => ({ ...entry })),
			...extra,
		},
	});

	for (let attempt = 1; attempt <= profile.maxAttempts; attempt += 1) {
		const phase = attempt === 1 ? "attempting" : "retrying";
		onUpdate?.(
			textResult(
				attempt === 1
					? `尝试 ${attempt}/${profile.maxAttempts}：正在连接模拟上游 ${profile.dependency}…`
					: `尝试 ${attempt}/${profile.maxAttempts}：固定退避结束，正在自动重试模拟上游 ${profile.dependency}…`,
				retryDetails(phase, attempt),
			),
		);
		await waitForAbortableDelay(profile.attemptDelayMs, signal);

		if (attempt === succeedOnAttempt) {
			attemptHistory.push({ attempt, outcome: "success", statusCode: 200 });
			const details = {
				...retryDetails("succeeded", attempt, { autoRetrySucceeded: true }),
				attempts: attempt,
				retryCount: attempt - 1,
				autoRetrySucceeded: true,
				recoveryMode: "tool_internal_retry",
				finalStatusCode: 200,
			};
			return textResult(
				[
					"模拟依赖自动重试成功。",
					`Attempt 1/${profile.maxAttempts}：HTTP ${profile.initialStatusCode} · SIMULATED`,
					`Backoff：${profile.retryDelayMs}ms · ${profile.retryPolicy}`,
					`Attempt ${attempt}/${profile.maxAttempts}：HTTP 200 · SIMULATED`,
					"当前工具调用已经成功，但整个 RPC 业务轮次仍须等待 agent_settled。",
				].join("\n"),
				details,
			);
		}

		const canRetry = attempt < profile.maxAttempts;
		attemptHistory.push({
			attempt,
			outcome: "error",
			errorType: profile.initialErrorType,
			errorCode: profile.initialErrorCode,
			statusCode: profile.initialStatusCode,
			retryable: canRetry,
		});

		if (canRetry) {
			onUpdate?.(
				textResult(
					`尝试 ${attempt}/${profile.maxAttempts}：模拟 HTTP ${profile.initialStatusCode}；` +
						`${profile.retryDelayMs}ms 后自动重试 1 次。`,
					retryDetails("backoff", attempt, {
						nextAttempt: attempt + 1,
						nextRetryInMs: profile.retryDelayMs,
					}),
				),
			);
			await waitForAbortableDelay(profile.retryDelayMs, signal);
			continue;
		}

		onUpdate?.(
			textResult(
				`尝试 ${attempt}/${profile.maxAttempts}：模拟 HTTP ${profile.initialStatusCode}；有界重试已耗尽。`,
				retryDetails("exhausted", attempt, { attemptsExhausted: true }),
			),
		);
		const error = new Error(
			`[${DEMO_DEPENDENCY_RETRY_EXHAUSTED_PROFILE.errorCode}] 模拟上游 ${profile.dependency} ` +
				`连续 ${profile.maxAttempts} 次返回 HTTP ${profile.initialStatusCode}；有界自动重试已耗尽。` +
				"影响仅限当前工具调用，可由 Agent 使用已有上下文降级回答；整个业务轮次仍须等待 agent_settled。",
		);
		error.name = "DemoDependencyRetryExhaustedError";
		throw error;
	}
}

export default function registerDemoTools(pi) {
	pi.registerTool({
		name: "workspace_list",
		label: catalogByName.get("workspace_list").label,
		description: catalogByName.get("workspace_list").description,
		promptSnippet: "List the source files exposed by this RPC demo's read-only workspace sandbox",
		promptGuidelines: [
			"Use workspace_list before workspace_read when the user has not named an exact project file.",
		],
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const files = await listWorkspaceFiles(ctx.cwd);
			return textResult(files.length ? files.join("\n") : "没有可读取的项目文件。", { files });
		},
	});

	pi.registerTool({
		name: "workspace_read",
		label: catalogByName.get("workspace_read").label,
		description: catalogByName.get("workspace_read").description,
		promptSnippet: "Read one text file inside the RPC demo's restricted workspace",
		promptGuidelines: [
			"Use workspace_read only for paths returned by workspace_list; it cannot read outside this demo project.",
		],
		parameters: Type.Object(
			{
				path: Type.String({ description: "Project-relative path returned by workspace_list" }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			signal?.throwIfAborted();
			onUpdate?.(textResult(`正在读取 ${params.path}…`, { path: params.path, status: "reading" }));
			const file = await readWorkspaceFile(ctx.cwd, params.path);
			signal?.throwIfAborted();
			return textResult(`文件：${file.path}\n\n${file.content}`, {
				path: file.path,
				bytes: file.bytes,
			});
		},
	});

	pi.registerTool({
		name: "workspace_search",
		label: catalogByName.get("workspace_search").label,
		description: catalogByName.get("workspace_search").description,
		promptSnippet: "Search for literal text inside the RPC demo's restricted workspace",
		promptGuidelines: [
			"Use workspace_search for literal project-source lookup; regex and project-external paths are intentionally unavailable.",
		],
		parameters: Type.Object(
			{
				query: Type.String({ description: "Literal text to find", minLength: 1, maxLength: MAX_SEARCH_QUERY_LENGTH }),
				caseSensitive: Type.Optional(Type.Boolean({ description: "Whether letter case must match" })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			signal?.throwIfAborted();
			onUpdate?.(textResult(`正在项目源码中搜索“${params.query}”…`, { status: "searching" }));
			const result = await searchWorkspace(ctx.cwd, params.query, {
				caseSensitive: params.caseSensitive === true,
			});
			signal?.throwIfAborted();
			const lines = result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
			const suffix = result.truncated ? `\n\n结果已截断为 ${MAX_SEARCH_MATCHES} 条。` : "";
			return textResult(lines.length ? `${lines.join("\n")}${suffix}` : "没有找到匹配内容。", result);
		},
	});

	pi.registerTool({
		name: "text_stats",
		label: catalogByName.get("text_stats").label,
		description: catalogByName.get("text_stats").description,
		promptSnippet: "Count characters, words, and lines in supplied text without side effects",
		promptGuidelines: [
			"Use text_stats when the user asks for exact character, word, or line counts instead of estimating.",
		],
		parameters: Type.Object(
			{
				text: Type.String({ description: "Text to measure", maxLength: MAX_TEXT_STATS_LENGTH }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal) {
			signal?.throwIfAborted();
			const stats = getTextStats(params.text);
			return textResult(
				[
					`字符（Unicode code points）：${stats.characters}`,
					`非空白字符：${stats.nonWhitespaceCharacters}`,
					`词语：${stats.words}`,
					`行数：${stats.lines}`,
				].join("\n"),
				stats,
			);
		},
	});

	pi.registerTool({
		name: "demo_timeout",
		label: catalogByName.get("demo_timeout").label,
		description: catalogByName.get("demo_timeout").description,
		promptSnippet: "Trigger a deterministic, recoverable tool timeout for RPC failure-path demonstrations",
		promptGuidelines: [
			"Use demo_timeout only when the user explicitly asks to demonstrate a timeout or failure path.",
			"This tool is expected to fail with DEMO_TOOL_TIMEOUT. Do not retry it automatically; explain that the failure is limited to this tool call and continue the answer.",
			"Explicitly distinguish tool failure, assistant response completion, and RPC completion: the overall business turn completes only when agent_settled arrives.",
		],
		parameters: Type.Object({}, { additionalProperties: false }),
		executionMode: "sequential",
		execute(_toolCallId, _params, signal, onUpdate) {
			return runTimeoutDemo({ signal, onUpdate });
		},
	});

	pi.registerTool({
		name: "demo_dependency_failure",
		label: catalogByName.get("demo_dependency_failure").label,
		description: catalogByName.get("demo_dependency_failure").description,
		promptSnippet: "Trigger a deterministic simulated upstream HTTP 503 for RPC fallback demonstrations",
		promptGuidelines: [
			"Use demo_dependency_failure only when the user explicitly asks to demonstrate an unavailable dependency, HTTP 503, fallback, or degraded response.",
			"This tool intentionally simulates DEMO_DEPENDENCY_UNAVAILABLE without making a network request. Do not retry it automatically; use available context to provide a degraded answer.",
			"Explicitly distinguish the simulated dependency failure, the assistant's fallback output, and RPC completion at agent_settled.",
		],
		parameters: Type.Object({}, { additionalProperties: false }),
		executionMode: "sequential",
		execute(_toolCallId, _params, signal, onUpdate) {
			return runDependencyFailureDemo({ signal, onUpdate });
		},
	});

	pi.registerTool({
		name: "demo_dependency_retry",
		label: catalogByName.get("demo_dependency_retry").label,
		description: catalogByName.get("demo_dependency_retry").description,
		promptSnippet: "Demonstrate one bounded internal retry after a simulated upstream HTTP 503",
		promptGuidelines: [
			"Use demo_dependency_retry only when the user explicitly asks to demonstrate automatic retry after HTTP 503.",
			"Call this tool exactly once. It performs one bounded retry internally under the same toolCallId; do not call the tool a second time from the Assistant.",
			"The dependency, HTTP 503 and HTTP 200 are simulated without network access. The retry timer, cumulative updates and final toolResult are real.",
			"Explicitly distinguish attempt-level failure, final tool-call success, and RPC completion at agent_settled.",
		],
		parameters: Type.Object({}, { additionalProperties: false }),
		executionMode: "sequential",
		execute(_toolCallId, _params, signal, onUpdate) {
			return runDependencyRetryDemo({ signal, onUpdate });
		},
	});

	pi.on("tool_result", (event) => {
		if (event.isError !== true) return;
		const errorText = Array.isArray(event.content)
			? event.content
					.filter((part) => part?.type === "text" && typeof part.text === "string")
					.map((part) => part.text)
					.join("\n")
			: "";
		const annotation = [
			{ toolName: "demo_timeout", profile: DEMO_TIMEOUT_PROFILE },
			{ toolName: "demo_dependency_failure", profile: DEMO_DEPENDENCY_FAILURE_PROFILE },
			{
				toolName: "demo_dependency_retry",
				profile: DEMO_DEPENDENCY_RETRY_EXHAUSTED_PROFILE,
			},
		].find(
			(candidate) =>
				candidate.toolName === event.toolName &&
				errorText.includes(`[${candidate.profile.errorCode}]`),
		);
		if (!annotation) return;
		const existingDetails =
			event.details && typeof event.details === "object" && !Array.isArray(event.details)
				? event.details
				: {};
		return {
			details: {
				...existingDetails,
				...annotation.profile,
			},
		};
	});
}
