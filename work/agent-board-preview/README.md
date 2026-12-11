# lovod-lookout · 后端 v2

接口与字段定义：[需求与接口约定](../../docs/需求与接口约定.md)。

## 启动与测试

Node.js 24 推荐；Zstandard 需要 Node.js 22.15 或以上。在项目根目录运行：

```bash
npm --prefix work/agent-board-preview ci
node --experimental-transform-types work/agent-board-preview/server.ts
node --experimental-transform-types --test work/agent-board-preview/*.test.ts
```

后台启动和联调：

```bash
nohup setsid -f node --experimental-transform-types work/agent-board-preview/server.ts > /tmp/agent-board.log 2>&1 < /dev/null
curl -fsS http://127.0.0.1:4780/api/v2/snapshot
# 将 :id 替换为 encodeURIComponent(task.id) 的值。
curl -fsS 'http://127.0.0.1:4780/api/v2/tasks/:id/timeline?maxBytes=262144'
```

- 后端继续监听 `127.0.0.1:4780`。
- 后端在 `/` 及非 `/api/` 路径下，静态托管 `work/agent-board-web/dist/`（存在时）；SPA 回退到 `dist/index.html`。dist 不存在时返回一个简单提示页。
- 会话采集只读。人工干预通过 Codex 自带的消息队列发送指令。

## 可选 LLM

```bash
cp work/agent-board-preview/config.example.json work/agent-board-preview/config.json
chmod 600 work/agent-board-preview/config.json
```

| `config.json` | 环境变量（优先） |
|---|---|
| `summarizer.baseUrl` | `BOARD_LLM_BASE_URL` |
| `summarizer.apiKey` | `BOARD_LLM_API_KEY` |
| `summarizer.model` | `BOARD_LLM_MODEL` |

看板侧边栏的「API 接入」可以保存和测试配置，保存后随下一次采集生效。手工编辑配置文件后重启服务。配置不全时使用规则模式。请勿提交 `config.json` 或真实 key。

LLM 模式：输入 = goal + plan + 最近 20 个非 wait 的 step 的 title/detail + lastMessage，要求输出 ≤ 40 字的中文一句话。按任务缓存，只有新 step 出现才重新调用，并发 ≤ 2，单次超时 20 秒，失败回落规则并在 `summarizer.error` 写原因。数据发往配置的 OpenAI 兼容 `/chat/completions`；摘要输入仍可能包含私有项目信息。

## 支持深度

| 端 | 深度 | 数据源与验证 |
|---|---|---|
| Codex 桌面 / CLI / 编辑器 | `full` | 实机 rollout JSONL：计划、命令、输出、退出码、改文件、子 Agent、AI 消息、token |
| Antigravity CLI / 桌面 | `full` / `partial` | 实机 transcript JSONL：能识别工具调用时 `full`，只有对话时 `partial`；优先读同步的完整版 |
| Gemini CLI | `partial` | 上游 JSONL 格式，合成样例；未对旧版单体 JSON 做深解析 |
| Claude Code CLI / 桌面 Code 模式 | `full` | 兼容的 `~/.claude/projects/**/*.jsonl`；本机无样本，使用合成 `tool_use` / `tool_result` 测试 |
| DSH CLI / 桌面 | `partial` | 实机 v4 Zstandard 事件日志及合成审批测试；历史日志不一定能区分端 |

## 数据边界

| 项 | 限制 |
|---|---|
| `snapshot` | 最多 60 项；深读最近 15 项，其余 `session-only`；可用 timeline 单独查询 |
| `timeline` | 日志最后 2 MiB，DSH 另限制解压量；最多 500 步，省略旧记录时 `truncated: true` |
| 可选字段 | 无日志证据的 `turn`、`waiting.text`、`exitCode`、`durationMs`、`diff`、`tokens` 等字段省略，不用猜测值补齐 |
| `stats` | 当前或最近回合在尾读范围内可确认的累计；日志尾部不保证覆盖整轮 |
| 状态 | 无证据不把沉默视为卡住；厂商未写入的审批原因可能不可见 |
| 文件改动 | 统计补丁和可识别的编辑调用；不把任意 Shell 脚本推断为文件改动 |
| 兼容性 | 历史日志不全、版本不兼容或没有可读细节时，可降为 `session-only` |
