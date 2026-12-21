# 单帧预算：64KB 里放什么，先放什么

Quick 的 `user_message` 整帧上限 64KB（`UPSTREAM_TEXT_LIMIT` 取 60KB 留余量），帧是 JSON，所以每一段文字在帧里的体积是它 JSON 转义之后的字节数，不是原始字节数。引号、反斜杠各占两个字节，一个汉字三个字节，一个 emoji 六个字节。

## 先放什么

指令通道由 `setInstructions` 拼进 `custom_prompt`。当指令超预算时，中部被裁掉，头尾保留。头部分（`head`）先放、不被裁：

- 原生通道：客户端上下文块加上 `ONLINE_NOTE`（设备在线约束）。
- 文本约定通道：`OFFLINE_GUARD`，放在最前。

这条约束一旦能被裁到，就不是约束。2026-12-21 的实测里，文本约定通道把约束放在工具清单后面，长任务的工具清单把它挤出了帧，模型在中途回答"I'm AWS Quick, and in this chat session I don't have a connection to your Mac"，并声称自己没有 Bash 工具。同一轮日志里写着"系统提示词末尾裁掉约 0.7KB"。

## 预算怎么算

- 预算等于上限减去当前帧的字节数（此时 `custom_prompt` 还只有调用上下文）。
- 头部整块保留（客户端上下文块最多占一半，保证客户端自己的基础规则也有位置）。
- 剩下的正文用 `capMiddle` 裁，保留头尾。
- 所有裁剪的度量都用 `escapedBytes`，即 JSON 转义后的字节数。用原始字节算时，一段 61KB 的提示词在帧里是 65KB，Quick 直接拒收。

## 回合正文

`frameTextRoomAfter` 在指令已经放好之后量出回合正文还能占多少，然后 `sendUser` 反复裁剪并重新测量，直到帧真的不超限。

这里曾经有两处错：

- 路由块已经在 `custom_prompt` 里，又作为 `routing` 再扣一次，正文被多扣了 28KB，一段 20KB 的技能正文到模型手里只剩 4KB。
- 裁剪后不再复测，裁掉的标记和转义后的字节仍可能让帧超限。

现在每次裁剪后都会记一行 `[native][frame]`，写明帧是否保留在线约束（`guard=true`）和正文预算；如果裁剪后仍超限，会记 `over the limit after the cut`。这两个标记是判断"长任务突然不认设备"是否复发的直接依据。
