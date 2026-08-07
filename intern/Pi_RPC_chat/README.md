# Pi RPC Chat

一个用于学习和展示 Pi RPC 模式的本地网页聊天项目。

它刻意不使用 `AgentSession` SDK，而是启动独立 Pi 子进程，通过严格 LF 分隔的 JSONL 在 stdin/stdout 上通信：

```text
浏览器 -> WebSocket -> Node.js PiRpcBridge -> Pi RPC 子进程 -> 模型 / 固定工具
```

页面左侧是聊天，右侧是实时协议轨道，可以直接观察：

```text
prompt command
  -> response success:true（只表示 accepted）
  -> message_update / text_delta 或 toolcall
  -> tool_execution_start / update / end
  -> toolResult -> 下一次 assistant turn
  -> agent_end（不一定是最终完成）
  -> agent_settled（本轮真正结束）
```

## 固定的安全工具

Pi 默认的 `bash`、`edit`、`write` 没有开放。服务端只显式加载本项目自带的 Extension，并允许模型调用七个受限工具：

- `workspace_list`：列出 `server/`、`public/`、`test/` 和少量顶层说明文件。
- `workspace_read`：读取单个项目内文本文件，限制扩展名和 32 KiB 大小。
- `workspace_search`：在允许文件中做字面量搜索，限制文件数、匹配数和输出长度。
- `text_stats`：纯内存统计字符、词语和行数，不访问文件系统。
- `demo_timeout`：纯内存、无副作用的异常演练工具；默认让模拟工作超过 700 ms 截止时间并产生可恢复的 `TIMEOUT`。
- `demo_dependency_failure`：纯内存、无网络、无副作用；模拟只读上游返回 HTTP 503，并产生可恢复的 `UPSTREAM_UNAVAILABLE`。
- `demo_dependency_retry`：纯内存、无网络、无副作用；同一工具调用内第一次模拟 HTTP 503，固定退避后第二次模拟成功。

文件工具会拒绝绝对路径、`..` 越界、敏感文件名和指向项目外的符号链接。网页仍不能提交任意 RPC JSON，也不能直接调用 Pi RPC 的 `bash` 命令。

## 异常处理实验台

页面底部的 `FAULT LAB · BLACK BOX` 提供四种可直接演示的异常与恢复策略：

| 场景 | 是否 accepted | 影响范围 | 处理策略 | 收口点 |
| --- | --- | --- | --- | --- |
| 模拟上游 HTTP 503 | 是 | 当前 `toolCallId` | 不自动重试；Assistant 使用已有上下文给出降级回答 | `agent_settled` |
| HTTP 503 自动重试 | 是 | 当前 `toolCallId` | 工具内部固定退避 450ms，最多重试一次；第二次模拟成功 | `agent_settled` |
| 局部工具超时 | 是 | 当前 `toolCallId` | timeout 成为 `toolResult`；下一内部 Turn 解释并恢复 | `agent_settled` |
| 用户点击“停止” | 是 | 整个业务轮次 | 发送 `abort`；response 只表示已确认 | `agent_settled` |
| prompt accepted 前拒绝 | 否 | RPC command | Agent 轮次没有启动；修正后重试 | 立即回到 idle，无需 settled |
| 整轮 180 秒超时 | 是 | 整个业务轮次 | 先 abort，再等待 5 秒 grace | settled，或进程被终止 |
| Pi 进程 / 传输故障 | 可能 | process / transport | 中断活动工具卡，显示全局提示，必要时 restart / reconnect | 未收到 settled 时只能标“中断” |

### 模拟上游不可用：降级而不是盲目重试

“依赖 503 · 降级回答”会要求模型调用 `demo_dependency_failure`。工具会先发送一次 `connecting` 进度快照，约 260 ms 后实际抛出带稳定 marker 的错误：

```text
[DEMO_DEPENDENCY_UNAVAILABLE]
UPSTREAM_UNAVAILABLE
HTTP 503
scope = tool_call
recoverable = true
retryable = false
simulated = true
```

这里的依赖和 HTTP 503 是明确标注的故障注入，不是真实网络请求；但工具抛错、`tool_execution_end(isError=true)`、`toolResult`、下一内部 Turn 和 `agent_settled` 都走真实 Pi RPC 链路。

### 模拟 503：工具内部有界自动重试

“503 自动重试 · 第 2 次成功”会要求模型只调用一次 `demo_dependency_retry`。重试发生在工具内部的模拟依赖客户端层，不由桥接层盲目重放，也不依赖模型再发起第二个工具调用：

```text
tool_execution_start（一个 toolCallId）
  -> update：Attempt 1/2 · connecting
  -> update：HTTP 503 · SIMULATED · Backoff 450ms
  -> update：Attempt 2/2 · retrying
  -> tool_execution_end（isError=false）
  -> toolResult（HTTP 200 · SIMULATED）
  -> 下一次 Assistant 内部 Turn
  -> agent_end（仍不是完成点）
  -> agent_settled（业务轮次最终收口）
```

固定策略为：最大尝试次数 2、最大重试次数 1、固定退避 450ms、无 jitter。第一次 503 是 attempt 级瞬态失败，工具调用尚未结束，因此不会产生中间的 `tool_execution_end(isError=true)`；第二次成功后只表示当前工具完成，输入框仍须等待 `agent_settled` 才解锁。

本演示不发起真实网络请求。工具内部的计时器、有界重试循环、AbortSignal、累计进度更新和 Pi toolResult 都是真实执行；依赖服务、HTTP 503 和 HTTP 200 均为明确标注的模拟数据。该策略只适用于这里的只读、幂等演练，不能直接推广到写文件、扣款或其他有副作用操作。

### 局部工具超时

“局部工具超时”会要求模型调用 `demo_timeout`。它实际走完整失败链路，而不是在前端伪造红色记录：

```text
tool_execution_start
  -> tool_execution_update（等待 700 ms 截止时间）
  -> tool_execution_end / isError:true / TIMEOUT
  -> toolResult / isError:true
  -> 下一次 assistant turn 解释错误和恢复
  -> agent_end
  -> agent_settled（异常已收口）
```

页面工具卡下方的“黑匣子诊断带”会直接显示错误类型、稳定错误码、影响范围、是否观察到后续 Assistant 输出以及是否收到 `agent_settled`。触屏或投屏时不需要依赖 hover 才能看到错误码。

### 用户中止和进程故障

“生成中点击停止”只填充一条长回答 prompt。发送后在流式输出期间点击“停止”，可以观察：

```text
abort command
  -> abort response success:true（只表示确认）
  -> Agent 收口剩余状态
  -> agent_settled（输入框才解锁）
```

如果 Pi 进程在工具运行中退出，未完成工具卡会显示 `PROCESS_EXIT / PI_PROCESS_EXIT / Pi 进程 / 未收到 settled`。这种全局故障不会伪装成成功完成，页面会要求重启 Pi。

桥接层另有真实的**整轮超时**保护：默认 180 秒后发送 `abort`；如果再过 5 秒仍未 `agent_settled`，桥接才会终止失去响应的 Pi 子进程。两类超时的影响范围不同，不应混为一谈。

## 环境要求

- Node.js `>= 22.19.0`
- 已在 Pi 中配置可用模型和认证
- 不需要、也不要把 API Key 写进本项目

## 启动

```powershell
# 在 Agent-Learning-Hub 仓库根目录执行
cd .\intern\Pi_RPC_chat
npm install
npm start
```

打开 <http://127.0.0.1:3000>。

开发时可使用自动重启：

```powershell
npm run dev
```

## 测试

```powershell
npm test
npm run check
```

自动化包含真实文件/计时器工具单元、纯失败分类函数、FakePiChild 桥接状态机，以及 FakeBridge 下的真实 HTTP/WebSocket。它们都不会启动真实模型或产生模型费用；真实模型下的工具选择、恢复措辞和视觉结果仍需浏览器验收。

## 演示建议

1. 提问“列出这个项目允许读取的文件，再读取 README.md 并概括”，观察 `toolcall → tool_execution_* → toolResult`。
2. 提问“搜索 agent_settled 在项目中出现的位置”，观察同一个工具调用 ID 如何关联 start、update 和 end。
3. 提问“用 text_stats 精确统计：accepted 不等于 complete”，演示无副作用工具。
4. 点击“依赖 503 · 降级回答”，观察模拟 503 如何成为错误 `toolResult`，再由下一内部 Turn 产生降级回答。
5. 点击“503 自动重试 · 第 2 次成功”，观察同一 `toolCallId` 下的 503、固定退避、第二次成功和成功 `toolResult`。
6. 点击“局部工具超时”，比较 `TIMEOUT`、降级 503 与自动重试 503 的处理策略和共同收口点。
7. 点击“生成中点击停止”，发送后在流式输出时点击“停止”；观察 abort response 可能在 `agent_settled` 前后到达，但完成始终以 `agent_settled` 为准。
8. 追问“把刚才的异常边界缩成三点”，说明同一个 Pi 进程保留多轮上下文。
9. 点击“新对话”，验证上下文被清空。

## 首版边界

- 仅监听 `127.0.0.1`
- 单用户、单 Pi 子进程、同一时间一个活动 prompt
- `--no-session`：不写会话文件，但进程存活期间仍支持多轮对话
- 禁用全部内置工具，只通过绝对路径加载本项目 Extension，并用名称白名单开放上述七个安全工具
- 禁用 Extension 自动发现、skills、提示模板和项目上下文文件
- 不提供 shell、写文件、网络请求或项目外文件读取能力
- 不提供图片、Markdown、模型切换、历史会话、登录、多用户或公网部署

## 许可证

本项目以 [MIT License](./LICENSE) 开源。许可证仅适用于本目录中的原创代码和文档；第三方依赖仍遵循各自的许可证。
