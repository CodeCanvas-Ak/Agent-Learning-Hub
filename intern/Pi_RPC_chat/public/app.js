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
} from "./failure-model.mjs";

const MAX_MESSAGE_LENGTH = 8000;
const TRACE_LIMIT = 200;
const RECONNECT_DELAY_MS = 1600;
const PHASES = ["idle", "sending", "accepted", "streaming", "settled"];

const elements = {
  abortButton: document.querySelector("#abortButton"),
  bridgeStatusCode: document.querySelector("#bridgeStatusCode"),
  bridgeStatusText: document.querySelector("#bridgeStatusText"),
  characterCount: document.querySelector("#characterCount"),
  composer: document.querySelector("#composer"),
  connectionDot: document.querySelector("#connectionDot"),
  demoPromptButtons: [...document.querySelectorAll("[data-demo-prompt]")],
  lifecycleSteps: [...document.querySelectorAll(".lifecycle-step")],
  messageList: document.querySelector("#messageList"),
  modelValue: document.querySelector("#modelValue"),
  newSessionButton: document.querySelector("#newSessionButton"),
  notice: document.querySelector("#notice"),
  noticeDismiss: document.querySelector("#noticeDismiss"),
  noticeText: document.querySelector("#noticeText"),
  phaseDescription: document.querySelector("#phaseDescription"),
  promptInput: document.querySelector("#promptInput"),
  protocolList: document.querySelector("#protocolList"),
  protocolPanel: document.querySelector("#protocolPanel"),
  protocolToggle: document.querySelector("#protocolToggle"),
  providerValue: document.querySelector("#providerValue"),
  restartButton: document.querySelector("#restartButton"),
  sendButton: document.querySelector("#sendButton"),
  thinkingValue: document.querySelector("#thinkingValue"),
  toolChips: document.querySelector("#toolChips"),
  toolCount: document.querySelector("#toolCount"),
  traceCount: document.querySelector("#traceCount"),
  workspace: document.querySelector("#workspace"),
};

const state = {
  socket: null,
  socketOpen: false,
  reconnectTimer: null,
  bridgeStatus: "starting",
  phase: "idle",
  activeTurn: null,
  abortRequested: false,
  sessionResetPending: false,
  traceEntries: [],
  toolCatalog: new Map(),
  toolCatalogSignature: "",
  protocolCollapsed: false,
  protocolManuallyToggled: false,
};

const statusCopy = {
  starting: ["正在启动 Pi", "BRIDGE / STARTING"],
  idle: ["Pi 已就绪", "BRIDGE / IDLE"],
  running: ["Pi 正在处理", "BRIDGE / RUNNING"],
  dead: ["Pi 进程已停止", "BRIDGE / DEAD"],
};

const phaseCopy = {
  idle: "等待下一条 prompt",
  sending: "命令已写入 Pi stdin，等待 response",
  accepted: "prompt 已被接受，但本轮还没有完成",
  streaming: "正在接收 assistant 文本或执行工具；message_end 只校准当前消息段",
  settled: "agent_settled 已到达，本轮才真正结束",
};

function connectWebSocket() {
  window.clearTimeout(state.reconnectTimer);

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${window.location.host}/ws`;

  state.bridgeStatus = "starting";
  state.socketOpen = false;
  updateBridgeStatusView();
  updateControls();

  const socket = new WebSocket(url);
  state.socket = socket;

  socket.addEventListener("open", () => {
    if (state.socket !== socket) return;
    state.socketOpen = true;
    elements.bridgeStatusText.textContent = "桥接已连接，等待 Pi 状态";
    elements.bridgeStatusCode.textContent = "WEBSOCKET / OPEN";
    updateControls();
  });

  socket.addEventListener("message", (event) => {
    if (state.socket !== socket) return;

    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      showNotice("收到无法解析的 WebSocket 消息；已忽略该条记录。", true);
      return;
    }

    if (!payload || typeof payload !== "object") return;

    if (payload.type === "bridge_status") {
      handleBridgeStatus(payload);
      return;
    }

    if (payload.type === "rpc_record") {
      handleRpcRecord(payload);
    }
  });

  socket.addEventListener("close", () => {
    if (state.socket !== socket) return;
    state.socketOpen = false;
    if (state.sessionResetPending) {
      state.sessionResetPending = false;
      showNotice("连接在确认新对话结果前中断；当前聊天已保留，可重连后再次操作。", true);
    }
    elements.bridgeStatusText.textContent = "WebSocket 已断开，正在重连";
    elements.bridgeStatusCode.textContent = "WEBSOCKET / RETRYING";
    elements.connectionDot.className = "status-dot is-dead";
    updateControls();

    state.reconnectTimer = window.setTimeout(connectWebSocket, RECONNECT_DELAY_MS);
  });

  socket.addEventListener("error", () => {
    if (state.socket !== socket) return;
    elements.bridgeStatusText.textContent = "桥接连接失败";
    elements.bridgeStatusCode.textContent = "WEBSOCKET / ERROR";
  });
}

function handleBridgeStatus(payload) {
  const nextStatus = ["starting", "idle", "running", "dead"].includes(payload.status)
    ? payload.status
    : "starting";

  state.bridgeStatus = nextStatus;

  if (state.activeTurn && typeof payload.turnId === "string" && !state.activeTurn.turnId) {
    state.activeTurn.turnId = payload.turnId;
  }

  if (state.activeTurn && nextStatus === "idle" && payload.turnState === "settled") {
    settleActiveTurn(undefined, "bridge_status");
  }

  if (
    state.activeTurn &&
    typeof payload.turnState === "string" &&
    PHASES.includes(payload.turnState) &&
    payload.turnState !== "idle" &&
    payload.turnState !== "settled"
  ) {
    setPhase(payload.turnState);
  } else if (!state.activeTurn && nextStatus === "idle" && state.phase !== "settled") {
    setPhase("idle");
  }

  if (payload.model && typeof payload.model === "object") {
    setModelMetadata(payload.model);
  }

  if (Array.isArray(payload.tools)) {
    setToolCatalog(payload.tools);
  }

  if (nextStatus === "dead") {
    state.sessionResetPending = false;
    if (state.activeTurn) {
      markActiveTurnAsDead(payload.error);
    }
    showNotice(payload.error || "Pi 子进程已退出。点击“重启 Pi”建立一个全新会话。", true);
  } else if (payload.error) {
    showNotice(payload.error, true);
  } else if (nextStatus === "idle") {
    hideNotice();
  }

  updateBridgeStatusView();
  updateControls();
}

function setModelMetadata(model) {
  const provider = typeof model.provider === "string" && model.provider ? model.provider : "—";
  const modelId = typeof model.id === "string" && model.id ? model.id : "—";
  const thinking =
    typeof model.thinkingLevel === "string" && model.thinkingLevel ? model.thinkingLevel : "—";

  elements.providerValue.textContent = provider;
  elements.providerValue.title = provider;
  elements.modelValue.textContent = modelId;
  elements.modelValue.title = modelId;
  elements.thinkingValue.textContent = thinking;
  elements.thinkingValue.title = thinking;
}

function setToolCatalog(tools) {
  const normalized = tools
    .filter((tool) => tool && typeof tool === "object" && typeof tool.name === "string" && tool.name)
    .map((tool) => ({
      name: tool.name,
      label: typeof tool.label === "string" && tool.label ? tool.label : tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
    }));
  const signature = JSON.stringify(normalized);
  if (signature === state.toolCatalogSignature) return;

  state.toolCatalogSignature = signature;
  state.toolCatalog = new Map(normalized.map((tool) => [tool.name, tool]));
  elements.toolChips.textContent = "";

  if (normalized.length === 0) {
    const empty = document.createElement("span");
    empty.className = "tool-chip is-placeholder";
    empty.textContent = "当前 RPC agent 未暴露工具";
    elements.toolChips.append(empty);
    elements.toolCount.textContent = "0 个工具";
    return;
  }

  for (const tool of normalized) {
    const chip = document.createElement("span");
    chip.className = "tool-chip";
    if (tool.name.startsWith("demo_")) chip.classList.add("is-fault");
    chip.title = tool.description || tool.name;
    chip.setAttribute(
      "aria-label",
      `${tool.label}，${tool.name}${tool.description ? `：${tool.description}` : ""}`,
    );

    const label = document.createElement("strong");
    label.textContent = tool.label;
    const name = document.createElement("code");
    name.textContent = tool.name;
    chip.append(label, name);
    elements.toolChips.append(chip);
  }

  elements.toolCount.textContent = `${normalized.length} 个固定工具`;
}

function updateBridgeStatusView() {
  if (!state.socketOpen) {
    elements.connectionDot.className = "status-dot is-starting";
    return;
  }

  const [label, code] = statusCopy[state.bridgeStatus] || statusCopy.starting;
  elements.bridgeStatusText.textContent = label;
  elements.bridgeStatusCode.textContent = code;
  elements.connectionDot.className = `status-dot is-${state.bridgeStatus}`;
}

function handleRpcRecord(record) {
  const message = getRecordMessage(record);
  appendProtocolRecord(record, message);

  if (!message || typeof message !== "object") return;

  if (message.type === "response" && message.command === "new_session") {
    handleNewSessionResponse(message);
    return;
  }

  if (
    state.activeTurn &&
    typeof record.turnId === "string" &&
    !state.activeTurn.turnId &&
    (message.type === "prompt" || record.direction === "pi_to_web")
  ) {
    state.activeTurn.turnId = record.turnId;
  }

  if (!belongsToActiveTurn(record)) return;

  if (message.type === "response") {
    handleCommandResponse(message);
    return;
  }

  if (record.direction !== "pi_to_web") return;

  if (message.type === "message_start") {
    handleMessageStart(message);
    return;
  }

  if (message.type === "message_update") {
    handleMessageUpdate(message);
    return;
  }

  if (message.type === "message_end") {
    handleMessageEnd(message);
    return;
  }

  if (
    message.type === "tool_execution_start" ||
    message.type === "tool_execution_update" ||
    message.type === "tool_execution_end"
  ) {
    handleToolExecution(message, record.time);
    return;
  }

  if (message.type === "agent_end") {
    setActiveTurnStatus("agent_end 已到达，仍等待 agent_settled");
    return;
  }

  if (message.type === "agent_settled") {
    settleActiveTurn(record.time, "rpc_event");
  }
}

function getRecordMessage(record) {
  if (record.message && typeof record.message === "object") return record.message;
  if (record.payload && typeof record.payload === "object") return record.payload;
  if (record.data && typeof record.data === "object") return record.data;
  return null;
}

function belongsToActiveTurn(record) {
  if (!state.activeTurn) return false;
  if (!record.turnId || !state.activeTurn.turnId) return true;
  return record.turnId === state.activeTurn.turnId;
}

function handleCommandResponse(message) {
  const command = typeof message.command === "string" ? message.command : "";

  if (command === "prompt") {
    if (message.success === true) {
      state.activeTurn.accepted = true;
      setPhase("accepted");
      setActiveTurnStatus("prompt accepted · 等待 assistant 消息或工具调用");
      return;
    }

    const errorMessage = readError(message) || "Pi 未接受这条 prompt。";
    failActiveTurnBeforeAccepted(errorMessage);
    return;
  }

  if (command === "abort" && message.success === true && state.activeTurn) {
    setActiveTurnStatus("abort accepted · 仍等待 agent_settled");
  }
}

function handleMessageStart(message) {
  if (!state.activeTurn || getMessageRole(message.message) !== "assistant") return;
  const segment = startAssistantSegment(state.activeTurn);
  segment.view.status.textContent = "message_start · 当前 assistant 段已开始";
  if (state.phase !== "streaming") setPhase("streaming");
  scrollToBottom(elements.messageList);
}

function handleMessageUpdate(message) {
  if (!state.activeTurn) return;
  const event = message.assistantMessageEvent;
  if (!event || typeof event !== "object") return;

  if (event.type === "text_delta" && typeof event.delta === "string") {
    const segment = ensureAssistantSegment(state.activeTurn);
    segment.text += event.delta;
    segment.view.root.classList.remove("is-pending");
    segment.view.bubble.textContent = segment.text;
    segment.view.status.textContent = `streaming · 当前段 ${countCharacters(segment.text)} 字符`;
    if (segment.text) {
      state.activeTurn.hasAssistantText = true;
      markToolFailuresRecovered(state.activeTurn);
    }
    setPhase("streaming");
    scrollToBottom(elements.messageList);
  }
}

function handleMessageEnd(message) {
  if (!state.activeTurn) return;

  // Tool-result messages are protocol artifacts. They must never replace an
  // assistant segment that appeared before or after a tool call.
  if (getMessageRole(message.message) !== "assistant") return;

  const turn = state.activeTurn;
  const segment = turn.currentAssistantSegment || ensureAssistantSegment(turn);
  const finalText = extractAssistantText(message.message);

  if (finalText !== null) {
    segment.text = finalText;
    if (finalText) {
      turn.hasAssistantText = true;
      markToolFailuresRecovered(turn);
      segment.view.root.classList.remove("is-pending");
      segment.view.bubble.textContent = finalText;
    } else {
      removeEmptyAssistantSegment(turn, segment);
    }
  }

  segment.ended = true;
  if (turn.currentAssistantSegment === segment) turn.currentAssistantSegment = null;
  if (segment.view.root.isConnected) {
    segment.view.status.textContent = "message_end · 当前段已校准，整轮仍等待 agent_settled";
  }

  if (state.phase !== "streaming") setPhase("streaming");
  scrollToBottom(elements.messageList);
}

function getMessageRole(message) {
  return message && typeof message === "object" && typeof message.role === "string"
    ? message.role
    : "";
}

function startAssistantSegment(turn) {
  if (turn.currentAssistantSegment && !turn.currentAssistantSegment.ended) {
    return turn.currentAssistantSegment;
  }

  let view;
  if (!turn.placeholderClaimed && turn.placeholder?.root.isConnected) {
    view = turn.placeholder;
    turn.placeholderClaimed = true;
    view.root.classList.remove("is-error");
    view.root.classList.add("is-pending");
    view.bubble.textContent = "等待 assistant 内容…";
    view.status.classList.remove("is-settled");
  } else {
    view = addChatMessage("assistant", "等待 assistant 内容…", "message_start");
  }

  const segment = { view, text: "", ended: false };
  turn.assistantSegments.push(segment);
  turn.currentAssistantSegment = segment;
  return segment;
}

function ensureAssistantSegment(turn) {
  return turn.currentAssistantSegment || startAssistantSegment(turn);
}

function removeEmptyAssistantSegment(turn, segment) {
  segment.view.root.remove();
  turn.assistantSegments = turn.assistantSegments.filter((candidate) => candidate !== segment);
  if (turn.placeholder === segment.view) turn.placeholder = null;
  if (turn.currentAssistantSegment === segment) turn.currentAssistantSegment = null;
}

function getLatestAssistantView(turn) {
  if (turn.currentAssistantSegment?.view.root.isConnected) {
    return turn.currentAssistantSegment.view;
  }

  for (let index = turn.assistantSegments.length - 1; index >= 0; index -= 1) {
    const view = turn.assistantSegments[index].view;
    if (view.root.isConnected) return view;
  }

  return turn.placeholder?.root.isConnected ? turn.placeholder : null;
}

function setActiveTurnStatus(text) {
  if (!state.activeTurn) return;
  const view = getLatestAssistantView(state.activeTurn);
  if (view) view.status.textContent = text;
}

function handleToolExecution(message, time) {
  if (!state.activeTurn || typeof message.toolCallId !== "string" || !message.toolCallId) return;
  const turn = state.activeTurn;
  let card = turn.toolCards.get(message.toolCallId);
  if (!card) {
    card = createToolCard(message.toolCallId, message.toolName, message.args, time);
    turn.toolCards.set(message.toolCallId, card);
  }

  if (typeof message.toolName === "string" && message.toolName) {
    updateToolCardIdentity(card, message.toolName);
  }
  if (Object.prototype.hasOwnProperty.call(message, "args")) {
    setToolCardArguments(card, message.args);
  }

  if (message.type === "tool_execution_start") {
    setToolCardState(card, "running", "执行中");
    card.preview.textContent = "等待工具返回结果…";
  } else if (message.type === "tool_execution_update") {
    const retry = updateToolRetryState(turn, card, message.partialResult);
    setToolCardState(card, "running", retry ? getRetryPhaseLabel(retry) : "执行中 · 最新进度");
    // Pi's partialResult is cumulative, so the latest snapshot replaces the
    // previous preview instead of being appended like a text delta.
    card.preview.textContent = formatToolResultPreview(message.partialResult, "工具返回了空的进度快照。");
  } else if (message.type === "tool_execution_end") {
    card.finished = true;
    card.time.textContent = formatTime(time);
    const retry = updateToolRetryState(turn, card, message.result);
    if (message.isError === true) {
      setToolCardState(card, "error", "失败");
      card.preview.textContent = formatToolResultPreview(message.result, "工具执行失败，未返回详情。");
      if (retry) {
        retry.completed = true;
        retry.succeeded = false;
        renderToolRetryTrack(retry);
      }
      const failure = classifyToolFailure(message);
      failure.card = card;
      card.failure = failure;
      turn.toolFailures.set(message.toolCallId, failure);
      renderToolFailureDiagnostics(failure);
      setActiveTurnStatus(`${failure.errorType}/${failure.errorCode} · 当前工具失败，Agent 正在读取 toolResult`);
    } else {
      if (retry) {
        retry.completed = true;
        retry.succeeded = true;
        const retryCount = retry.attempts.filter((attempt) => attempt.outcome === "error").length;
        setToolCardState(card, "success", `成功 · 自动重试 ${retryCount} 次`);
        renderToolRetryTrack(retry);
        setActiveTurnStatus("模拟 HTTP 503 后工具内部自动重试成功；整个业务轮次仍等待 agent_settled");
      } else {
        setToolCardState(card, "success", "成功");
      }
      card.preview.textContent = formatToolResultPreview(message.result, "工具已完成，没有文本结果。");
    }
  }

  if (state.phase !== "streaming") setPhase("streaming");
  scrollToBottom(elements.messageList);
}

function createToolCard(toolCallId, toolName, args, time) {
  const article = document.createElement("article");
  article.className = "tool-call-card is-running";
  article.dataset.toolCallId = toolCallId;

  const header = document.createElement("div");
  header.className = "tool-call-card__header";

  const glyph = document.createElement("span");
  glyph.className = "tool-call-card__glyph";
  glyph.setAttribute("aria-hidden", "true");
  glyph.textContent = "⌁";

  const identity = document.createElement("div");
  identity.className = "tool-call-card__identity";
  const label = document.createElement("strong");
  const name = document.createElement("code");
  const callId = document.createElement("span");
  callId.className = "tool-call-card__id";
  callId.textContent = shortenToolCallId(toolCallId);
  callId.title = toolCallId;
  identity.append(label, name, callId);

  const status = document.createElement("span");
  status.className = "tool-call-card__status";
  status.textContent = "执行中";

  const timestamp = document.createElement("time");
  timestamp.className = "tool-call-card__time";
  timestamp.textContent = formatTime(time);

  const statusGroup = document.createElement("div");
  statusGroup.className = "tool-call-card__status-group";
  statusGroup.append(status, timestamp);
  header.append(glyph, identity, statusGroup);

  const argumentsRow = document.createElement("div");
  argumentsRow.className = "tool-call-card__arguments";
  const argumentsLabel = document.createElement("span");
  argumentsLabel.textContent = "ARGS";
  const argumentsValue = document.createElement("code");
  argumentsRow.append(argumentsLabel, argumentsValue);

  const preview = document.createElement("pre");
  preview.className = "tool-call-card__preview";
  preview.textContent = "等待工具返回结果…";

  const retryTrack = document.createElement("section");
  retryTrack.className = "tool-call-card__retry-track";
  retryTrack.hidden = true;
  const retryHeader = document.createElement("div");
  retryHeader.className = "retry-track__header";
  const retryCode = document.createElement("span");
  retryCode.textContent = "AUTO RETRY · SIMULATED";
  const retryState = document.createElement("strong");
  retryState.textContent = "等待重试证据";
  retryHeader.append(retryCode, retryState);
  const retryTimeline = document.createElement("p");
  retryTimeline.className = "retry-track__timeline";
  const retrySettlement = document.createElement("p");
  retrySettlement.className = "retry-track__settlement";
  retryTrack.append(retryHeader, retryTimeline, retrySettlement);

  const diagnostics = document.createElement("dl");
  diagnostics.className = "tool-call-card__diagnostics";
  diagnostics.hidden = true;

  const diagnosticType = createToolDiagnostic("类型", "TOOL_ERROR", "type");
  const diagnosticScope = createToolDiagnostic("影响", "当前工具", "scope");
  const diagnosticAgent = createToolDiagnostic("Agent", "继续处理中", "agent");
  const diagnosticSettlement = createToolDiagnostic("收口", "等待 settled", "settlement");
  diagnostics.append(
    diagnosticType.root,
    diagnosticScope.root,
    diagnosticAgent.root,
    diagnosticSettlement.root,
  );

  article.append(header, argumentsRow, preview, retryTrack, diagnostics);
  elements.messageList.append(article);

  const card = {
    root: article,
    label,
    name,
    argumentsValue,
    preview,
    retryTrack,
    retryState,
    retryTimeline,
    retrySettlement,
    status,
    time: timestamp,
    toolName: "",
    finished: false,
    diagnostics,
    diagnosticType: diagnosticType.value,
    diagnosticScope: diagnosticScope.value,
    diagnosticAgent: diagnosticAgent.value,
    diagnosticSettlement: diagnosticSettlement.value,
    failure: null,
    retry: null,
  };
  updateToolCardIdentity(card, typeof toolName === "string" ? toolName : "unknown_tool");
  setToolCardArguments(card, args);
  return card;
}

function createToolDiagnostic(labelText, valueText, kind) {
  const root = document.createElement("div");
  root.className = `tool-diagnostic tool-diagnostic--${kind}`;
  const label = document.createElement("dt");
  label.textContent = labelText;
  const value = document.createElement("dd");
  value.textContent = valueText;
  root.append(label, value);
  return { root, value };
}

function renderToolFailureDiagnostics(failure) {
  const card = failure.card;
  if (!card) return;

  card.diagnostics.hidden = false;
  card.diagnosticType.textContent = formatFailureType(failure);
  card.diagnosticType.title = failure.errorCode;
  card.diagnosticScope.textContent = getFailureScopeLabel(failure.scope);
  card.diagnosticAgent.textContent = getFailureAgentLabel(failure);
  card.diagnosticSettlement.textContent = getFailureSettlementLabel(failure);
  card.root.classList.toggle("has-agent-recovered", failure.recovered && !failure.interrupted);
  card.root.classList.toggle("has-failure-settled", failure.settled && !failure.interrupted);
  card.root.setAttribute(
    "aria-label",
    `工具调用 ${card.label.textContent}，${card.toolName}，${failure.errorType}，${card.diagnosticScope.textContent}，Agent ${card.diagnosticAgent.textContent}，${card.diagnosticSettlement.textContent}`,
  );
}

function updateToolRetryState(turn, card, result) {
  const incoming = readRetryTelemetry(result);
  if (!incoming) return card.retry;
  const existing = turn.toolRetries.get(card.root.dataset.toolCallId);
  const retry = {
    ...existing,
    ...incoming,
    attempts: incoming.attempts.length > 0 ? incoming.attempts : existing?.attempts || [],
    settled: existing?.settled || false,
    settlementSource: existing?.settlementSource || "none",
    interrupted: existing?.interrupted || false,
    completed: existing?.completed || false,
    succeeded: existing?.succeeded || false,
    card,
  };
  card.retry = retry;
  turn.toolRetries.set(card.root.dataset.toolCallId, retry);
  renderToolRetryTrack(retry);
  return retry;
}

function renderToolRetryTrack(retry) {
  const card = retry.card;
  if (!card) return;
  card.retryTrack.hidden = false;
  card.retryState.textContent = getRetryPhaseLabel(retry);
  card.retryTimeline.textContent = formatRetryTimeline(retry);
  card.retrySettlement.textContent = getRetrySettlementLabel(retry);
  card.retryTrack.classList.toggle("is-succeeded", retry.autoRetrySucceeded && !retry.interrupted);
  card.retryTrack.classList.toggle("is-exhausted", retry.phase === "exhausted");
  card.retryTrack.classList.toggle("is-interrupted", retry.interrupted);
  card.root.classList.add("has-tool-retry");
  card.root.classList.toggle("has-retry-settled", retry.settled && !retry.interrupted);
  card.root.setAttribute(
    "aria-label",
    `工具调用 ${card.label.textContent}，${card.toolName}，${getRetryPhaseLabel(retry)}，${getRetrySettlementLabel(retry)}`,
  );
}

function markToolFailuresRecovered(turn) {
  let changed = false;
  for (const failure of turn.toolFailures.values()) {
    if (failure.recovered || failure.interrupted) continue;
    failure.recovered = true;
    renderToolFailureDiagnostics(failure);
    changed = true;
  }
  if (changed) setActiveTurnStatus("工具异常后已观察到 Assistant 后续输出；整轮仍等待 agent_settled");
}

function updateToolCardIdentity(card, toolName) {
  const metadata = getToolMetadata(toolName);
  card.toolName = toolName;
  card.label.textContent = metadata.label;
  card.name.textContent = toolName;
  card.root.setAttribute("aria-label", `工具调用 ${metadata.label}，${toolName}`);
}

function setToolCardArguments(card, args) {
  const serialized = JSON.stringify(sanitizeValue(args ?? {}, 0));
  card.argumentsValue.textContent = truncate(serialized || "{}", 320);
  card.argumentsValue.title = serialized || "{}";
}

function setToolCardState(card, stateName, label) {
  card.root.classList.remove("is-running", "is-success", "is-error", "is-interrupted");
  card.root.classList.add(`is-${stateName}`);
  card.status.textContent = label;
}

function formatToolResultPreview(result, fallback) {
  if (result === undefined || result === null) return fallback;
  if (typeof result === "string") return truncate(result, 1200);

  if (typeof result === "object") {
    if (typeof result.text === "string") return truncate(result.text, 1200);
    if (typeof result.content === "string") return truncate(result.content, 1200);
    if (Array.isArray(result.content)) {
      const textParts = result.content
        .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text);
      if (textParts.length > 0) return truncate(textParts.join("\n"), 1200);
    }
  }

  const serialized = JSON.stringify(sanitizeValue(result, 0), null, 2);
  return serialized ? truncate(serialized, 1200) : fallback;
}

function getToolMetadata(toolName) {
  return state.toolCatalog.get(toolName) || {
    name: toolName,
    label: toolName || "未知工具",
    description: "",
  };
}

function shortenToolCallId(toolCallId) {
  return toolCallId.length > 14 ? `${toolCallId.slice(0, 7)}…${toolCallId.slice(-5)}` : toolCallId;
}

function extractAssistantText(message) {
  if (!message || typeof message !== "object") return null;
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;

  const textParts = [];
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") textParts.push(part.text);
  }
  return textParts.join("");
}

function settleActiveTurn(time, settlementSource = "rpc_event") {
  if (!state.activeTurn) return;
  const turn = state.activeTurn;
  const toolFailures = [...turn.toolFailures.values()];
  for (const failure of toolFailures) {
    failure.settled = true;
    failure.settlementSource = settlementSource;
    renderToolFailureDiagnostics(failure);
  }
  const toolRetries = [...turn.toolRetries.values()];
  for (const retry of toolRetries) {
    retry.settled = true;
    retry.settlementSource = settlementSource;
    renderToolRetryTrack(retry);
  }
  const hasToolFailures = toolFailures.length > 0;
  const hasRecoveredFailure = toolFailures.some((failure) => failure.recovered);
  const hasSuccessfulRetry = toolRetries.some((retry) => retry.autoRetrySucceeded);
  let finalView = getLatestAssistantView(turn);

  if (!finalView) {
    finalView = addChatMessage(
      "assistant",
      state.abortRequested
        ? "生成已停止，没有收到文本内容。"
        : hasToolFailures
          ? "工具异常已经收口，但 Pi 未返回恢复说明。"
          : hasSuccessfulRetry
            ? "工具自动重试成功，但 Pi 未返回说明。"
          : "Pi 未返回文本内容。",
    );
  } else if (!turn.hasAssistantText) {
    finalView.bubble.textContent = state.abortRequested
      ? "生成已停止，没有收到文本内容。"
      : hasToolFailures
        ? "工具异常已经收口，但 Pi 未返回恢复说明。"
        : hasSuccessfulRetry
          ? "工具自动重试成功，但 Pi 未返回说明。"
        : "Pi 未返回文本内容。";
  }

  finalView.root.classList.remove("is-pending");
  finalView.status.textContent = settlementSource === "bridge_status"
    ? "bridge_status · 已确认本轮 settled"
    : state.abortRequested
      ? "agent_settled · 已停止"
      : hasToolFailures && hasRecoveredFailure
        ? "agent_settled · 局部异常已收口 · 后续输出已观察"
        : hasToolFailures
          ? "agent_settled · 局部异常已收口 · 未产生恢复回答"
          : hasSuccessfulRetry
            ? "agent_settled · 自动重试成功 · 本轮完成"
            : "agent_settled · 本轮完成";
  finalView.status.classList.add("is-settled");
  finalView.time.textContent = formatTime(time);

  state.activeTurn = null;
  state.abortRequested = false;
  setPhase("settled");
  updateControls();
  scrollToBottom(elements.messageList);

  if (state.bridgeStatus === "idle") {
    window.requestAnimationFrame(() => elements.promptInput.focus());
  }
}

function failActiveTurnBeforeAccepted(errorMessage) {
  if (!state.activeTurn) return;
  const turn = state.activeTurn;
  const view = getLatestAssistantView(turn) || turn.placeholder;
  view.root.classList.remove("is-pending");
  view.root.classList.add("is-error");
  view.bubble.textContent = errorMessage;
  view.status.textContent = "RPC_REJECTED · accepted 前拒绝 · Agent 轮次未启动 · 无需等待 agent_settled";

  state.activeTurn = null;
  state.abortRequested = false;
  setPhase("idle");
  showNotice(errorMessage, true);
  updateControls();
}

function markActiveTurnAsDead(error) {
  const turn = state.activeTurn;
  if (!turn) return;
  interruptPendingToolCards(turn, error);
  for (const failure of turn.toolFailures.values()) {
    failure.scope = "process";
    failure.recoverable = false;
    failure.interrupted = true;
    failure.settled = false;
    failure.settlementSource = "none";
    renderToolFailureDiagnostics(failure);
  }
  for (const retry of turn.toolRetries.values()) {
    retry.interrupted = true;
    retry.settled = false;
    retry.settlementSource = "none";
    renderToolRetryTrack(retry);
  }
  let view = getLatestAssistantView(turn);

  if (!view) {
    view = addChatMessage("assistant", error || "Pi 进程已退出，本轮没有完成。", "");
  } else if (!turn.hasAssistantText) {
    view.bubble.textContent = error || "Pi 进程已退出，本轮没有完成。";
  }
  view.root.classList.remove("is-pending");
  view.root.classList.add("is-error");
  view.status.textContent = "进程退出 · 未收到 agent_settled";

  state.activeTurn = null;
  state.abortRequested = false;
}

function interruptPendingToolCards(turn, error) {
  for (const [toolCallId, card] of turn.toolCards.entries()) {
    if (card.finished) continue;
    card.finished = true;
    setToolCardState(card, "interrupted", "已中断");
    card.preview.textContent = error
      ? `Pi 进程退出：${truncate(String(error), 520)}`
      : "Pi 进程退出，工具没有收到 tool_execution_end。";

    let failure = turn.toolFailures.get(toolCallId);
    if (!failure) {
      failure = createProcessFailure();
      failure.card = card;
      card.failure = failure;
      turn.toolFailures.set(toolCallId, failure);
    }
    failure.scope = "process";
    failure.recoverable = false;
    failure.interrupted = true;
    failure.settled = false;
    failure.settlementSource = "none";
    renderToolFailureDiagnostics(failure);
  }
}

function sendPrompt() {
  if (!canSendPrompt()) return;
  const message = elements.promptInput.value.trim();
  if (!message) return;

  hideNotice();
  removeEmptyState();
  addChatMessage("user", message);
  const assistant = addChatMessage("assistant", "等待 Pi 接受命令…", "sending");

  state.activeTurn = {
    turnId: null,
    accepted: false,
    placeholder: assistant,
    placeholderClaimed: false,
    assistantSegments: [],
    currentAssistantSegment: null,
    hasAssistantText: false,
    toolCards: new Map(),
    toolFailures: new Map(),
    toolRetries: new Map(),
  };
  state.abortRequested = false;
  setPhase("sending");

  elements.promptInput.value = "";
  resizeTextarea();
  updateCharacterCount();
  updateControls();
  scrollToBottom(elements.messageList);

  if (!sendAction({ type: "prompt", message })) {
    failActiveTurnBeforeAccepted("WebSocket 未连接，prompt 没有发送。等待自动重连后再试。 ");
  }
}

function requestAbort() {
  if (!state.activeTurn || state.abortRequested || state.bridgeStatus !== "running") return;
  if (!sendAction({ type: "abort" })) return;

  state.abortRequested = true;
  setActiveTurnStatus("已发送 abort · response 可能前后到达，完成仍以 agent_settled 为准");
  updateControls();
}

function requestNewSession() {
  if (
    !state.socketOpen ||
    state.bridgeStatus !== "idle" ||
    state.activeTurn ||
    state.sessionResetPending
  ) {
    return;
  }
  if (!sendAction({ type: "new_session" })) return;

  state.sessionResetPending = true;
  elements.phaseDescription.textContent = "正在等待 new_session response，现有聊天暂时保留";
  updateControls();
}

function handleNewSessionResponse(message) {
  if (!state.sessionResetPending) return;
  state.sessionResetPending = false;

  if (message.success === true && message.data?.cancelled !== true) {
    setPhase("idle");
    clearConversation("新对话已建立；下一条 prompt 将从空上下文开始。");
    elements.promptInput.value = "";
    resizeTextarea();
    updateCharacterCount();
    hideNotice();
    window.requestAnimationFrame(() => elements.promptInput.focus());
  } else {
    const error =
      message.data?.cancelled === true
        ? "Pi 取消了新对话，当前聊天与上下文均已保留。"
        : readError(message) || "新对话创建失败，当前聊天已保留。";
    showNotice(error, true);
  }

  updateControls();
}

function requestRestart() {
  if (!state.socketOpen || state.bridgeStatus !== "dead") return;
  if (!sendAction({ type: "restart" })) return;

  state.bridgeStatus = "starting";
  setPhase("idle");
  hideNotice();
  updateBridgeStatusView();
  updateControls();
}

function sendAction(action) {
  if (!state.socketOpen || !state.socket || state.socket.readyState !== WebSocket.OPEN) {
    showNotice("WebSocket 尚未连接，操作没有发送。", true);
    return false;
  }

  state.socket.send(JSON.stringify(action));
  return true;
}

function canSendPrompt() {
  return (
    state.socketOpen &&
    state.bridgeStatus === "idle" &&
    !state.activeTurn &&
    !state.sessionResetPending &&
    elements.promptInput.value.trim().length > 0 &&
    elements.promptInput.value.length <= MAX_MESSAGE_LENGTH
  );
}

function updateControls() {
  const idleAndConnected =
    state.socketOpen &&
    state.bridgeStatus === "idle" &&
    !state.activeTurn &&
    !state.sessionResetPending;
  const deadAndConnected = state.socketOpen && state.bridgeStatus === "dead";

  elements.promptInput.disabled = !idleAndConnected;
  elements.promptInput.placeholder = idleAndConnected
    ? "输入一条 prompt，观察右侧 RPC 事件流…"
    : state.bridgeStatus === "dead"
      ? "Pi 已停止，请先重启"
      : state.activeTurn
        ? "本轮结束前输入已锁定"
        : "等待 Pi 就绪…";
  elements.sendButton.disabled = !canSendPrompt();
  elements.abortButton.disabled =
    !state.socketOpen || state.bridgeStatus !== "running" || !state.activeTurn || state.abortRequested;
  elements.newSessionButton.disabled = !idleAndConnected;
  elements.restartButton.hidden = state.bridgeStatus !== "dead";
  elements.restartButton.disabled = !deadAndConnected;
  for (const button of elements.demoPromptButtons) {
    const requiredTool = button.dataset.requiredTool;
    const toolAvailable = !requiredTool || state.toolCatalog.has(requiredTool);
    button.hidden = !toolAvailable;
    button.disabled = !idleAndConnected || !toolAvailable;
  }
}

function setPhase(nextPhase) {
  if (!PHASES.includes(nextPhase)) return;
  state.phase = nextPhase;
  const activeIndex = PHASES.indexOf(nextPhase);

  for (const step of elements.lifecycleSteps) {
    const stepIndex = PHASES.indexOf(step.dataset.phase);
    step.classList.toggle("is-active", stepIndex === activeIndex);
    step.classList.toggle("is-complete", stepIndex < activeIndex);
  }

  elements.phaseDescription.textContent = phaseCopy[nextPhase];
}

function addChatMessage(role, text, statusText = "") {
  const article = document.createElement("article");
  article.className = `message message--${role}`;
  if (role === "assistant" && statusText) article.classList.add("is-pending");

  const meta = document.createElement("div");
  meta.className = "message-meta";

  const roleLabel = document.createElement("span");
  roleLabel.className = "message-role";
  roleLabel.textContent = role === "user" ? "YOU" : "PI";

  const time = document.createElement("time");
  time.textContent = formatTime();

  meta.append(roleLabel, time);

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  bubble.textContent = text;

  const status = document.createElement("div");
  status.className = "message-status";
  status.textContent = statusText;

  article.append(meta, bubble, status);
  elements.messageList.append(article);

  return { root: article, bubble, status, time };
}

function renderEmptyState(noteText = "") {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.dataset.emptyState = "true";

  if (noteText) {
    const note = document.createElement("p");
    note.className = "session-note";
    note.textContent = noteText;
    empty.append(note);
  }

  const route = document.createElement("div");
  route.className = "empty-route";
  route.setAttribute("aria-hidden", "true");

  const web = document.createElement("span");
  web.textContent = "WEB";
  const firstLine = document.createElement("span");
  firstLine.className = "route-line";
  const jsonl = document.createElement("span");
  jsonl.textContent = "{ }";
  const secondLine = document.createElement("span");
  secondLine.className = "route-line";
  const pi = document.createElement("span");
  pi.textContent = "PI";
  route.append(web, firstLine, jsonl, secondLine, pi);

  const heading = document.createElement("h3");
  heading.textContent = "从一条 prompt 开始";
  const description = document.createElement("p");
  description.textContent = "左侧体验回答，右侧观察 command、response 与事件流。只有 agent_settled 到达后，输入框才会再次解锁。";

  empty.append(route, heading, description);
  elements.messageList.append(empty);
}

function removeEmptyState() {
  const empty = elements.messageList.querySelector("[data-empty-state='true']");
  if (empty) empty.remove();
}

function clearConversation(noteText = "") {
  elements.messageList.textContent = "";
  renderEmptyState(noteText);
}

function appendProtocolRecord(record, message) {
  removeProtocolEmptyState();

  const delta = getTextDelta(message);
  const normalizedDirection = record.direction === "web_to_pi" ? "web_to_pi" : "pi_to_web";
  const turnId = typeof record.turnId === "string" ? record.turnId : null;
  const timestamp = record.time;
  const last = state.traceEntries[state.traceEntries.length - 1];

  if (
    delta !== null &&
    last &&
    last.kind === "text_delta" &&
    last.direction === normalizedDirection &&
    last.turnId === turnId
  ) {
    last.count += 1;
    last.characters += countCharacters(delta);
    last.time = timestamp;
    updateAggregatedDeltaEntry(last);
    pulseTraceEntry(last.root);
    updateTraceCount();
    scrollProtocolIfFollowing();
    return;
  }

  const entry = createProtocolEntry({
    record,
    message,
    direction: normalizedDirection,
    turnId,
    timestamp,
    delta,
  });

  state.traceEntries.push(entry);
  elements.protocolList.append(entry.root);

  while (state.traceEntries.length > TRACE_LIMIT) {
    const removed = state.traceEntries.shift();
    removed.root.remove();
  }

  pulseTraceEntry(entry.root);
  updateTraceCount();
  scrollProtocolIfFollowing(true);
}

function createProtocolEntry({ record, message, direction, turnId, timestamp, delta }) {
  const item = document.createElement("li");
  item.className = "protocol-entry";
  if (direction === "pi_to_web") item.classList.add("is-inbound");
  const protocolToolCallId = message?.toolCallId || message?.message?.toolCallId;
  if (typeof protocolToolCallId === "string" && protocolToolCallId) {
    item.dataset.toolCallId = protocolToolCallId;
  }

  const eventName = getEventName(message);
  if (message && typeof message.type === "string" && message.type.startsWith("tool_execution_")) {
    item.classList.add("is-tool", `is-${message.type.replaceAll("_", "-")}`);
  }
  const retryTelemetry = readRetryTelemetry(
    message?.type === "tool_execution_update"
      ? message.partialResult
      : message?.type === "tool_execution_end"
        ? message.result
        : null,
  );
  if (retryTelemetry) item.classList.add("is-retry");
  if (message && (message.type === "agent_settled" || eventName.includes("settled"))) {
    item.classList.add("is-settled");
  }
  if (
    message &&
    ((message.type === "response" && message.success === false) ||
      (message.type === "tool_execution_end" && message.isError === true))
  ) {
    item.classList.add("is-error");
  }

  const rail = document.createElement("div");
  rail.className = "protocol-entry__rail";
  rail.setAttribute("aria-hidden", "true");

  const card = document.createElement("div");
  card.className = "protocol-entry__card";

  const meta = document.createElement("div");
  meta.className = "protocol-entry__meta";

  const directionLabel = document.createElement("span");
  directionLabel.className = "direction-label";
  directionLabel.textContent =
    message?.type?.startsWith?.("tool_execution_")
      ? "PI · TOOL"
      : direction === "web_to_pi"
        ? "WEB → PI"
        : "PI → WEB";

  const time = document.createElement("time");
  time.className = "protocol-time";
  time.textContent = formatTime(timestamp);
  meta.append(directionLabel, time);

  const name = document.createElement("p");
  name.className = "protocol-event-name";

  const payload = document.createElement("pre");
  payload.className = "protocol-payload";

  card.append(meta, name, payload);
  item.append(rail, card);

  const entry = {
    root: item,
    name,
    payload,
    timeElement: time,
    direction,
    turnId,
    time: timestamp,
    kind: delta !== null ? "text_delta" : "event",
    count: delta !== null ? 1 : 0,
    characters: delta !== null ? countCharacters(delta) : 0,
  };

  if (delta !== null) {
    updateAggregatedDeltaEntry(entry);
  } else {
    name.textContent = eventName;
    payload.textContent = JSON.stringify(createSafeProtocolPayload(record, message), null, 2);
  }

  return entry;
}

function getTextDelta(message) {
  if (!message || message.type !== "message_update") return null;
  const event = message.assistantMessageEvent;
  if (!event || event.type !== "text_delta" || typeof event.delta !== "string") return null;
  return event.delta;
}

function updateAggregatedDeltaEntry(entry) {
  entry.name.textContent = `message_update / text_delta × ${entry.count}`;
  entry.payload.textContent = JSON.stringify(
    {
      event: "text_delta",
      chunks: entry.count,
      characters: entry.characters,
      note: "连续增量已聚合",
    },
    null,
    2,
  );
  entry.timeElement.textContent = formatTime(entry.time);
}

function getEventName(message) {
  if (!message || typeof message !== "object") return "unknown record";

  if (message.type === "prompt") return "command / prompt";
  if (message.type === "response") {
    const command = typeof message.command === "string" ? message.command : "unknown";
    const outcome = message.success === true ? (command === "prompt" ? "accepted" : "success") : "rejected";
    return `response / ${command} / ${outcome}`;
  }
  if (message.type === "message_update" && message.assistantMessageEvent) {
    return `message_update / ${message.assistantMessageEvent.type || "unknown"}`;
  }
  if (message.type === "message_start" || message.type === "message_end") {
    const role = getMessageRole(message.message) || "unknown";
    if (role === "toolResult") {
      const toolCallId = shortenToolCallId(message.message?.toolCallId || "unknown");
      const outcome = message.message?.isError === true ? "error" : "success";
      return `${message.type} · toolResult/${outcome} · ${toolCallId} · 不覆盖 Assistant 回答`;
    }
    return `${message.type} · ${role} 消息${message.type === "message_start" ? "开始" : "结束"}`;
  }
  if (message.type === "tool_execution_start") {
    return `tool_execution_start · ${shortenToolCallId(message.toolCallId || "unknown")} · ${getToolEventDisplayName(message.toolName)}`;
  }
  if (message.type === "tool_execution_update") {
    const retry = readRetryTelemetry(message.partialResult);
    if (retry) {
      return `tool_execution_update · ${shortenToolCallId(message.toolCallId || "unknown")} · ${getRetryPhaseLabel(retry)} · ${getToolEventDisplayName(message.toolName)}`;
    }
    return `tool_execution_update · ${shortenToolCallId(message.toolCallId || "unknown")} · 累计进度快照 · ${getToolEventDisplayName(message.toolName)}`;
  }
  if (message.type === "tool_execution_end") {
    if (message.isError === true) {
      const failure = classifyToolFailure(message);
      return `tool_execution_end · ${shortenToolCallId(message.toolCallId || "unknown")} · ${failure.errorType}/${failure.errorCode} · ${failure.scope} · ${getToolEventDisplayName(message.toolName)}`;
    }
    const retry = readRetryTelemetry(message.result);
    if (retry?.autoRetrySucceeded) {
      return `tool_execution_end · ${shortenToolCallId(message.toolCallId || "unknown")} · HTTP 503→200 · 自动重试成功 · ${getToolEventDisplayName(message.toolName)}`;
    }
    return `tool_execution_end · ${shortenToolCallId(message.toolCallId || "unknown")} · 工具成功 · ${getToolEventDisplayName(message.toolName)}`;
  }
  if (message.type === "agent_end") return "agent_end · 尚未完成";
  if (message.type === "agent_settled") {
    return state.activeTurn?.toolFailures.size
      ? "agent_settled · 含工具异常，已收口"
      : state.activeTurn?.toolRetries.size
        ? "agent_settled · 自动重试成功，已收口"
      : "agent_settled · 本轮唯一完成点";
  }
  return typeof message.type === "string" ? message.type : "unknown record";
}

function getToolEventDisplayName(toolName) {
  if (typeof toolName !== "string" || !toolName) return "未知工具";
  const metadata = getToolMetadata(toolName);
  return metadata.label === toolName ? toolName : `${metadata.label} / ${toolName}`;
}

function createSafeProtocolPayload(record, message) {
  const safeRecord = {
    turnId: typeof record.turnId === "string" ? record.turnId : null,
    message: sanitizeValue(message, 0),
  };
  return safeRecord;
}

function sanitizeValue(value, depth) {
  if (depth > 5) return "[nested value hidden]";
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return truncate(value, 360);

  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map((item) => sanitizeValue(item, depth + 1));
    if (value.length > 10) items.push(`[${value.length - 10} more items]`);
    return items;
  }

  if (!value || typeof value !== "object") return String(value);

  if (
    value.type &&
    typeof value.type === "string" &&
    value.type.startsWith("thinking")
  ) {
    return {
      type: value.type,
      contentIndex: value.contentIndex,
      content: "[thinking hidden]",
    };
  }

  const result = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      result[key] = "[hidden]";
      continue;
    }
    result[key] = sanitizeValue(nestedValue, depth + 1);
  }
  return result;
}

function isSensitiveKey(key) {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  if (normalized === "thinkinglevel") return false;
  return [
    "thinking",
    "reasoning",
    "baseurl",
    "apikey",
    "authorization",
    "credential",
    "secret",
    "token",
    "signature",
  ].some((fragment) => normalized.includes(fragment));
}

function pulseTraceEntry(root) {
  root.classList.remove("is-new");
  void root.offsetWidth;
  root.classList.add("is-new");
  window.setTimeout(() => root.classList.remove("is-new"), 560);
}

function updateTraceCount() {
  elements.traceCount.textContent = `${state.traceEntries.length} / ${TRACE_LIMIT}`;
}

function renderProtocolEmptyState() {
  const empty = document.createElement("li");
  empty.className = "protocol-empty";
  empty.dataset.protocolEmpty = "true";

  const heading = document.createElement("strong");
  heading.textContent = "AWAITING JSONL";
  const text = document.createElement("span");
  text.textContent = "发送 prompt 后，这里会按时间展示 command、response 与完整事件生命周期。";
  empty.append(heading, text);
  elements.protocolList.append(empty);
}

function removeProtocolEmptyState() {
  const empty = elements.protocolList.querySelector("[data-protocol-empty='true']");
  if (empty) empty.remove();
}

function scrollProtocolIfFollowing(force = false) {
  const container = elements.protocolList;
  const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
  if (force || distance < 90) {
    window.requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }
}

function scrollToBottom(container) {
  window.requestAnimationFrame(() => {
    container.scrollTop = container.scrollHeight;
  });
}

function toggleProtocolPanel() {
  state.protocolManuallyToggled = true;
  setProtocolCollapsed(!state.protocolCollapsed);
}

function setProtocolCollapsed(collapsed) {
  state.protocolCollapsed = collapsed;
  elements.protocolPanel.classList.toggle("is-collapsed", collapsed);
  elements.workspace.classList.toggle("protocol-collapsed", collapsed);
  elements.protocolToggle.setAttribute("aria-expanded", String(!collapsed));
  elements.protocolToggle.setAttribute(
    "aria-label",
    collapsed ? "展开 RPC 协议轨道" : "收起 RPC 协议轨道",
  );
  const label = elements.protocolToggle.querySelector(".toggle-label");
  label.textContent = collapsed ? "展开" : "收起";
}

function updateResponsiveProtocolState() {
  if (state.protocolManuallyToggled) return;
  setProtocolCollapsed(window.matchMedia("(max-width: 860px)").matches);
}

function updateCharacterCount() {
  const length = countCharacters(elements.promptInput.value);
  elements.characterCount.textContent = `${length} / ${MAX_MESSAGE_LENGTH}`;
  elements.characterCount.style.color = length >= MAX_MESSAGE_LENGTH ? "var(--danger)" : "";
  updateControls();
}

function resizeTextarea() {
  elements.promptInput.style.height = "auto";
  elements.promptInput.style.height = `${Math.min(elements.promptInput.scrollHeight, 150)}px`;
}

function applyDemoPrompt(button) {
  if (button.disabled) return;
  const prompt = button.dataset.demoPrompt;
  if (typeof prompt !== "string" || !prompt) return;
  elements.promptInput.value = prompt;
  resizeTextarea();
  updateCharacterCount();
  elements.promptInput.focus();
  elements.promptInput.setSelectionRange(prompt.length, prompt.length);
}

function showNotice(message, isError = false) {
  elements.noticeText.textContent = message;
  elements.notice.hidden = false;
  elements.notice.classList.toggle("is-error", isError);
}

function hideNotice() {
  elements.notice.hidden = true;
  elements.noticeText.textContent = "";
}

function readError(message) {
  if (typeof message.error === "string") return message.error;
  if (message.error && typeof message.error.message === "string") return message.error.message;
  return "";
}

function truncate(value, limit) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}… [${value.length - limit} more chars]`;
}

function countCharacters(value) {
  return Array.from(value).length;
}

function formatTime(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

elements.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  sendPrompt();
});

elements.promptInput.addEventListener("input", () => {
  resizeTextarea();
  updateCharacterCount();
});

elements.promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendPrompt();
  }
});

elements.abortButton.addEventListener("click", requestAbort);
elements.newSessionButton.addEventListener("click", requestNewSession);
elements.restartButton.addEventListener("click", requestRestart);
elements.noticeDismiss.addEventListener("click", hideNotice);
elements.protocolToggle.addEventListener("click", toggleProtocolPanel);
for (const button of elements.demoPromptButtons) {
  button.addEventListener("click", () => applyDemoPrompt(button));
}

window.matchMedia("(max-width: 860px)").addEventListener("change", updateResponsiveProtocolState);

clearConversation();
renderProtocolEmptyState();
updateResponsiveProtocolState();
setPhase("idle");
updateCharacterCount();
connectWebSocket();
