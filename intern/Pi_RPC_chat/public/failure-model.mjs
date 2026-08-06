const FAILURE_SCOPES = new Set(["tool_call", "turn", "process"]);
const RETRY_PHASES = new Set(["attempting", "backoff", "retrying", "succeeded", "exhausted"]);

function normalizedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function toolResultText(result) {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result.text === "string") return result.text;
  if (typeof result.content === "string") return result.content;
  if (!Array.isArray(result.content)) return "";
  return result.content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function resultDetails(result) {
  return result?.details && typeof result.details === "object" && !Array.isArray(result.details)
    ? result.details
    : {};
}

export function classifyToolFailure(message) {
  const result = message?.result;
  const details = resultDetails(result);
  const errorText = toolResultText(result);
  const declaredType = normalizedText(details.errorType).toUpperCase();
  const timeoutLike =
    declaredType === "TIMEOUT" || /DEMO_TOOL_TIMEOUT|TIME[ -]?OUT|TIMED OUT|超时|截止时间/i.test(errorText);
  const errorType = timeoutLike ? "TIMEOUT" : declaredType || "TOOL_ERROR";
  const declaredCode = normalizedText(details.errorCode);
  const errorCode = declaredCode || (timeoutLike ? "TOOL_TIMEOUT" : "TOOL_EXECUTION_ERROR");
  const scope = FAILURE_SCOPES.has(details.scope) ? details.scope : "unknown";

  return {
    errorType,
    errorCode,
    scope,
    recoverable: typeof details.recoverable === "boolean" ? details.recoverable : null,
    retryable: typeof details.retryable === "boolean" ? details.retryable : null,
    timeoutMs: Number.isFinite(details.timeoutMs) ? details.timeoutMs : null,
    statusCode: Number.isFinite(details.statusCode) ? details.statusCode : null,
    simulated: details.simulated === true,
    recovered: false,
    settled: false,
    settlementSource: "none",
    interrupted: false,
    card: null,
  };
}

export function readRetryTelemetry(result) {
  const details = resultDetails(result);
  const retry =
    details.retry && typeof details.retry === "object" && !Array.isArray(details.retry)
      ? details.retry
      : null;
  if (details.scenarioCode !== "DEMO_DEPENDENCY_AUTO_RETRY" || !retry) return null;

  const phase = RETRY_PHASES.has(retry.phase) ? retry.phase : "attempting";
  const maxAttempts = Number.isInteger(retry.maxAttempts) && retry.maxAttempts > 0
    ? retry.maxAttempts
    : Number.isInteger(details.maxAttempts) && details.maxAttempts > 0
      ? details.maxAttempts
      : 1;
  const attempt = Number.isInteger(retry.attempt) && retry.attempt > 0 ? retry.attempt : 1;
  const backoffMs = Number.isInteger(retry.backoffMs) && retry.backoffMs > 0 ? retry.backoffMs : null;
  const attempts = Array.isArray(retry.attempts)
    ? retry.attempts
        .filter((entry) => entry && typeof entry === "object" && Number.isInteger(entry.attempt))
        .map((entry) => ({
          attempt: entry.attempt,
          outcome: entry.outcome === "success" ? "success" : "error",
          statusCode: Number.isInteger(entry.statusCode) ? entry.statusCode : null,
          errorCode: normalizedText(entry.errorCode),
        }))
    : [];

  return {
    scenarioCode: details.scenarioCode,
    scope: FAILURE_SCOPES.has(details.scope) ? details.scope : "unknown",
    simulated: details.simulated === true,
    phase,
    attempt,
    maxAttempts,
    maxRetries: Number.isInteger(retry.maxRetries) && retry.maxRetries >= 0 ? retry.maxRetries : null,
    backoffMs,
    attempts,
    autoRetrySucceeded:
      details.autoRetrySucceeded === true || retry.autoRetrySucceeded === true || phase === "succeeded",
    settled: false,
    settlementSource: "none",
    interrupted: false,
    card: null,
  };
}

export function formatRetryTimeline(retry) {
  const segments = [];
  for (const attempt of retry.attempts) {
    const status = attempt.statusCode ? `HTTP ${attempt.statusCode}` : attempt.outcome.toUpperCase();
    segments.push(`Attempt ${attempt.attempt}/${retry.maxAttempts} · ${status}`);
    if (attempt.outcome === "error" && retry.backoffMs && attempt.attempt < retry.maxAttempts) {
      segments.push(`Backoff ${retry.backoffMs}ms`);
    }
  }

  const hasCurrentAttempt = retry.attempts.some((entry) => entry.attempt === retry.attempt);
  if (!hasCurrentAttempt && (retry.phase === "attempting" || retry.phase === "retrying")) {
    segments.push(`Attempt ${retry.attempt}/${retry.maxAttempts} · 执行中`);
  }
  return segments.join(" → ") || `Attempt ${retry.attempt}/${retry.maxAttempts} · 准备中`;
}

export function getRetryPhaseLabel(retry) {
  if (retry.interrupted) return "重试链路已中断";
  if (retry.phase === "succeeded") return `自动重试成功 · 第 ${retry.attempt}/${retry.maxAttempts} 次`;
  if (retry.phase === "exhausted") return `有界重试已耗尽 · ${retry.maxAttempts} 次`;
  if (retry.phase === "backoff") return `HTTP 503 · ${retry.backoffMs || 0}ms 后重试`;
  if (retry.phase === "retrying") return `正在自动重试 · 第 ${retry.attempt}/${retry.maxAttempts} 次`;
  return `首次尝试 · 第 ${retry.attempt}/${retry.maxAttempts} 次`;
}

export function getRetrySettlementLabel(retry) {
  if (retry.interrupted) return "未收到 settled";
  if (retry.settled) {
    return retry.settlementSource === "bridge_status" ? "状态快照确认" : "agent_settled";
  }
  if (retry.autoRetrySucceeded) return "工具成功 · 等待 settled";
  if (retry.phase === "exhausted") return "重试耗尽 · 等待 settled";
  return "工具执行中 · 业务轮次未完成";
}

export function createProcessFailure() {
  return {
    errorType: "PROCESS_EXIT",
    errorCode: "PI_PROCESS_EXIT",
    scope: "process",
    recoverable: false,
    retryable: null,
    timeoutMs: null,
    statusCode: null,
    simulated: false,
    recovered: false,
    settled: false,
    settlementSource: "none",
    interrupted: true,
    card: null,
  };
}

export function formatFailureType(failure) {
  const parts = [failure.errorType, failure.errorCode];
  if (failure.timeoutMs) parts.push(`${failure.timeoutMs}ms`);
  if (failure.statusCode) parts.push(`HTTP ${failure.statusCode}`);
  if (failure.simulated) parts.push("SIMULATED");
  return [...new Set(parts.filter(Boolean))].join(" · ");
}

export function getFailureScopeLabel(scope) {
  if (scope === "process") return "Pi 进程";
  if (scope === "turn") return "整个业务轮次";
  if (scope === "tool_call") return "仅当前工具";
  return "范围待确认";
}

export function getFailureAgentLabel(failure) {
  if (failure.interrupted) return "未恢复";
  if (failure.recovered) return "后续输出已观察";
  if (failure.recoverable === true) return "声明可恢复";
  if (failure.recoverable === false) return "需要人工处理";
  return "继续观察";
}

export function getFailureSettlementLabel(failure) {
  if (failure.interrupted) return "未收到 settled";
  if (!failure.settled) return "等待 settled";
  return failure.settlementSource === "bridge_status" ? "状态快照确认" : "agent_settled";
}
