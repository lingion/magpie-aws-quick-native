# 会话绑定：一个对话什么时候可以换账号

换账号意味着把整个历史写进另一个账号的新线程，而这样重写过的对话会被模型读成别人的记录。所以这里只在一个账号确实无法继续服务这个对话时才换，而且由持有者自己把原因记下来，下一个账号读它，不依赖网关传递。

## 三种策略

环境变量 `AWS_QUICK_SESSION_BINDING`，或插件配置项 `sessionBinding`。

- `quota`（默认）：只有持有账号因额度用尽、登录失效、不服务该模型而停下时才接过去；传输中断、超时、流错误这类临时失败拒绝接续，返回 429 并写明是哪个账号。
- `never`（别名 `strict`、`off`）：任何情况都不接续，对话留在原账号。
- `any`（别名 `always`）：任何失败都接续。

无法识别的值一律按 `quota` 处理，配置写错不能让对话被随意重写。

命名与 New API 的渠道亲和（`prefer`/`strict`/`off`）和 CLIProxyAPI 的 `SessionAffinityRebindOn`（`any`/`quota`/`never`）一致。

## 原因怎么写下来

`markFailure` 在回合失败时把原因写进该账号自己的会话记录：`accountReason` 是 `quota`、`auth`、`model`、`fail` 之一，`accountError` 是原始错误文字。`accountReasonOf` 先读字段，字段不存在或无法识别时再从文字里判断（`reasonOfMessage`），所以旧记录也能用。

顺序很重要：先把这一轮取走的键放回存储，再把原因盖到存储里的记录上。反过来做时，原因被盖在了内存里的临时副本上，`restoreClaimed` 又把没有原因的原始记录写回去，下一个账号读到空原因，在 `quota` 下拒绝接续一个已经因为额度离开的对话。

## 被拒时的响应

`bound` 是一个独立的错误类型，映射为 429 和 `rate_limit_error`，并且从 `handle` 里直接返回，不走文本通道。早先它用 `return errResponse(...)`，而 `run()` 是生成器，返回值被吞掉，客户端收到一个空的 200。
