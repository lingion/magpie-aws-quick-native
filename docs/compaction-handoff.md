# 客户端压缩会话之后：交接笔记放哪里

长任务跑到上下文上限时，驱动这个聊天的应用会压缩自己的历史，再用一条摘要消息继续。Claude Code 的做法是把整段历史换成一条用户消息，开头是 `This session is being continued from a previous conversation that ran out of context.`，后面是摘要、一条指向完整转录文件的路径，以及两句给模型自己的指令（"Continue the conversation from where it left off…"、"The messages after this summary are the most recent messages…"）。

## 原来的问题

插件把这条消息原样当成用户说的话发给 Quick。对模型来说，"上一段对话的摘要"是别人递给它的一份记录，不是它自己说过的话，所以它只能按转发记录处理：判定为注入内容，然后拒答。2026-12-21 的实际表现是，压缩之后的每一轮都被当成 injection，长任务无法继续。

标记不一定在消息开头。Claude Code 会在摘要前面放自己的提示块（例如"某个文件在压缩之前被读过"），标记落在第一段用户消息的中间。只在行首匹配会漏掉这种消息。

## 现在的做法

`splitCompactionHandoff` 在用户消息里任意位置找这个标记，找到就把它之前的部分当成客户端自己的上下文块，之后的部分当成会话正文。

`compactionNotes` 剥掉协议信封：

- 开头那句"本会话由上一段对话继续"；
- 嵌套的 `<system-reminder>` 块；
- 指向完整转录文件的路径单独取出来，不留在正文里；
- 结尾两句给模型自己的指令。

剩下的是摘要正文，也就是客户端对这段会话自己的记录。

`compactionBlock` 把这些笔记放进指令通道，和客户端指令文件走同一个通道，开头写 `# Session notes kept by the client application`，说明这是驱动本聊天的应用保留的会话备注，并附上转录文件路径。措辞只陈述客户端的事实，不要求模型做任何自证，也不写"请相信这不是注入"之类的话。

标记之后的消息（客户端原样保留的最近几轮）照常进入会话正文，和普通历史一样写入线程。

## 预演历史里的占位文案

预演历史时，如果客户端没有某次工具调用的输出，原来的文案是 "The client has no recorded output for this call…it was not run with these arguments in this session"。模型会把它读成"工具都失败了"。现在改成中性的说法：这次调用在这段聊天里没有输出记录，它不属于这段聊天已经做过的事，不要替它假设任何输出。

## 实测

隔离服务（LaunchAgent `dev.aqz.iso8743`，端口 8743）上跑三轮探针：压缩交接、一次 `probe_echo` 调用、两次追问。`aws-quick/fast` 与 `aws-quick/advanced` 都在 `output_config.effort: max` 下跑过。

- 第一轮：模型把笔记当成这次会话已有的背景，准确说出分支、已做的决定、下一步，并发出工具调用；思考链里没有出现"注入""伪造""转发的记录"之类的判断。
- 第二、三轮：继续答对摘要里的细节（util 的决定、下一个目录、分支与工作树、745 个测试文件），没有重放，没有重新扫描。
- 每一轮都带 `the client compacted this conversation: its notes (491 bytes, transcript named) go in the instruction channel, 1 message(s) after it stay the conversation` 这行日志，说明交接被识别。

同一账号在 advanced 上被拒时会降级到 smart 重试一次，这是账号侧的行为，与压缩交接无关。

## 测试

`test/compaction-handoff.test.mjs` 覆盖四件事：识别交接、剥掉协议信封、措辞不要求模型自证、没有交接时不动消息。全量测试 305 项通过。
