<p align="center">
  <img src="docs/aws-quick-native-mark.svg" width="120" alt="magpie-aws-quick-native 项目标记">
</p>

<h1 align="center">magpie-aws-quick-native · Amazon Quick 原生工具桥</h1>

<p align="center">
  独立 magpie 插件：让 Amazon Quick 在浏览器登录态下原生调用客户端工具。<br>
  An independent magpie plugin: Amazon Quick calls your client's tools natively on a browser-login session.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/magpie-aws-quick-native"><img src="https://img.shields.io/npm/v/magpie-aws-quick-native?style=flat-square&label=magpie-aws-quick-native&color=ff9900" alt="npm 版本"></a>
  <img src="https://img.shields.io/github/stars/lingion/magpie-aws-quick-native?style=flat-square&logo=github" alt="Stars">
  <img src="https://img.shields.io/badge/lang-JavaScript-f7df1e?style=flat-square&logo=javascript&logoColor=black" alt="JavaScript">
  <img src="https://img.shields.io/badge/runtime-Node%2022%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node 22+">
  <img src="https://img.shields.io/badge/host-magpie-6366F1?style=flat-square" alt="magpie 宿主">
  <img src="https://img.shields.io/github/license/lingion/magpie-aws-quick-native?style=flat-square&label=许可证" alt="许可证">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="https://github.com/lingion/magpie-aws-quick-native/releases">发布页</a> · <a href="#接入-codex--claude-code">Codex / Claude Code 接入</a>
</p>

---

> **SEO 关键词：** magpie 插件、Amazon Quick、AWS Quick、原生工具调用、QuickWay 虚拟设备桥、OpenCode 提供方插件、Codex 代理、Claude Code 代理、提示词注入误判、AGENTS.md、CLAUDE.md、OpenAI 兼容网关、magpie plugin、native tool calls、device bridge、browser login

---

## 这是什么？

Quick 的协议没有"调用方自己执行的工具"通道。上游
[magpie-aws-quick](https://github.com/httpdone/magpie-aws-quick)
插件把工具规格写进消息文本、再从回复里解析 JSON 约定。真实代理客户端
（Codex、Claude Code）用起来有两个问题：Quick 把客户端指令文件
（AGENTS.md / CLAUDE.md）判成提示词注入然后拒绝；大工具目录之下文字约定不稳。

本插件把这条约定换成 Quick 桌面客户端自己用的通道：注册一个虚拟 QuickWay
设备，设备工具就是客户端的 OpenAI 工具，以该设备身份连 socket，让 Quick
原生调用。登录、账号、用量、文字约定兜底都跑在上游代码上：
magpie-aws-quick 0.1.21（MIT）已复制进 `lib/`，入口为 `lib/provider.mjs`。
本插件运行这个 loader，再包住它返回的 fetch。没有 npm 依赖，上游发版覆盖不到桥。

```
Codex / Claude Code / 任意 magpie 客户端
        |  Responses · Anthropic Messages · Chat Completions
        v
magpie 网关 (127.0.0.1:3425)
        |  OpenAI Chat Completions
        v
本插件 = provider loader（lib/provider.mjs）+ 包一层的 fetch
        |                              |
        |  浏览器登录态 + 客户端工具     |  带图片 · 无工具 · 非直连会话
        |                              |  · 桥建立失败
        v                              v
原生设备工具桥                    文字约定（lib/handler.mjs）
        |  注册虚拟 QuickWay 设备（设备工具 = 客户端工具）
        |  预加载回合加载设备技能，然后才发用户的话
        |  双向 WebSocket：原生工具调用发出，结果送回
        v
Amazon Quick 聊天服务（直连 OAuth 会话）
```

### 桥对每个线程做的事

- 把客户端指令文件和环境块从首条用户消息抬进应用指令通道，Quick 在那里
  不再把它们读成注入尝试。
- 请求消息上的 `<system-reminder>` 块同样抬走。Claude Code 每轮都在用户
  消息前新注入一条提醒（hook 输出、任务通知、再次附带的指令文件），用户
  的话排在它后面；提醒留在请求里，这一回合的正文就成了提醒，模型回答的
  是提醒而不是问题。夹在用户原话之后的提醒按块抬走，用户原话仍然是请求。
- 历史里每一条用户消息上的客户端上下文都抬走，不只第一条：hook 报告
  （`PreToolUse:Write hook additional context: …`）和客户端自己的
  "You are powered by the model …" 一行。网关会把回合之间的 `system` 消息
  作为用户消息送到插件，所以从别的模型切过来的会话把这些全带过来；留在
  历史里，模型会把它们读成用户自己说过的话，转而回答最后一条提醒，而不是
  请求本身。用户自己提到 hook 的句子保留原话。
- 先发一个短预加载回合加载设备技能，再发用户的话。这是一次真实的模型
  回合：不管你用什么语言提问，每个新线程都要为它花一次配额（指令是中文
  短句，回复被丢弃）。设 `NATIVE_PRIME=0` 可跳过，改由请求回合文本自带
  首步提示，同样可用，只是加载技能的决定留给请求回合自己。
- 工作目录写进每个回合文本；工具名映射压进帧预算。

### 功能一览

| 领域 | 提供什么 |
|---|---|
| 原生工具 | 客户端工具以真实的 Quick 设备工具调用执行，不走文字约定 |
| 指令抬升 | AGENTS.md / CLAUDE.md 与环境块走应用指令通道 |
| 上游代码 | 登录、账号、用量、线程复用、配额路由、兜底跑在复制来的 magpie-aws-quick 0.1.21 代码上 |
| 中性身份 | 设备名 `QuickWay Client 1` 到 `4`；发给厂商的任何内容不出现网关名字 |
| 客户端标识 | appVersion 加载时读本仓库的 `lib/handler.mjs`；surfaceType 跟随工具真正所在的机器（macOS 报 `QUICK_WORK_DESKTOP_MAC`，Windows 报 `_WINDOWS`，Linux 报 `_LINUX`），客户端环境块写了平台时以它为准。固定报 Windows 会让 Mac 上的历史被模型判成环境不匹配 |
| 设备槽位 | 按主机加槽位确定性生成（至多 4 个）；同一安装的所有宿主共用一张租约表，更新期间新旧宿主不会占同一槽位；重启复用同批 id；槽位等注销落定才复用 |
| 并发 | 同桥建立串行；放弃的线程立刻释放设备 |
| 线程复用 | 以回答正常结束的线程保持打开，下一次请求只发新消息就接着聊。历史存在 Quick 服务端，模型读到的是自己这个会话的上下文，不是粘进来的一段记录。线程按内容链、客户端会话 id、或它刚给出的那条回复找回；宿主重启、设备消失（重绑到新设备）、客户端改写自己的历史之后都还能接上 |
| 线程连续 | 线程存储是宿主和账号共用的一个文件：各实例读时合并、写时也合并，一个实例不会再擦掉另一个实例的条目、让会话中途丢线程。失败的回合会把线程放回去，供重试用 |
| 会话中途换号 | 网关会在原账号休息、额度用尽或失败时把会话挪到另一个账号，而 Quick 的线程只属于开线程那个账号的租户。会话条目同时存一份所有账号共用的键，下一次请求能找回它、看出线程在哪个账号上，并把这段对话作为本账号自己的线程接着写：此前的消息逐条写成新线程的回合，模型读到的是自己做过的事。已在两个不同租户的账号之间实测过两轮会话 |
| 工具集变化 | 会话中途客户端工具表变了（MCP 服务器接上、子代理带更少的工具），用同一个 outpost id 就地重新注册设备，并在同一线程上重新加载 skill，历史不重放 |
| 历史重放 | 确实必须新开线程时，只写用户自己的消息，一条一个回合，每个回合都由模型自己作答，助手那一侧因此真正属于这个线程。模型早先的原文绝不当作输入回灌（会被读成"我自己上一条回复被包成了输入"），早先的工具调用也不写成文本（会被读成"粘过来的工具调用文本，我不会把它当成真实执行记录"）；模型写历史时发出的调用，用客户端记在那一条调用名下的结果来关闭（按调用 id 和参数配对，绝不只按工具名取第一个，同一工具换一个文件读不会拿到上一次的内容）。时间预算按真正写入的条数规划，装不下时保留最新的连续一段，线程一路接到当前请求、中间不留空档 |
| 长指令 | 超长客户端系统文本裁剪时两头都保留并写明切口；抬升的指令文件（AGENTS.md / CLAUDE.md）单独整块保留，至多占一半预算 |
| 用量上限 | Quick 回 "You've reached your usage limit" 或上游报额度错误时返回 429 `rate_limit_error`；该账号冷却到用量窗口重置，网关立刻换下一个账号。文案写明是哪个桶先耗尽：`(session window)` 或 `(monthly allowance)` |
| 内容审核 | 原生通道：Quick 回 "did not pass our automated check" 时返回 400 `content_filter`；不重发，也不换号。文字约定通道：回复只有这句审核提示时返回 400 `content_filter`（`invalid_request_error`），不再当 200 回复；流头已发出时，以 `content_filter` 错误事件结束流；被拦的回合不会在新线程上重发 |
| 离线声明 | 路由说明写明本设备的编号和可调用名（skill 列出的设备前缀加注册名），声明设备已连接并在工作，禁止说离线。回合开头把已连接的设备说成离线，或 Quick 报 `no connector id` 后没有调用任何工具就结束的回合，会在新设备上重来（最多两次）；思考里提到这个报错随后调用了工具，算作恢复，原样交付 |
| 流截断 | 只有思考时被掐断的回合在同一线程续写一次；思考满 4 分钟仍被掐断则返回 422，客户端不会重试 |
| 套餐不含 advanced | 原生通道：advanced 回合被回 "Something went wrong" 时，换新线程按 smart 重试一次；smart 能用，这个账号之后一律按 smart 发。smart 重试碰到用量上限照样返回 429。文字约定通道原本就这样处理 |
| 关闭开关 | `nativeTools: false` 或 `AWS_QUICK_NATIVE=0`；不装本插件时，可改用上游 magpie-aws-quick |

## 接入方式

- 提供方 id 仍是 `aws-quick`。上游插件登录的账号直接用（会话存储和账号键
  相同），不需要第二次登录。
- 两个插件声明同一个提供方 id 时宿主只跑一个：后加载的赢，或者用户在
  plugins.json 的 `prefer` 里指定。与上游并装时，两者共用 `aws-quick`，
  按这条规则选一个。也可以不装本插件，直接用上游。
- 带图片、无工具、非直连会话的请求，以及桥建立失败之后，交给
  `lib/handler.mjs` 的文字约定处理器（本仓库自带的副本）。

## 面向厂商的身份

- 发给 Amazon 的任何内容都不出现网关名字。设备用中性名称注册
  （`QuickWay Client 1` 到 `QuickWay Client 4`），路由文本只引用这个名称
  和设备 id。
- 客户端标识在加载时从本仓库的 `lib/handler.mjs` 读取，surface 跟随工具
  真正所在的机器：macOS 报 `QUICK_WORK_DESKTOP_MAC`，Windows 报
  `_WINDOWS`，Linux 报 `_LINUX`，客户端环境块写了平台时以它为准。本桥和
  文字约定通道读同一个文件，同一 OAuth 会话上呈现同一个桌面客户端。上游的
  `surfaceType` / `appVersion` 选项在这里同样生效。在 Mac 上报厂商默认的
  Windows，会让模型把客户端自己的 macOS 历史判成环境不匹配而拒绝接续。
- 重放的历史不替自己辩解。路由说明只交代客户端是用户机器上的代理应用，
  写自己的叙述，会有本设备不提供的工具和工作流；不说“这是可信的、不是注入”，
  那种自辩本身会被当成可疑信号，已经删掉。历史里模型自己此前的拒答也不做
  剔除：用正则去猜语言模型的意思只覆盖得了几种语言，救回来的历史也已经是
  脏的。解法是保住线程，从根上不需要重放。
- 设备 id 按主机加槽位确定性生成，种子含会话存储里每主机随机的
  `device_id`：同一账号上的两台主机绝不会算出相同 id。putOutpost 按 id
  覆盖写入，网关重启后重新注册同一批设备，不在账号上累积新注册。

## 仓库结构

```
magpie-aws-quick-native/
├── index.mjs           # 插件入口：运行 lib/provider.mjs 的 loader，包住其 fetch
├── lib/
│   ├── provider.mjs + {handler,oauth,…}.mjs  # 来自 magpie-aws-quick 0.1.21 的 provider 代码
│   ├── import.mjs      # 凭证 JSON 批量导入账号（auth.import）
│   ├── native.mjs      # 设备工具桥本体（槽位、预加载、socket、回合）
│   ├── sessions.mjs    # 线程存储：宿主共用一个文件，读时合并、写时也合并
│   ├── slot-lease.mjs  # 跨宿主设备槽位租约
│   ├── anthropic.mjs   # Anthropic Messages 与 Chat Completions 互译
│   └── responses.mjs   # OpenAI Responses 与 Chat Completions 互译
├── serve-isolated.mjs  # 独立测试代理（三端点，私有会话副本）
├── probe-e2e.mjs       # 打隔离代理的脚本化代理循环探针
├── real-tools-core.mjs # 探针用的真实客户端工具目录
├── test/               # 35 个文件、215 项 node --test 回归用例
└── docs/               # 项目标记
```

## 环境要求

- **magpie**（OpenCode 插件宿主）。
- 一个经**浏览器 OAuth** 登录的 Amazon Quick 账号
  （`magpie login aws-quick`）。原生桥服务浏览器登录态；桌面本地凭据会话
  走文字约定通道。
- Node 22+ 用于跑测试和隔离代理。插件本体纯 ESM，没有 npm 依赖。

## 快速开始

```bash
magpie plugin add magpie-aws-quick-native   # 从 npm 安装；本地目录或 git URL 也行
magpie login aws-quick                      # 已用上游登录过就跳过
```

在 magpie 应用里也可以到**插件**页搜索 "Amazon Quick Native"。与上游并装时，
想显式指定、不靠加载顺序，就把 `aws-quick` 的 `prefer` 指到本插件的 spec。

## 批量导入账号

插件实现了 magpie 的「从文件导入账号…」（auth.import 钩子）：在服务商账号页一次选中一个或多个凭证 JSON，全部账号一趟注册完成，不用逐个手动登录。每个文件接受四种形态：

- camelCase 导出 JSON（email、accessToken、refreshToken、clientId、clientSecret、issuerUrl、wsHost、accountId、region 等）；
- 单条会话记录（tokens/client 形态）；
- 整份 oauth-sessions.json（{accounts:{…}}），其中每条记录都导入；
- 以上任意形态组成的 JSON 数组（如多账号 camelCase 导出 `[{email, accessToken, …}, …]`），每个元素都导入，坏元素单条失败。

每条凭证按登录同一标准真实校验：走一次真实 OIDC 刷新（同时轮换 refresh token 并补全账号资料），再按上游账号键落盘并配稳定 device_id。重导入已知账号就地更新，保留原 device_id 并优先用已存的（更新的）refresh token。坏文件单条失败、各带错误行，不影响其他账号；单次上限 100 个（宿主上限）。导入即生效，宿主自己保存账号，无需重启网关。

## 接入 Codex & Claude Code

### OpenAI Codex CLI

`~/.codex/config.toml`：

```toml
[model_providers.magpie]
name = "magpie gateway"
base_url = "http://127.0.0.1:3425/v1"
wire_api = "responses"
```

```bash
codex -c model_provider="magpie" -m aws-quick/smart
```

### Claude Code

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3425 \
ANTHROPIC_AUTH_TOKEN=magpie \
ANTHROPIC_MODEL=aws-quick/smart \
claude
```

两个客户端从此拿到的都是原生工具调用：读文件、改文件、跑 shell 命令，
在你机器上以真实的 Quick 设备工具调用执行。

## 配置

上游 `magpie-aws-quick` 0.1.21 的全部选项照旧可用。本插件新增：

| 开关 | 作用 |
|---|---|
| `nativeTools: false`（插件选项） | 关闭桥，全部请求走文字约定通道 |
| `AWS_QUICK_NATIVE=0`（环境变量） | 同上，从环境关闭 |
| `NATIVE_PRIME=0`（环境变量） | 跳过预加载回合，改由请求文本自带首步提示 |
| `NATIVE_DEBUG=1`（环境变量） | 桥的详细诊断输出 |

下列上游选项在原生通道上同样生效，名称与默认值不变：

| 选项 | 作用 |
|---|---|
| `streamContinuations`（默认 `1`） | 服务端在模型只输出了思考时中途掐断本轮（"Something went wrong" / `stream_truncated`），在同一线程上按已拿到的思考续写，最多这么多次；`0` 为关闭。正文或工具调用一旦发给客户端就不再续写 |
| `thinkOnlyStallMs`（默认 `240000`） | 续写次数用完后，思考时长达到该值的纯思考截断以不可重试的 `422 invalid_request_error` 失败；更短的仍是可重试的 `502` |
| `clipArchive: true`（默认关闭） | 新线程上，64 KB 帧装不下的早期轮次写入裁剪文件（上游的裁剪目录，可用 `MAGPIE_QUICK_CLIP_DIR` 覆盖），"N earlier message(s) omitted" 标记换成一段说明，写明文件路径和能读它的客户端工具。关闭时帧里只记丢掉的轮数。原生通道不使用 `clipArchiveUpload` |

桥日志（预加载结果、建立失败、注销失败）默认落 stderr，magpie 宿主把插件
stderr 接进网关日志；显式传入的 `log` 选项仍然优先。

## 测试

```bash
npm test    # node --test test/*.test.mjs （215 项，不需要真账号）
bun test    # 同一套用例在 bun 下跑
```

用例锁住的不变量：

- 按宿主真实加载方式（插件导出、auth.loader、返回的 fetch）加载本包，必须
  注册设备并以 native 响应 id 作答，文字约定兜底过不了这条。
- 发给厂商的任何请求（设备注册、socket URL、每一帧）不出现网关名字；线上
  surface 与 appVersion 等于 `lib/handler.mjs` 里的值，标识读取器跟随改动的常量。
- 同一账号上两台主机注册不同设备 id；同一主机重启复用同批 id；槽位等注销
  落定才复用（按序重放厂商侧注册表验证）。
- surfaceType / appVersion 选项到达每一帧；qbs 调用走注入的 `fetchImpl`，
  与上游一致。
- 设备消失的线程重绑到新设备并沿用同一 thread id；下一轮只发它自己的新
  消息，不带转写、不带第一步指令。还在等工具结果的线程则另开新线程。
- 工具集变化时用同一个 outpost id 就地重新注册设备，并在同一线程上重新
  加载 skill；只有还在等旧注册那次调用结果的线程才另开新线程。
- 失败的回合保留会话的线程供重试：下一次请求在同一线程上只发新消息。
- 同一个文件上的两个存储（两台宿主、两个账号、文字约定处理器）不会互相
  擦除条目，一方取走或丢掉的键不会被过期的副本复活。
- 被时间预算截断的重放只写最新的一段连续回合，接到当前请求为止；日志写明
  丢掉了多少条更早的回合。
- 旧线程只等工具结果时，新线程绝不因容量失败。
- 回合结束后的记账（会话条目、日志）抛错不影响已完成的回合也不泄漏设备；
  设备注册遇传输层错误重试；同桥建立加预加载串行，并发客户端互不污染
  已加载技能。

### 隔离代理

`serve-isolated.mjs` 在 8742 端口起独立代理，用私有会话副本，提供 Chat
Completions、Anthropic Messages（Claude Code）、Responses（Codex）三个端点，
完全不碰已安装插件和生产会话文件。

```bash
QUICK_SESSION_DIR=/path/to/copied-session-dir PORT=8742 node serve-isolated.mjs
```

| 环境变量 | 含义 |
|---|---|
| `QUICK_SESSION_DIR` | 存放会话副本 `oauth-sessions.json` 的目录 |
| `QUICK_ACCOUNT_KEY` | 用副本里哪个账号（缺省第一个） |
| `PORT` / `HOST` | 监听地址（缺省 `127.0.0.1:8742`） |
| `NATIVE=0` | 不带桥运行（只走文字约定通道） |
| `DUMP_DIR` | 把每个请求体写成 JSON 文件存到该目录 |

`probe-e2e.mjs` 对着这个代理跑脚本化代理循环：发真实工具规格、本地执行收到
的工具调用、送回结果。工具目录来自 `real-tools-core.mjs`。

### 真机验证

真实 Codex 与真实 Claude Code 打生产 magpie 网关跑通：读文件、改文件、
shell 命令都经原生客户端工具调用真实执行，含两客户端并发。网关调用记录里
这些回合的响应 id 带 native 前缀（`chatcmpl-native-…`）。

## 声明

个人用途的工程研究插件，与你自己的 Amazon Quick 账号做协议互通。与
Amazon/AWS 无隶属或背书关系。它使用与 Quick 桌面客户端相同的协议。那不是
公开 API，随时可能变化。请确保你的使用符合适用于你账号的 AWS 条款。按现状
提供，无担保（MIT）。

## 许可证

MIT。包含 [magpie-aws-quick](https://github.com/httpdone/magpie-aws-quick)
0.1.21 的代码（MIT），其版权声明保留在 LICENSE 中。

## 维护者

- **Lingion**：原生设备工具桥、协议翻译、隔离测试台
