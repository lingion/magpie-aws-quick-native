## 现象

用 Claude Code（2.1.346）接插件时，两个问题同时存在：

1. 客户端拿不到任何思考内容。思考链里只有一行 `[Quick: load_tools]` 占位，没有真实推理。之前误判成"模型没有思考能力"，实际是思考事件产生了但没送到客户端。
2. 一轮结束后再发新消息，模型看不到上一轮的内容。桥每轮都重放整段历史，模型把重放的历史读成"别人转发的记录"，进而在思考链里怀疑上下文被注入。

## 根因一：思考等级在请求侧丢失

Claude Code 2.1.x 把思考等级写在请求体的 `output_config.effort` 里，不发 `thinking` 字段，也不发 `x-magpie-effort` 头。

- `lib/translate.mjs` 的 `effortFor` 原来只读 `effortHeader`、`reasoning_effort`、`thinking_effort`，`output_config.effort` 被忽略，桥于是按服务端默认等级运行，Quick 不产生 `thinking_delta`。
- 走生产网关时还有第二处：`internal/gateway/anthropic.go:695-717` 只在请求带 `thinking:{type:enabled|adaptive}` 时把 effort 写进 `req.Effort`，否则写进 `req.OutputEffort`；而 `internal/gateway/gateway.go:11609` 只读 `req.Effort`，所以即使插件修好，经网关进来的请求仍然拿不到等级。

对照实验（隔离服务，同一个请求体）：带 `thinking:{type:"adaptive"}` 时 13 个 `thinking_delta`；只带 `output_config:{effort:"max"}` 时 0 个。

## 根因二：推理在响应侧被丢掉

桥把推理流成 `reasoning_content`，`lib/anthropic.mjs` 只读 `content`，所以 Claude Code 收到的正文里没有 thinking 块。

## 根因三：续会话的 id 没到桥

`serve-isolated.mjs` 算出了会话 id 并塞进 `b.sessionKey`，但没有作为 `sessionKey` 参数传给 `native.handle`。桥记成 `sid=none`，找不到可接续的线程，每轮重放整段历史。id 本身在 `x-claude-code-session-id` 和 `metadata.user_id` 里都有。

## 修复（0.1.26，提交 57e150f）

- `lib/translate.mjs`：`effortFor` 读 `body.output_config.effort`。
- `lib/anthropic.mjs`：请求侧把 `output_config`、`thinking`、`reasoning_effort` 带到 Chat Completions 请求；助手消息里的 thinking 块作为 `reasoning_content` 回传；响应侧流式先开 thinking 块再开 text 块，非流式在正文前插 thinking 块。
- `serve-isolated.mjs`：会话 id 传给 `native.handle`。

## 验证

- `npm test`：278 项通过，0 失败，新增 `test/anthropic-thinking.test.mjs`。
- 隔离服务带工具的真实 `/v1/messages` 请求：thinking、text、tool_use 三个块按序到达，`thinking_delta` 带真实推理。
- Claude Code 完整回合：收到 thinking 与 text 两块，36 秒正常结束。
- `--resume` 同一会话：`continuation exact=yes session=yes sid=hit`，模型原样复述上一轮答案。
- 设备工具往返：`find app/src/test -name *Test.kt` 返回 690，与本机一致。

## 仍待处理

经生产网关时，`output_config.effort` 在 `gateway.go:11609` 被丢弃，插件侧修复对网关流量还不生效。需要网关改成读 `req.OutputEffort`（例如 `cmp.Or(req.Effort, req.OutputEffort)`），或在请求里补 `thinking` 字段。这一步要改主程序，没有在这次提交里动。
