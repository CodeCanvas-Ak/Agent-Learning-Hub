# Pi_RPC_chat Agent 交接文档

> 当前快照日期：2026-08-06（Asia/Shanghai）
> 项目目录：`intern\Pi_RPC_chat`（相对 `Agent-Learning-Hub` 仓库根目录）
> 用途：让下一位 Agent 无需重新考古，即可运行、理解、验证并继续修改本项目。

## 1. 接手后先做这四件事

```powershell
# 在 Agent-Learning-Hub 仓库根目录执行
cd .\intern\Pi_RPC_chat

# 1. 确认端口是否已有服务，避免重复启动
Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue

# 2. 确认当前代码仍通过完整检查
npm run check

# 3. 若没有服务，在第二个 PowerShell 窗口中启动
#    npm start 会持续占用该窗口，用于观察服务日志
npm start

# 4. 在原窗口或任意 PowerShell 窗口打开页面
Start-Process http://127.0.0.1:3000/
```

公开副本的运行说明：

- 本地页面：`http://127.0.0.1:3000/`
- Node.js：要求 `>= 22.19.0`，实际版本接手后查询。
- npm：使用本机 Node.js 配套版本，实际版本接手后查询。
- Web 服务 PID：不写入仓库，接手后按端口查询。
- Pi RPC 子进程 PID：不写入仓库，接手后按父子进程关系查询。
- Provider、模型和 thinking level：不写入公开仓库，以接手者本机 Pi 配置为准。
- 本项目由上层 `Agent-Learning-Hub` Git 仓库管理。

PID、模型和进程状态会变化。接手后必须重新查询，不要把某次运行结果当成永久配置。

## 2. 项目目标

这是一个用于教学和汇报的本地 Pi RPC 实验台。它不调用 `AgentSession` SDK，而是启动独立 Pi 子进程，通过 stdin/stdout 上严格 LF 分隔的 JSONL 与之通信，再通过 WebSocket 把事件转发给浏览器。

```text
Browser
  -> WebSocket
  -> Node.js / PiRpcBridge
  -> LF-delimited JSONL
  -> Pi RPC subprocess
  -> Provider / Tool
  -> events back to Browser
```

页面左侧展示用户、Assistant 和工具调用；右侧展示实时 RPC 协议轨道。页面的核心教学主题不是“做一个聊天框”，而是让使用者看到命令接受、内部 Turn、工具反馈、异常恢复和最终稳定状态之间的边界。

## 3. 不得破坏的核心语义

### 3.1 accepted 不等于 complete

`prompt` 的 RPC response 中 `success: true` 只表示命令已被 Pi 接受或排队，不表示回答已经完成。

```text
prompt response success:true
  != assistant message_end
  != turn_end
  != agent_end
  == 仍需等待 agent_settled
```

对于已经收到 accepted response 的业务轮次，浏览器输入框只能在 `agent_settled` 后重新解锁。不要把完成点改成 `response`、`message_end`、`turn_end` 或 `agent_end`。如果 prompt 在 accepted 之前就被 RPC 拒绝，则没有运行中的 Agent 轮次，前端可直接回到 idle，不需要等待 `agent_settled`。

### 3.2 一个业务 Turn 可以包含多个 Pi 内部 Turn

桥接层的 `turnId`（例如 `turn-3`）表示一次浏览器 prompt 对应的业务轮次。Pi 的 `turn_start` / `turn_end` 表示一次模型调用及其工具结果阶段。

一次带工具调用的业务轮次通常是：

```text
业务 turn-3
├─ 内部 Turn 1：模型产生 toolCall
│  └─ 工具执行并产生 toolResult
├─ 内部 Turn 2：模型读取 toolResult 并生成最终回答
└─ agent_settled：整个 turn-3 才完成
```

因此，日志中出现两组 `turn_start` / `turn_end` 不代表用户发送了两次 prompt。

### 3.3 toolResult 不是 Assistant 文本

Pi 会发送：

```text
message_start(role="toolResult")
message_end(role="toolResult")
```

这些是协议消息，只能更新对应工具卡，绝不能覆盖 Assistant 气泡。前端只允许 `role="assistant"` 的消息进入 Assistant 文本段。

### 3.4 agent_end 仍不是最终完成

`agent_end` 后仍可能存在重试、压缩恢复、队列续跑或状态收口。RPC 客户端必须继续等待 `agent_settled`。

## 4. 当前文件地图

| 文件 | 主要职责 |
| --- | --- |
| `server/index.mjs` | Express + WebSocket 本地主机；只监听 `127.0.0.1:3000`，设置 CSP 和安全响应头。 |
| `server/jsonl-reader.mjs` | 严格 UTF-8 增量解码与 LF JSONL 分帧；不会把 U+2028/U+2029 当记录分隔符。 |
| `server/pi-rpc-bridge.mjs` | Pi 子进程生命周期、RPC request/response 关联、业务 Turn 状态机、超时、abort、脱敏和 WebSocket 信封。 |
| `server/tool-catalog.mjs` | 浏览器可见的固定工具目录，也是 Pi `--tools` 白名单来源。 |
| `server/pi-demo-tools.mjs` | 项目 Extension；实现七个安全工具、文件沙箱、局部 timeout、模拟依赖 503 和有界自动重试演练。 |
| `public/index.html` | 页面结构、生命周期轨道、正常演示 prompt 和 `FAULT LAB` 四类异常/恢复入口。 |
| `public/app.js` | WebSocket 客户端、聊天状态、工具卡关联、失败诊断、协议轨道和控件锁定。 |
| `public/failure-model.mjs` | 可被浏览器与 Node 测试共用的失败分类、影响范围、恢复证据和收口文案纯函数。 |
| `public/styles.css` | 现有蓝/青/铜视觉体系、响应式布局、工具卡和黑匣子异常诊断带。 |
| `test/jsonl-reader.test.mjs` | JSONL 分帧、UTF-8 分块、CRLF 和 Unicode 分隔符测试。 |
| `test/pi-demo-tools.test.mjs` | 文件沙箱、工具上限、timeout、abort 分类和 Extension 注册测试。 |
| `test/failure-model.test.mjs` | TIMEOUT、模拟 503、自动重试 telemetry、重试耗尽、未知错误、进程退出和 settled 来源的纯状态测试。 |
| `test/pi-rpc-bridge.test.mjs` | Fake Pi 协议、Turn 状态、工具事件、超时、模拟 503、503 自动重试、abort、进程退出和脱敏测试。 |
| `test/server.test.mjs` | HTTP/WebSocket、安全响应头、广播和跨源拒绝测试。 |
| `README.md` | 面向使用者的启动、工具、异常演练和项目边界说明。 |
| `LICENSE` | 本子项目的 MIT License；不扩展到上层仓库的其他学习资料。 |
| `package.json` | 固定依赖和 `start/dev/test/check` 脚本。 |

## 5. Pi 子进程启动参数与安全边界

`server/pi-rpc-bridge.mjs` 中的 `PI_RPC_ARGS` 当前等价于：

```text
--offline
--no-session
--no-tools
--tools workspace_list,workspace_read,workspace_search,text_stats,demo_timeout,demo_dependency_failure,demo_dependency_retry
--no-extensions
--extension <absolute path>\server\pi-demo-tools.mjs
--no-skills
--no-prompt-templates
--no-context-files
--no-approve
```

这里先使用 `--no-tools` 禁用全部默认工具，再通过 `--tools` 显式开放项目自定义白名单。不要直接删除 `--no-tools`：Pi 默认工具可能包含 `bash`、`edit`、`write`。

当前安全边界：

- 不开放 shell、写文件或网络请求。
- 浏览器只能发送 `prompt`、`abort`、`new_session`、`restart` 四类动作。
- 浏览器不能透传任意 Pi RPC JSON。
- prompt 最大 8000 字符。
- WebSocket 最大 payload 为 64 KiB，并拒绝跨源浏览器连接。
- 服务只监听 `127.0.0.1`。
- RPC 消息会移除 API key、token、authorization、headers、session path 等敏感字段。
- thinking/reasoning 内容不会转发到页面。

## 6. 当前七个工具

| 工具 | 作用 | 关键边界 |
| --- | --- | --- |
| `workspace_list` | 列出允许读取的项目文件。 | 只列 `server/`、`public/`、`test/` 和少量顶层文件；跳过符号链接。 |
| `workspace_read` | 读取一个项目文本文件。 | 拒绝绝对路径、`..`、敏感名称、项目外真实路径；最大 32 KiB。 |
| `workspace_search` | 在允许文件中执行字面量搜索。 | 不支持正则；最多读取前 80 个文件、返回 40 条匹配；query 最大 120 字符。 |
| `text_stats` | 精确统计字符、非空白字符、词语和行数。 | 纯内存；输入最大 20000 UTF-16 code units。 |
| `demo_timeout` | 演示可恢复的工具级超时。 | 纯内存、无副作用；默认 700ms 截止时间、2000ms 模拟工作；只在用户明确要求异常演练时调用。 |
| `demo_dependency_failure` | 演示上游依赖不可用和降级回答。 | 纯内存、无网络、无副作用；约 260ms 后模拟 HTTP 503；只在用户明确要求异常演练时调用。 |
| `demo_dependency_retry` | 演示上游 503 后的有界自动重试。 | 纯内存、无网络、无副作用；同一 `toolCallId` 内第一次模拟 503，固定退避 450ms 后第二次模拟 200。 |

### 修改或新增工具时必须同步修改

1. `server/tool-catalog.mjs`
2. `server/pi-demo-tools.mjs`
3. `server/pi-rpc-bridge.mjs` 的启动参数会从目录自动生成，但必须验证实际子进程命令行。
4. `public/index.html`（若需要演示入口）
5. `public/app.js` / `public/styles.css`（若有新事件或视觉状态）
6. `test/pi-demo-tools.test.mjs`
7. `test/pi-rpc-bridge.test.mjs`
8. `README.md`
9. 最后运行 `npm run check` 和真实浏览器调用。

## 7. 工具异常演练的真实链路

`demo_timeout` 不是前端模拟错误。它真的启动两个计时器：模拟工作需要 2000ms，而截止时间是 700ms；到达截止时间后抛出带 `[DEMO_TOOL_TIMEOUT]` 前缀的错误。

预期事件顺序：

```text
assistant toolCall(demo_timeout)
  -> tool_execution_start
  -> tool_execution_update(status="waiting")
  -> tool execution throws
  -> tool_result hook 补充结构化 details
  -> tool_execution_end(isError=true)
  -> message_start(role="toolResult", isError=true)
  -> message_end(role="toolResult", isError=true)
  -> 下一次内部 turn_start
  -> assistant 恢复回答
  -> agent_end
  -> agent_settled
```

结构化错误 details：

```json
{
  "errorType": "TIMEOUT",
  "errorCode": "DEMO_TOOL_TIMEOUT",
  "scope": "tool_call",
  "recoverable": true,
  "timeoutMs": 700,
  "simulatedWorkMs": 2000
}
```

`tool_result` Hook 只有在以下条件同时满足时才补 TIMEOUT details：

- `event.toolName === "demo_timeout"`
- `event.isError === true`
- 错误文本包含 `[DEMO_TOOL_TIMEOUT]`

第三个条件不能删除，否则用户主动 abort 产生的 `Operation aborted` 也会被错误标记成 TIMEOUT。

### 模拟依赖 503：真实失败链路，模拟外部依赖

`demo_dependency_failure` 不发起网络请求。它先发出 `status="connecting"` 的累计进度快照，约 260ms 后抛出带 `[DEMO_DEPENDENCY_UNAVAILABLE]` marker 的错误。依赖名和 HTTP 503 是明确标注的故障注入，但工具抛错、`tool_execution_end`、`toolResult`、下一内部 Turn 和 `agent_settled` 都走真实 Pi 链路。

结构化 details：

```json
{
  "errorType": "UPSTREAM_UNAVAILABLE",
  "errorCode": "DEMO_DEPENDENCY_UNAVAILABLE",
  "scope": "tool_call",
  "recoverable": true,
  "retryable": false,
  "simulated": true,
  "dependency": "mock_profile_service",
  "statusCode": 503,
  "failureDelayMs": 260
}
```

预期事件链与 timeout 相同，但恢复策略不同：timeout 强调截止时间；503 强调“不自动重试，使用已有上下文给出降级回答”。

依赖故障 Hook 同样必须同时校验：

- `event.toolName === "demo_dependency_failure"`
- `event.isError === true`
- 错误文本包含 `[DEMO_DEPENDENCY_UNAVAILABLE]`

不能只按工具名分类，否则用户主动 abort 会被误标为 HTTP 503。

### 模拟依赖 503：工具内部有界自动重试

`demo_dependency_retry` 是独立的第七个工具，不修改 `demo_dependency_failure` 的既有语义。两者形成明确对照：

```text
demo_dependency_failure
503 逃逸出工具 -> error toolResult -> Agent 使用已有上下文降级

demo_dependency_retry
Attempt 1 模拟 503 -> 工具内部固定退避 -> Attempt 2 模拟 200 -> success toolResult
```

重试固定发生在工具内部的模拟依赖客户端层，不放在桥接层，也不要求模型再次调用工具。注册参数为空，模型只能调用一次，不能控制重试次数或等待时长。默认策略：

```json
{
  "scenarioCode": "DEMO_DEPENDENCY_AUTO_RETRY",
  "scope": "tool_call",
  "simulated": true,
  "dependency": "mock_profile_service",
  "maxAttempts": 2,
  "maxRetries": 1,
  "attemptDelayMs": 260,
  "retryDelayMs": 450,
  "initialStatusCode": 503,
  "retryPolicy": "bounded_fixed_backoff"
}
```

真实事件顺序：

```text
assistant toolCall(demo_dependency_retry)
  -> tool_execution_start
  -> tool_execution_update(attempt=1, status="attempting")
  -> tool_execution_update(attempt=1, status="backoff", HTTP 503)
  -> tool_execution_update(attempt=2, status="retrying")
  -> tool_execution_end(isError=false, HTTP 200)
  -> message_start(role="toolResult", isError=false)
  -> message_end(role="toolResult", isError=false)
  -> 下一次内部 turn_start
  -> Assistant 解释第一次失败和第二次成功
  -> agent_end
  -> agent_settled
```

第一次 503 是 attempt 级瞬态失败，不是已结束的工具调用，因此不能在中间产生 `tool_execution_end(isError=true)`。一次 Pi 工具调用只能结束一次；若先产生 error toolResult 再成功，只能是第二个工具调用，那属于 Agent 重新调用，不是确定性的工具内部自动重试。

最终成功 result 必须保留完整 `retry.attempts`，让页面即使错过中间 update，也能从最后的 `tool_execution_end` 重建：`Attempt 1 / HTTP 503 -> Backoff 450ms -> Attempt 2 / HTTP 200`。成功只表示工具完成，整个业务轮次仍等待 `agent_settled`。

`runDependencyRetryDemo()` 的所有 attempt、历史和 timer 都是调用局部状态。AbortSignal 在首次等待或 backoff 中触发时必须清除 timer、原样传播 abort reason，且不得启动第二次尝试。不得使用模块级计数器，否则多轮演示会串扰。

工具内部计时器、有界循环、累计 update 和 Pi toolResult 都是真实执行；模拟依赖、HTTP 503 和 HTTP 200 均不是网络请求。此策略只适用于这里的只读幂等演练，不能推广到写文件、扣款等有副作用操作。

### 两种 timeout 不要混淆

工具级 timeout：

- 发生在 `demo_timeout` 内部。
- 只影响当前 tool call。
- Pi 进程仍然存活。
- 错误作为 toolResult 进入下一次模型调用。
- 整个业务轮次仍要等待 `agent_settled`。

桥接层整轮 timeout：

- `turnTimeoutMs = 180000`。
- 超时后先发送 `abort`。
- 再等待 `abortGraceMs = 5000`。
- 仍未 `agent_settled` 才认为 Pi 失去响应并终止子进程。
- RPC 单个 command response 另有 `requestTimeoutMs = 30000`。

## 8. 前端状态模型

`public/app.js` 中一个活动业务轮次包含：

```text
activeTurn
├─ turnId
├─ accepted
├─ placeholder
├─ placeholderClaimed
├─ assistantSegments[]
├─ currentAssistantSegment
├─ hasAssistantText
├─ toolCards: Map<toolCallId, ToolCard>
├─ toolFailures: Map<toolCallId, FailureState>
└─ toolRetries: Map<toolCallId, RetryState>
```

关键实现规则：

- Assistant 可能在一次业务轮次中产生多个消息段；每次 `message_end` 只校准当前段。
- 工具卡必须按 `toolCallId` 关联，不能按“最后一个工具”关联。
- `tool_execution_update.partialResult` 是累计快照，应替换显示，不能像 text delta 一样追加。
- 工具失败不会触发顶部全局错误 notice；工具级错误只显示在对应工具卡。
- 只有 Pi 进程死亡、WebSocket/桥接失败等全局故障才使用顶部 notice。
- 失败工具卡下方的黑匣子诊断带直接显示：`errorType`、稳定 `errorCode`、HTTP/timeout 信息、影响范围、后续输出证据和收口点。
- 缺少结构化 metadata 的未知错误必须显示“范围待确认 / 继续观察”，不能乐观默认成“局部且可恢复”。
- 收到失败后的非空 Assistant 文本，才可标记“后续输出已观察”。仅收到 `message_start` 不算恢复，也不要把该证据夸大成业务已经恢复。
- `settleActiveTurn()` 才能把异常标记为已收口。
- attempt 级 503 只更新同一工具卡的 retry track，不能加入 `toolFailures`；只有最终 `tool_execution_end(isError=true)` 才进入失败诊断。
- retry track 必须保留同一 `toolCallId` 下的完整累计时间线；第二次成功后显示“工具成功 · 等待 settled”，收到 `agent_settled` 后才显示已收口。
- 直接收到 RPC `agent_settled` 与重连后由 `bridge_status.turnState="settled"` 确认，要显示不同的收口来源。
- Pi 在工具执行中退出时，应按原 `toolCallId` 生成 `PROCESS_EXIT / PI_PROCESS_EXIT / Pi 进程 / 未收到 settled` 诊断带。
- 协议轨道最多保留 200 条；连续 `text_delta` 会聚合。

## 9. 测试与验证

### 自动化

```powershell
npm test
npm run check
```

`npm run check` 会执行所有核心 JS 语法检查和完整 `node --test`。

交接时最新结果：

```text
tests 49
pass 49
fail 0
```

自动化包含真实文件/计时器工具单元、纯失败分类函数、FakePiChild 桥接状态机，以及 FakeBridge 下的真实 HTTP/WebSocket；均不启动真实模型，也不产生模型费用。它不能代替真实模型的工具选择、恢复措辞和浏览器视觉验收。

### 真实浏览器验收

自动测试通过后仍需真实验收，尤其是工具和异常链路：

1. 打开 `http://127.0.0.1:3000/`。
2. 确认顶部显示七个工具，且包含 `demo_timeout`、`demo_dependency_failure` 和 `demo_dependency_retry`。
3. 确认 composer 上方显示 `FAULT LAB · BLACK BOX`，并有依赖 503 降级、503 自动重试、局部超时和用户 abort 四个入口；按钮只填充 prompt，不自动发送。
4. 先点击“依赖 503 · 降级回答”并发送。
5. 确认出现失败工具卡，内容包含 `[DEMO_DEPENDENCY_UNAVAILABLE]`，协议轨道出现 toolResult 和下一内部 Turn。
6. 确认黑匣子诊断带最终显示类似：

```text
UPSTREAM_UNAVAILABLE · DEMO_DEPENDENCY_UNAVAILABLE · HTTP 503 · SIMULATED
仅当前工具
后续输出已观察
agent_settled
```

7. 点击“503 自动重试 · 第 2 次成功”并发送；确认只有一个 `toolCallId`，依次显示第 1 次 HTTP 503、450ms backoff、第 2 次 HTTP 200、`tool_execution_end(isError=false)` 和成功 toolResult。
8. 确认重试成功后卡片为绿色，但 retry track 仍显示“工具成功 · 等待 settled”；输入框不能提前解锁，最终状态为 `agent_settled · 自动重试成功 · 本轮完成`。
9. 再点击“局部工具超时”并发送，确认类型变成 `TIMEOUT · DEMO_TOOL_TIMEOUT · 700ms`，但范围和最终收口点相同。
10. 点击“生成中点击停止”，发送后在流式输出期间点击“停止”；确认 abort response 只表示确认，输入框仍在 `agent_settled` 前保持锁定。
11. 确认 Assistant 明确区分：attempt 失败、工具最终成功/失败、降级或后续回答、Assistant 消息结束、RPC 业务轮次完成。
12. 检查浏览器 console 无错误。
13. 检查 860px 和 620px 视口无横向溢出，错误码和 retry track 无需 hover 也可见。

最近一次真实验收已通过：

- 模拟 503：真实出现 `[DEMO_DEPENDENCY_UNAVAILABLE]`、`toolResult/error`、下一内部 Turn、降级回答和 `agent_settled`；诊断带最终为 `UPSTREAM_UNAVAILABLE · DEMO_DEPENDENCY_UNAVAILABLE · HTTP 503 · SIMULATED / 仅当前工具 / 后续输出已观察 / agent_settled`。
- 503 自动重试：真实模型只调用了一次 `demo_dependency_retry`，同一 `toolCallId` 内出现 `Attempt 1 / HTTP 503 -> Backoff 450ms -> Attempt 2 / HTTP 200`；只有一个最终 `tool_execution_end(isError=false)` 和 success toolResult。工具成功时页面仍显示“等待 settled”，最终 `agent_settled · 自动重试成功 · 本轮完成` 后输入框才解锁。
- 局部 timeout：诊断带最终为 `TIMEOUT · DEMO_TOOL_TIMEOUT · 700ms / 仅当前工具 / 后续输出已观察 / agent_settled`。
- 用户 abort：`response / abort / success` 实际晚于 `agent_settled` 到达，输入框仍只在 settled 后解锁。
- 进程故障：在流式输出中结束已核实的 Pi 子进程，页面显示 `进程退出 · 未收到 agent_settled` 和全局 notice；点击“重启 Pi”后恢复到 idle，并重新加载七工具白名单。
- 860px 与 620px 均无页面级横向溢出；620px 下失败诊断带和 retry track 完整可见，四个 FAULT LAB 场景使用局部横向滚动，浏览器 console 无错误。

## 10. 安全地重启当前服务

不要盲目结束任意 Node 进程。先根据端口和命令行确认目标：

```powershell
$listener = Get-NetTCPConnection `
  -LocalAddress 127.0.0.1 `
  -LocalPort 3000 `
  -State Listen `
  -ErrorAction SilentlyContinue |
  Select-Object -First 1

if ($listener) {
  Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" |
    Select-Object ProcessId, ParentProcessId, Name, CommandLine
}
```

只有命令行确认是本项目的 `node.exe server/index.mjs` 后才能停止：

```powershell
Stop-Process -Id $listener.OwningProcess
```

重新启动时使用隐藏窗口：

```powershell
$nodeExe = (Get-Command node).Source

Start-Process `
  -FilePath $nodeExe `
  -ArgumentList "server/index.mjs" `
  -WorkingDirectory (Get-Location).Path `
  -WindowStyle Hidden
```

启动后验证 Pi 子进程参数确实包含：

```text
--no-tools
--tools workspace_list,workspace_read,workspace_search,text_stats,demo_timeout,demo_dependency_failure,demo_dependency_retry
--no-extensions
--extension <项目目录>\server\pi-demo-tools.mjs
```

## 11. 当前已验证的安全与失败路径

- JSON record 可跨多个 stdout chunk 重组。
- 同一个 chunk 中可包含多个 JSON record。
- UTF-8 中文字符可被拆在两个 chunk 中。
- CRLF 兼容，但协议仍以 LF 为唯一帧边界。
- U+2028/U+2029 在 JSON 字符串中不会错误分帧。
- prompt response id 正确关联。
- 未匹配 response id 只产生 diagnostic，不修改 Turn。
- prompt accepted 后不能并发提交第二条 prompt。
- tool start/update/end 不会提前结束业务 Turn。
- tool error 不会提前结束业务 Turn。
- abort response 只是确认，仍等待 `agent_settled`。
- abort response 即使晚于 `agent_settled` 也不会重新打开 Turn。
- 整轮 timeout 会先 abort，再进入强制终止保护。
- 用户 abort 不会被误分类为 `DEMO_TOOL_TIMEOUT`。
- 用户 abort 不会被误分类为 `DEMO_DEPENDENCY_UNAVAILABLE`。
- 模拟依赖 503 会保留 `simulated: true`，不能对导师声称访问了真实外部服务。
- 503 自动重试的 503、200 和依赖服务也必须保留 `simulated: true`；真实的是有界循环、计时器、AbortSignal、RPC update 和 toolResult。
- 自动重试始终限制为同一工具调用内最多一次；不能由桥接层重放，也不能让模型再产生第二个工具调用。
- 未带结构化 details 的工具错误不会再默认成“局部且可恢复”。
- Pi 进程退出时，未完成工具卡会标记为“已中断”，并显示 `PROCESS_EXIT / PI_PROCESS_EXIT / 未收到 settled`。
- 敏感字段和 hidden reasoning 不会转发到浏览器。
- WebSocket 跨源连接会被拒绝。

## 12. 已知限制与后续候选工作

这些不是当前阻塞问题，不要在没有用户授权时擅自扩大范围：

- 本子项目由上层 `Agent-Learning-Hub` 仓库管理；执行 `git diff`、commit 或 rollback 时应限定 `intern/Pi_RPC_chat` 路径，避免影响其他学习记录。
- `--no-session`：不写 Session JSONL；Pi 进程存活期间仍有上下文，但重启后丢失。
- 单用户、单 Pi 子进程、同一时间一个活动 prompt。
- 页面使用 `textContent`，不会把 Assistant Markdown 渲染成 HTML；这是当前边界而不是 bug。
- 协议轨道只聚合连续 `text_delta`；大量 `toolcall_delta` 仍可能产生较多记录。
- TRACE_LIMIT 为 200，旧事件会被移除。
- 当前可控入口包括模拟上游 503 降级、503 有界自动重试、工具级 timeout 和用户 abort；不要为了展示整轮 timeout 让用户真实等待 180 秒。
- 可考虑增加基于 Faux Provider 的 agent-core 集成测试，验证真实依赖升级后 throw -> toolResult -> 下一内部 Turn 的结构没有漂移。
- 可考虑聚合 `toolcall_delta`，但必须保留 start/end/settled 的可见性。
- 不要直接运行可能破坏依赖版本的 `npm audit fix --force`；先确认 Pi 0.83.0 的兼容性。

## 13. 下一位 Agent 的修改准则

在修改前：

1. 先读本文件和 `README.md`。
2. 用 `rg` 搜索相关事件和测试；若 Windows 上 `rg` 异常，再使用 PowerShell `Select-String`。
3. 区分静态测试、Fake Pi 测试和真实浏览器/模型证明。
4. 保留用户已经批准的安全工具白名单和 `agent_settled` 完成语义。

在修改后：

1. 运行 `npm run check`。
2. 根据修改范围运行真实页面验收。
3. 工具改动必须核对实际 Pi 子进程参数。
4. 工具 UI 必须按 `toolCallId` 关联。
5. 异常路径必须说明影响范围、是否可恢复以及最终收口点。
6. 如果浏览器检查被阻塞，应明确区分“代码/测试通过”和“未完成视觉或在线验收”。

## 14. 当前最重要的代码入口

- `server/pi-rpc-bridge.mjs:11`：Pi 启动参数。
- `server/pi-rpc-bridge.mjs:150`：`PiRpcBridge`。
- `server/pi-rpc-bridge.mjs:258`：业务 prompt 和 Turn 创建。
- `server/pi-rpc-bridge.mjs:430`：RPC 消息入口。
- `server/pi-rpc-bridge.mjs:515`：整轮 timeout。
- `server/pi-demo-tools.mjs` 的 `DEMO_TIMEOUT_PROFILE` / `DEMO_DEPENDENCY_FAILURE_PROFILE` / `DEMO_DEPENDENCY_RETRY_PROFILE`：故障与重试契约。
- `server/pi-demo-tools.mjs` 的 `runTimeoutDemo()` / `runDependencyFailureDemo()` / `runDependencyRetryDemo()`：无副作用故障注入和有界自动重试。
- `server/pi-demo-tools.mjs` 的 `registerDemoTools()`：七工具注册与 `tool_result` 精确 marker 分类。
- `public/failure-model.mjs`：失败分类、保守默认值、错误码显示和 settled 来源。
- `public/app.js` 的 `handleToolExecution()`：按 `toolCallId` 更新工具卡。
- `public/app.js` 的 `renderToolFailureDiagnostics()`：黑匣子诊断带。
- `public/app.js` 的 `updateToolRetryState()` / `renderToolRetryTrack()`：同一工具调用的累计重试时间线。
- `public/app.js` 的 `settleActiveTurn()`：唯一前端异常收口函数。
- `public/app.js` 的 `interruptPendingToolCards()`：进程退出时补 `PROCESS_EXIT` 诊断。
- `test/pi-rpc-bridge.test.mjs`：timeout、模拟 503 降级和 503 自动重试均保持同一业务 Turn 并只在 `agent_settled` 收口。

如行号因后续修改发生偏移，应以函数名和 `rg` 搜索结果为准。
