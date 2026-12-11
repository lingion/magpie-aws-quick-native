# magpie-aws-quick-native

独立的 magpie 插件：让 Amazon Quick 在浏览器登录态下原生调用客户端工具。它以依赖方式建立在已发布的 magpie-aws-quick 包之上：登录、账号、用量、文字约定兜底全部沿用上游；本项目只维护原生桥，上游更新覆盖不到它。

## 为什么

Quick 的协议没有"调用方自己执行的工具"通道。上游插件把工具规格写进消息文本、再从回复里解析 JSON 约定。真实代理客户端（Codex、Claude Code）用起来有两个问题：Quick 把客户端指令文件判成提示词注入然后拒绝；大工具目录之下文字约定不稳。

桥的做法：注册一个虚拟 QuickWay 设备，设备工具就是客户端的 OpenAI 工具，以该设备身份连 socket，让 Quick 原生调用。客户端指令文件和环境块抬进应用指令通道；每个新线程先用一个短预加载回合加载设备技能，再发用户原话；工作目录写进每个回合文本；工具名映射压进帧预算。

预加载回合是一次真实的模型回合：不管你用什么语言提问，每个新线程都要为它花一次配额（指令是中文短句，回复被丢弃）。设环境变量 NATIVE_PRIME=0 可跳过，改由请求回合文本自带首步提示，同样可用，只是加载技能的决定留给请求回合自己。

## 面向厂商的身份

- 发给 Amazon 的任何内容都不出现网关名字。设备用中性名称注册（QuickWay Client 1 到 QuickWay Client 4），路由文本只引用这个名称和设备 id。
- 客户端标识（surfaceType / appVersion）在加载时从已安装上游插件的源码读取，同一 OAuth 会话上本桥与锁定版本的上游依赖呈现同一个桌面客户端。依赖锁死精确版本，本包升级该依赖时标识随之更新，两条路径始终用同一份副本。上游的 surfaceType / appVersion 选项在这里同样生效。
- 设备 id 按主机加槽位确定性生成（至多四个），种子含会话存储里每主机随机的 device_id：同一账号上的两台主机绝不会算出相同 id。putOutpost 按 id 覆盖写入，网关重启后重新注册同一批设备，不在账号上累积新注册；槽位要等注销落定后才复用。

## 接入方式

- 提供方 id 仍是 aws-quick，上游登录的账号直接用，不需要第二次登录。
- 插件运行上游自己的 loader，包住它返回的 fetch。带客户端工具的浏览器登录态请求走桥；其余（带图片、无工具、非直连会话、桥建立失败）原样交给上游。
- 两个插件声明同一个提供方 id 时宿主只跑一个：后加载的赢，或者用户在 plugins.json 的 prefer 里指定。移除本插件即把服务交还原版上游，不留痕迹。

## 可靠性

回归测试 npm test 共 46 项（bun test 同样全绿）：按宿主真实加载方式（插件导出、auth.loader、返回的 fetch）走一遍必须注册设备并以 native 响应 id 作答，文字约定兜底过不了这条；发给厂商的任何请求（设备注册、socket URL、每一帧）都不出现网关名字；线上 surface 与 appVersion 等于锁定上游的值，标识读取器跟随改动的常量；同一账号上两台主机注册不同设备 id，同一主机重启复用同批 id，槽位等注销落定才复用（按序重放厂商侧注册表验证）；surfaceType / appVersion 选项到达每一帧；qbs 调用走注入的 fetchImpl；放弃线程立刻释放设备；容量满时优先驱逐只等工具结果的旧线程；回合结束后的记账抛错不影响已完成的回合也不泄漏设备；设备注册遇传输层错误重试；同桥设备注册加预加载串行，并发客户端互不污染技能。

已用真实 Codex 与真实 Claude Code 端到端验证（通过客户端工具真实读写文件），含两客户端并发。

## 安装（magpie）

把包加进 magpie 插件目录（路径或 tarball），重启网关。选项 nativeTools: false 或环境变量 AWS_QUICK_NATIVE=0 关闭桥、全部走上游。

## 隔离测试

serve-isolated.mjs 在 8742 端口起独立代理，用私有会话副本（QUICK_SESSION_DIR），提供 Chat Completions、Anthropic Messages（Claude Code）、Responses（Codex）三个端点，完全不碰已安装插件和生产会话文件。

```
QUICK_SESSION_DIR=/path/to/copied-session-dir PORT=8742 node serve-isolated.mjs
```

## 许可

MIT，上游依赖同为 MIT。