import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyToolFailure,
  createProcessFailure,
  formatFailureType,
  formatRetryTimeline,
  getFailureAgentLabel,
  getFailureScopeLabel,
  getFailureSettlementLabel,
  getRetryPhaseLabel,
  getRetrySettlementLabel,
  readRetryTelemetry,
} from "../public/failure-model.mjs";

test("structured timeout metadata stays local and exposes its exact code", () => {
  const failure = classifyToolFailure({
    result: {
      content: [{ type: "text", text: "[DEMO_TOOL_TIMEOUT] timed out" }],
      details: {
        errorType: "TIMEOUT",
        errorCode: "DEMO_TOOL_TIMEOUT",
        scope: "tool_call",
        recoverable: true,
        timeoutMs: 700,
      },
    },
  });

  assert.equal(failure.scope, "tool_call");
  assert.equal(failure.recoverable, true);
  assert.equal(formatFailureType(failure), "TIMEOUT · DEMO_TOOL_TIMEOUT · 700ms");
  assert.equal(getFailureScopeLabel(failure.scope), "仅当前工具");
  assert.equal(getFailureAgentLabel(failure), "声明可恢复");
  assert.equal(getFailureSettlementLabel(failure), "等待 settled");
});

test("simulated upstream metadata remains visibly distinct from a real network claim", () => {
  const failure = classifyToolFailure({
    result: {
      content: [{ type: "text", text: "[DEMO_DEPENDENCY_UNAVAILABLE] upstream unavailable" }],
      details: {
        errorType: "UPSTREAM_UNAVAILABLE",
        errorCode: "DEMO_DEPENDENCY_UNAVAILABLE",
        scope: "tool_call",
        recoverable: true,
        retryable: false,
        simulated: true,
        statusCode: 503,
      },
    },
  });

  assert.equal(failure.statusCode, 503);
  assert.equal(failure.simulated, true);
  assert.equal(
    formatFailureType(failure),
    "UPSTREAM_UNAVAILABLE · DEMO_DEPENDENCY_UNAVAILABLE · HTTP 503 · SIMULATED",
  );
});

test("simulated retry telemetry distinguishes a transient 503 from final tool success", () => {
  const retry = readRetryTelemetry({
    details: {
      scenarioCode: "DEMO_DEPENDENCY_AUTO_RETRY",
      scope: "tool_call",
      simulated: true,
      autoRetrySucceeded: true,
      retry: {
        phase: "succeeded",
        attempt: 2,
        maxAttempts: 2,
        maxRetries: 1,
        backoffMs: 450,
        autoRetrySucceeded: true,
        attempts: [
          { attempt: 1, outcome: "error", statusCode: 503, errorCode: "DEMO_DEPENDENCY_UNAVAILABLE" },
          { attempt: 2, outcome: "success", statusCode: 200 },
        ],
      },
    },
  });

  assert.ok(retry);
  assert.equal(retry.scope, "tool_call");
  assert.equal(getRetryPhaseLabel(retry), "自动重试成功 · 第 2/2 次");
  assert.equal(
    formatRetryTimeline(retry),
    "Attempt 1/2 · HTTP 503 → Backoff 450ms → Attempt 2/2 · HTTP 200",
  );
  assert.equal(getRetrySettlementLabel(retry), "工具成功 · 等待 settled");
  retry.settled = true;
  retry.settlementSource = "rpc_event";
  assert.equal(getRetrySettlementLabel(retry), "agent_settled");
});

test("ordinary tool success is not misclassified as automatic retry", () => {
  assert.equal(readRetryTelemetry({ details: { status: "completed" } }), null);
});

test("retry exhaustion remains a final tool failure instead of a successful recovery", () => {
  const failure = classifyToolFailure({
    result: {
      content: [{ type: "text", text: "[DEMO_DEPENDENCY_RETRY_EXHAUSTED] attempts exhausted" }],
      details: {
        errorType: "UPSTREAM_UNAVAILABLE",
        errorCode: "DEMO_DEPENDENCY_RETRY_EXHAUSTED",
        scope: "tool_call",
        recoverable: true,
        retryable: false,
        simulated: true,
        statusCode: 503,
      },
    },
  });

  assert.equal(failure.retryable, false);
  assert.equal(
    formatFailureType(failure),
    "UPSTREAM_UNAVAILABLE · DEMO_DEPENDENCY_RETRY_EXHAUSTED · HTTP 503 · SIMULATED",
  );
});

test("missing failure metadata is conservative instead of assuming a recoverable tool scope", () => {
  const failure = classifyToolFailure({
    result: { content: [{ type: "text", text: "unexpected tool error" }], details: {} },
  });

  assert.equal(failure.errorType, "TOOL_ERROR");
  assert.equal(failure.scope, "unknown");
  assert.equal(failure.recoverable, null);
  assert.equal(getFailureScopeLabel(failure.scope), "范围待确认");
  assert.equal(getFailureAgentLabel(failure), "继续观察");
});

test("process exit is interrupted and can never be rendered as settled completion", () => {
  const failure = createProcessFailure();
  failure.settled = true;
  failure.settlementSource = "rpc_event";

  assert.equal(getFailureScopeLabel(failure.scope), "Pi 进程");
  assert.equal(getFailureAgentLabel(failure), "未恢复");
  assert.equal(getFailureSettlementLabel(failure), "未收到 settled");
});

test("settlement source distinguishes a direct RPC event from reconnect state recovery", () => {
  const direct = classifyToolFailure({ result: { details: { scope: "tool_call" } } });
  direct.settled = true;
  direct.settlementSource = "rpc_event";
  assert.equal(getFailureSettlementLabel(direct), "agent_settled");

  const recovered = classifyToolFailure({ result: { details: { scope: "tool_call" } } });
  recovered.settled = true;
  recovered.settlementSource = "bridge_status";
  assert.equal(getFailureSettlementLabel(recovered), "状态快照确认");
});
