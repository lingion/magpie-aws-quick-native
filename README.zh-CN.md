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

## 收录情况

magpie 的插件页把本插件列在“非官方插件 · GitHub”下，并标注没有审阅过。实际经过如下：

- 2026 年 12 月 11 日，magpie 维护者审阅并测试了 0.1.3 版，随后将它收录进官方插件列表（[PR 2307](https://github.com/magpie-community/plugins/pull/2307)，审阅记录都在里面）。
- 2026 年 12 月 19 日，官方列表改为只收录自己维护的插件，81 个放在作者自己仓库里的插件一并移出，本插件是其中之一（[公告](https://github.com/magpie-community/plugins/issues/2727)）。

0.1.3 之后的版本没有经过 magpie 审阅。插件会使用你的 Amazon Quick 登录信息并经手你的请求，安装前可以先看源码。

## 这是什么？

Quick 的协议没有"调用方自己执行的工具"通道。上游
[magpie-aws-quick](https://github.com/httpdone/magpie-aws-quick)
插件把工具规格写进消息文本、再从回复里解析 JSON 约定。真实代理客户端
（任何一个都是，Codex 和 Claude Code 只是其中两个）用起来有两个问题：
Quick 把客户端指令文件（AGENTS.md / CLAUDE.md 以及各客户端自己的上下文块）
判成提示词注入然后拒绝；大工具目录之下文字约定不稳。

这里没有任何一处是给某一个客户端定制的。桥用的是 magpie 网关交给它的
OpenAI 协议格式，所以任何经网关以 Chat Completions、Responses 或
Anthropic Messages 接入的客户端都同样适用，桥从没见过的客户端也由同一套
规则覆盖。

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
        |  浏览器登录态 + 客户端工具     |  无工具 · 非直连会话 · 压缩请求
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
  不再把它们读成注入尝试。识别一个块看的是它自己的形状，不是一份客户端
  名单：Codex 的 `# AGENTS.md instructions` 加 `<INSTRUCTIONS>` 正文和
  `<environment_context>` 块、Claude Code 的 `<system-reminder>`，以及任何
  名字说明了自己是什么的成对标签（`<available_skills>`、
  `<user_instructions>`、`<project_context>`、`<runtime_context>`、
  `<mcp_servers>` 等）都按同一规则抬走。工具调用和工具结果块
  （`<tool_call>`、`<tool_result>`、`<invoke>` 等）属于对话，永远不抬。
  这就是它对一个插件写完之后才出现的客户端也成立的原因：新客户端的上下文
  块按标签名抬走，与用户用什么语言提问无关。
- 请求消息上的提醒块同样抬走。Claude Code 每轮都在用户消息前新注入一条
  提醒（hook 输出、再次附带的指令文件），用户的话排在它后面；
  提醒留在请求里，这一回合的正文就成了提醒，模型回答的是提醒而不是问题。
  夹在用户原话之后的提醒按块抬走，用户原话仍然是请求。只有一种提醒不抬：
  整条只含后台任务通知的提醒是对话里发生的事，留在原来的位置，改写成
  普通文字（见功能一览的「后台任务通知」一行）。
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
- 把客户端的思考等级传下去，并把模型的推理流回成 thinking 块。Claude Code 2.1.x
  把等级写在 `output_config.effort` 里（不发 `thinking` 字段，也不发 effort 头）；
  两处都不读，每一轮都跑服务端默认值，客户端拿不到任何推理。现在桥读这个字段，
  Anthropic 适配层把 `reasoning_content` 变成正文之前的 thinking 块，历史里的
  thinking 块也会作为推理回传，下一轮读到的是自己之前的推理，而不是被剥掉推理的历史。
- 客户端续会话时接着同一个线程。会话 id 从客户端请求头和 `metadata.user_id` 读，
  并且必须传到桥本身：隔离代理算出了 id 却没传，桥记成 `sid=none`，找不到可接续的
  线程，每轮都重放整段历史，而重放正是模型读成别人记录的那种东西。现在续接的
  Claude Code 会话落在 `continuation: exact=yes session=yes sid=hit`，模型能原样
  重复自己上一轮的答案。

### 从浏览器登录到本机工具

整条路分四段，每一段都是 Quick 侧真实存在的对象，不是提示词约定。

1. 浏览器登录。插件打开 `quick.aws.com/sn?qwSurface=desktop:...`，在本机
   `127.0.0.1:<端口>` 起回调监听，动态注册 PKCE 的 OIDC 公共客户端，用授权码
   换取 access、refresh 和 ID 令牌。保存的会话带租户地址、WebSocket 主机、
   执行者 ARN、持久设备 id 和令牌；之后靠 refresh token 静默续期。
2. 注册设备。桥用这个会话调 `putOutpost`，注册一个以会话命名的
   虚拟桌面（如 `QuickWay ABCDEF`），状态 `ONLINE`，能力里挂着客户端自己的
   工具，每个工具都有一个 `quickway__<哈希>_<名字>` 的 wire 名。
3. 建立通道。桥以这台设备的身份连上 Quick 的 WebSocket，发 `federate_status`
   和 `session_connect`，带上 outpost id 和线程 id，于是 Quick 那一侧的这个
   线程确实挂着一台会应答的设备。
4. 让模型调用工具。先发一个短预加载回合加载 `quickway` 技能，路由文本写明
   设备编号和每个客户端工具到 wire 名的映射，在线说明写明设备、电脑和 CLI 都
   已连接。模型发出 wire 名后，桥映射回客户端工具，客户端在本机执行，结果再
   经同一条 socket 送回去。

模型相信这套东西，靠的是第 2 到第 4 段的真实对象，而不是措辞：设备确实注册在
线，技能确实列出这些工具，socket 确实在传调用。那几句说明的作用是防止把一次
工具报错误判成机器离线。
### 功能一览

| 领域 | 提供什么 |
|---|---|
| 原生工具 | 客户端工具以真实的 Quick 设备工具调用执行，不走文字约定 |
| 指令抬升 | AGENTS.md / CLAUDE.md 与环境块走应用指令通道 |
| 上游代码 | 登录、账号、用量、线程复用、配额路由、兜底跑在复制来的 magpie-aws-quick 0.1.21 代码上 |
| 中性身份 | 设备名是 `QuickWay` 加会话标签；发给厂商的任何内容不出现网关名字 |
| 客户端标识 | appVersion 加载时读本仓库的 `lib/handler.mjs`；surfaceType 跟随工具真正所在的机器（macOS 报 `QUICK_WORK_DESKTOP_MAC`，Windows 报 `_WINDOWS`），客户端环境块写了平台时以它为准。Quick 没有 Linux 客户端，`_LINUX` 在握手就被拒（HTTP 401 Unsupported surface type，插件侧表现为 502），所以 Linux 报 `_WINDOWS`。固定报 Windows 会让 Mac 上的历史被模型判成环境不匹配 |
| 会话设备 | 一个窗口一台设备：主对话和每个子代理各有自己的设备（同时最多 5 台），以会话 id 命名（`...abcdef` 对应 `QuickWay ABCDEF`）。重新绑定、腾位和重启都不改变名称和 id。到达本会话连接的设备调用，不管写的是哪台设备，都在本会话自己的设备上执行；对不上任何工具的名字会立刻收到正确名称。同一安装的所有宿主共用一张租约表，两个宿主不会同时占一台设备；已退出宿主留下的设备会被清掉。被 magpie 换下来的旧宿主会在几秒内关掉空闲的和只在等工具结果的连接，把账号的 5 条连接让给新宿主；还在回答的那一轮先答完。关闭正在等工具结果的连接之前，以及宿主进程退出时，插件先让 Quick 停下那一轮，模型不会在没有结果的情况下接着写。宿主重启或连接断开时，插件在同一个请求里重新接回设备，最多试 90 秒，客户端只会觉得回答慢了一些。连接失败不会让请求改走没有设备的文字通道。90 秒内仍接不上时请求以 503 结束，内容没有发出去；登录被拒返回 401 或 403 |
| 子代理 | Codex 带着主对话历史派出的子代理，只收到设置信息和派给它的任务，不带那段历史。任务不足 200 个字符时，附上主对话的简短要点 |
| 图片 | 你贴的图和工具返回的图都从原生通道交给模型。大图先上传，最多等 60 秒，一次最多四张，每张不超过 3 MB，合计不超过 5 MB；没送到几张会在消息里写明。Antigravity 读图后只发来文件类型时，插件会从本机读取该文件（PNG、JPEG、GIF、WebP，不超过 3 MB）并交给模型 |
| 询问弹窗 | 回答末尾以 `<decision>` 块写出的选择题，会改成客户端自己的询问工具调用：`AskUserQuestion`（Claude Code）、`request_user_input`（Codex）、`ask`（OMP）、`ask_question`（Antigravity），参数按请求里带的 schema 生成。客户端没有这个工具，或者拒绝弹窗时（子代理、无界面运行、Codex 桌面版的非计划模式），选择题显示为编号列表 |
| 并发 | 同桥建立串行；放弃的线程立刻释放设备 |
| 线程复用 | 以回答正常结束的线程保持打开，下一次请求只发新消息就接着聊。历史存在 Quick 服务端，模型读到的是自己这个会话的上下文，不是粘进来的一段记录。服务端不会一直保留：线程闲置很多个小时之后，回答起来就像对话刚刚开始。所以闲置超过四小时四十五分钟（285 分钟）的线程，插件不再续接（原生通道和文字通道都一样），改用客户端发来的历史开一个新线程。线程按内容链、客户端会话 id、或它刚给出的那条回复找回；宿主重启、设备消失（重绑到新设备）、客户端改写自己的历史之后都还能接上 |
| 线程连续 | 线程存储是宿主和账号共用的一个文件：各实例读时合并、写时也合并，一个实例不会再擦掉另一个实例的条目、让会话中途丢线程。失败的回合会把线程放回去，供重试用 |
| 会话中途换号 | 网关会在原账号休息、额度用尽或失败时把会话挪到另一个账号，而 Quick 的线程只属于开线程那个账号的租户。会话条目同时存一份所有账号共用的键，下一次请求能找回它、看出线程在哪个账号上。那个账号还能用，请求就转给它，在原线程里接着做；它接不了时，这段对话才作为本账号自己的线程接着写：新线程开头先收到此前对话的工作记录（见“历史重放”）。已在两个不同租户的账号之间实测过两轮会话 |
| 工具集变化 | 会话中途客户端工具表变了（MCP 服务器接上、子代理带更少的工具），用同一个 outpost id 就地重新注册设备，并在同一线程上重新加载 skill，历史不重放。工具表变多时（例如工具搜索把延后加载的工具放进来），工具结果旁边的说明逐行列出每个新工具：`- <客户端显示的名字>: <这台设备上的可调用名>`，最多 20 个，超出的写明还有多少个 |
| 插件未加载 | 登记给 magpie 的提供方信息不带地址，地址只随插件自己的 fetch 一起交出。插件宿主起来时没带上插件，magpie 在本机回 502 `AWS Quick: AWS Quick's plugin says nowhere to send its requests`，对话不会发往任何地方 |
| 历史重放 | 确实必须新开线程时，预热回合之后用一条消息交接整段对话：一份工作记录（用户的要求、模型的回答、工具的结果），后面接最新的用户消息；如果这条消息已经跑过工具，就请模型接着做。开头那条和最新的内容会保留，帧里放不下的从中间省略，并写明省略了几条 |
| 长指令 | 客户端系统文本超出帧预算时按段落取舍，段落按标题和标签划分。先缩最长的段：列表里每个长条目留开头，长段文字留开头和结尾，缩短处写明省了多少字节。原生通道上、请求带工具时：说明里还写段号，指令开头有一句话按段号和标题点出哪些段被缩短，模型可以用工具 `read_omitted_instructions` 把任何一段完整读回，这个工具由插件自己应答，每页不超过 16 KB，不在你的机器上执行任何东西。段落多到每段留不下 700 字节时，最长的几段只留标题和这句说明，连标题都放不下才从中间截断。没有读回工具时，以及在文字约定通道上，每段留不下 700 字节就从中间截断。抬升的指令文件（AGENTS.md / CLAUDE.md）在自己的份额里按同样的办法处理：至少占一半预算，后面的规则用不完的也归它，但不超过 32 KB |
| 后台任务通知 | Claude Code 用一条只含提醒的消息报告子代理或后台任务结束。这条通知留在对话里原来的位置，写成 `Result of background task <任务号> (<状态>):` 加摘要和结果，不抬进指令通道。原生通道上，通知和工具结果一起到达时，等着结果的那一轮先拿到结果，通知随后作为单独一轮发出 |
| 中途插话 | 原生通道上，模型还在干活时用户发来新消息，插件等正在进行的那一轮结束（最多 90 秒），再把新消息作为新一轮发出。Claude Code 包装里点名客户端的那一句不发给上游 |
| 用量上限 | Quick 回 "You've reached your usage limit" 或上游报额度错误时返回 429 `rate_limit_error`；该账号冷却到用量窗口重置，网关立刻换下一个账号。文案写明是哪个桶先耗尽：`(session window)` 或 `(monthly allowance)`。同一账号目录下的账号共用一份额度记录：两个不同账号在两分钟内因额度被拒，就并行查完其余账号的用量，用完的立即返回 429 和恢复时间，还有额度的照常接请求；查询失败不算用完。记录存在 `quota-windows.json`，宿主重启后沿用 |
| 登录被拒 | 被身份服务拒绝的登录记在会话文件旁边的 `refused-sign-ins.json`，重启后不再逐个重试；键是哈希，不含令牌和账号名，重新登录后立即可用。服务方以 403 `not authorized to perform` 回绝的登录先歇半小时，每次翻倍，最多十二小时。其余账号的额度也用完时，401 和 403 的报错开头写明用完的账号数和最早的恢复时间 |
| 连接数已满 | 账号的 Quick 连接已占满（`Too many active connections`）时，等待重试两次，仍然占满就返回 429，由网关换下一个账号 |
| 内容审核 | 原生通道：Quick 回 "did not pass our automated check" 时返回 400 `content_filter`；不重发，也不换号。文字约定通道：回复只有这句审核提示时返回 400 `content_filter`（`invalid_request_error`），不再当 200 回复；流头已发出时，以 `content_filter` 错误事件结束流；被拦的回合不会在新线程上重发 |
| 离线声明 | 路由说明写明本会话的设备名和工具的准确前缀，声明设备已连接并在工作，禁止说离线，并写明对话里更早的设备状态已经过期。重启后补交工具结果时，消息里写明：从那些调用到这些结果之间写下的内容没有依据结果，最终报告以结果为准。把已连接的设备说成离线、改到云端工作区去做的回合，或 Quick 报 `no connector id` 后没有调用任何工具就结束的回合，先在原线程上修复：用同一个 id 重新注册设备，并告诉模型准确的名称；仍然失败才换新线程重来（一次）。思考里出现这个报错后，45 秒内没有调用工具也会触发修复；思考里提到这个报错随后调用了工具，算作恢复，原样交付 |
| 流截断 | 只有思考时被掐断的回合在同一线程续写一次；思考满 4 分钟仍被掐断则返回 422，客户端不会重试 |
| 套餐不含 advanced | 原生通道：advanced 回合被回 "Something went wrong" 时，换新线程按 smart 重试一次；smart 能用，这个账号之后一律按 smart 发，两条通道共用这个结论，重启后也有效（存在会话记录旁边的 `advanced-refused.json`）。满 6 小时后，由下一个新会话再试一次 advanced，进行中的会话继续用 smart。以前用 advanced 答过的账号，要隔至少 10 分钟再次被拒、中间没有成功过，才会改用 smart。smart 重试碰到用量上限照样返回 429 |
| 关闭开关 | `nativeTools: false` 或 `AWS_QUICK_NATIVE=0`；不装本插件时，可改用上游 magpie-aws-quick |

## 接入方式

- 提供方 id 仍是 `aws-quick`。上游插件登录的账号直接用（会话存储和账号键
  相同），不需要第二次登录。
- 两个插件声明同一个提供方 id 时宿主只跑一个：后加载的赢，或者用户在
  plugins.json 的 `prefer` 里指定。与上游并装时，两者共用 `aws-quick`，
  按这条规则选一个。也可以不装本插件，直接用上游。
- 无工具、`tool_choice: none`、非直连会话和压缩摘要的请求，交给
  `lib/handler.mjs` 的文字约定处理器（本仓库自带的副本）。桥建立失败不会转到那里。

## 面向厂商的身份

- 发给 Amazon 的任何内容都不出现网关名字。设备用中性名称注册
  （`QuickWay` 加客户端会话 id 的末尾几位，id 是单词时用哈希），路由文本只引用这个名称
  和设备 id。
- 客户端标识在加载时从本仓库的 `lib/handler.mjs` 读取，surface 跟随工具
  真正所在的机器：macOS 报 `QUICK_WORK_DESKTOP_MAC`，Windows 报
  `_WINDOWS`，客户端环境块写了平台时以它为准。Quick 没有 Linux 客户端，
  `_LINUX` 会以 401 Unsupported surface type 被拒（插件侧是 502），
  所以 Linux 报 `_WINDOWS`。本桥和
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
│   ├── ask.mjs         # 把 <decision> 块换成客户端自己的询问弹窗
│   ├── sessions.mjs    # 线程存储：宿主共用一个文件，读时合并、写时也合并
│   ├── device-binding.mjs  # 会话对应哪台设备
│   ├── device-lease.mjs  # 跨宿主设备租约
│   ├── anthropic.mjs   # Anthropic Messages 与 Chat Completions 互译
│   └── responses.mjs   # OpenAI Responses 与 Chat Completions 互译
├── serve-isolated.mjs  # 独立测试代理（三端点，私有会话副本）
├── probe-e2e.mjs       # 打隔离代理的脚本化代理循环探针
├── real-tools-core.mjs # 探针用的真实客户端工具目录
├── test/               # 164 个文件、1400 项 node --test 回归用例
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

插件实现了 magpie 的「从文件导入账号…」（auth.import 钩子）：在服务商账号页一次选中一个或多个凭证 JSON，全部账号一趟注册完成，不用逐个手动登录。每个文件接受这些形态：

- camelCase 导出 JSON（email、accessToken、refreshToken、clientId、clientSecret、issuerUrl、wsHost、accountId、region 等）；
- 以 apiKey 携带登录态的导出行（`"apiKey": "oauth:<base64>"`，旁边只有 email/accountId/region/password 之类标签），插件解码其中的 camelCase 凭证再导入；整份文件只有一个 `oauth:…` 密钥、没有 JSON 外壳也行；
- 单条会话记录（tokens/client 形态）；
- 整份 oauth-sessions.json（{accounts:{…}}），其中每条记录都导入；
- 以上任意形态组成的 JSON 数组（如多账号 camelCase 导出 `[{email, accessToken, …}, …]`），每个元素都导入，坏元素单条失败。

每条凭证按登录同一标准真实校验：走一次真实 OIDC 刷新（同时轮换 refresh token 并补全账号资料），再按上游账号键落盘并配稳定 device_id。重导入已知账号就地更新，保留原 device_id 并优先用已存的（更新的）refresh token。坏文件单条失败、各带错误行，不影响其他账号；单次上限 100 个（宿主上限）。导入即生效，宿主自己保存账号，无需重启网关。

## 接入任意客户端

本插件服务所有打到 magpie 网关上的客户端：网关说的是同样三种协议格式，
桥三种都接。选你用的那个客户端即可，唯一的要求是它指向网关
（`http://127.0.0.1:3425/v1`，令牌随意）并且会调用函数（工具）。已经
通过生产网关实测：OpenAI Codex CLI、Claude Code、OMP。会发送自己上下文块
的客户端（每个代理都会）由上面那条标签名规则覆盖；如果某个新客户端的块
没被抬走，日志里的 `[native] … lifted=<字节数>` 会显示到桥的内容，把那个
块的标签加进规则即可。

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

### OMP

```bash
omp -p --auto-approve --cwd . --model magpie/aws-quick/smart "…"
```

OMP 会发自己的 `<available_skills>` 和 `<user_instructions>` 块，两个都按
标签名规则抬走。

### 其他任何 OpenAI 兼容客户端

把它指向 `http://127.0.0.1:3425/v1`，模型用 `aws-quick/smart`（或
`aws-quick/fast`、`balanced`、`advanced`），令牌用网关接受的任意值即可。
桥只要求请求带函数工具；没有工具或不是直连会话的请求原样交给
文字通道。

### Antigravity

Antigravity 的请求经网关到达本插件，回答和工具调用都正常返回；单独的 CLI 从自己的状态里读自定义模型目录，
令牌上限为空时会停在 `maxMessageTokens must be positive, got 0`，需要在它的目录里补上这个值。

这些客户端拿到的都是原生工具调用：读文件、改文件、跑 shell 命令，
在你机器上以真实的 Quick 设备工具调用执行。

## 配置

上游 `magpie-aws-quick` 0.1.21 的全部选项照旧可用。本插件新增：

| 开关 | 作用 |
|---|---|
| `nativeTools: false`（插件选项） | 关闭桥，全部请求走文字约定通道 |
| `AWS_QUICK_NATIVE=0`（环境变量） | 同上，从环境关闭 |
| `NATIVE_PRIME=0`（环境变量） | 跳过预加载回合，改由请求文本自带首步提示 |
| `AWS_QUICK_LOCAL_IMAGES=0`（环境变量） | 客户端的工具结果只提到图片却没带上时，不从本机磁盘读取那张图片 |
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
npm test    # node --test test/*.test.mjs （1400 项，不需要真账号）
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
- 一帧装不下的对话保留开头那条和最新的一段连续内容，接到当前请求为止；
  文本里写明中间省略了多少条。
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
