// Bridge faults on the native device-tool path.
//
// Quick answers a tool call with an error when the loaded skill and the device
// a thread is bound to disagree: the skill was built before this device
// registered, or it aggregates several QuickWay devices of the account and the
// model calls another conversation's tool. The text of such an error ("... has
// no connector id") is all the model sees, and it then reports the user's
// computer, the CLI or the tools as offline and stops working (seen four times
// on 2026-12-17/18, once quoted in the user's own report).
//
// The bridge is up whenever this plugin is answering, so such a report is never
// a fact about the user's machine. The gate below catches it at the head of a
// turn, before anything but reasoning has reached the client, so that the
// caller can start the request over on a fresh device instead of delivering it.

export class BridgeFaultError extends Error {
  constructor(message = 'the device bridge reported a fault') {
    super(message)
    this.name = 'BridgeFaultError'
    this.kind = 'bridge-fault'
  }
}

// What Quick answers for a call on a tool the thread's device does not carry,
// and the same fault one step earlier: the loaded skill does not carry the
// device's tools at all. A registration that raced another one left the skill
// holding only web_search, and the model then said the `quickway` skill does
// not exist and asked the user to paste the file (2026-12-19, live Claude Code
// session: priming reported the skill loaded, the request turn called no tool,
// and the answer said the skill was missing and the device unconfirmed).
// Neither is a fact about the user's machine: a fresh device and a fresh
// priming turn load the skill again.
const SIGNATURE = /\bno connector[ _-]?id\b|(?:没有|缺少|缺失|没|无)\s*connector[ _-]?id|(?:no|missing|unknown|nonexistent)\s+(?:skill|tool set)\b[^.!?\n]{0,40}\b(?:quickway|named|called|available)|(?:quickway|技能|skill)[^。！？!?\n]{0,24}(?:不存在|没有找到|找不到|未被加载|未加载|没有加载|不可用|未提供)|(?:不存在|没有找到|找不到|没有)\s*(?:名为|叫)\s*[\s"'`]*quickway/i

// The same fault said the other way round: the model looks through the skill
// list it was given, does not find the device skill in it, and reports that
// (live 2026-10-20, OMP: "quickway is not in my actual <available_skills>
// list", followed by a refusal to call any device tool). A registration that
// raced another one leaves the skill without this device's tools, so the
// report is the bridge's fault and a fresh device loads it again; it is never
// a fact about the user's machine.
const SKILL_NOT_LISTED = new RegExp([
  String.raw`\bquickway\b[^.!?\n]{0,60}\b(?:is\s+not|isn['’]t|was\s+not|not)\b[^.!?\n]{0,20}\b(?:in|listed|present|available|part\s+of)\b`,
  String.raw`\b(?:not|isn['’]t|no)\b[^.!?\n]{0,20}\b(?:quickway|device\s+skill)\b[^.!?\n]{0,40}\b(?:listed|available|present|offered|in\s+(?:my|the)\s+(?:skill|tool))`,
  String.raw`\b(?:quickway|device\s+skill|quickway\s+skill)\b[^.!?\n]{0,60}\b(?:is\s+not\s+(?:listed|available|present|offered)|isn['’]t\s+(?:listed|available|present|offered)|absent|missing|not\s+among|not\s+in\s+(?:my|the)\s+(?:skill|tool))`,
].join('|'), 'i')

/** The model saying the device skill is absent from the list it was handed. */
export function reportsSkillMissing(text) {
  const s = String(text ?? '')
  if (!/quickway/i.test(s) && !/device\s+skill/i.test(s)) return false
  return SKILL_NOT_LISTED.test(s) || /\bquickway\b[^.!?\n]{0,80}\b(?:not\s+(?:in|among|listed|available)|absent|missing)\b/i.test(s)
}

// A signature the model quotes only to dismiss it ("but that does not mean the
// device is offline", "报 no connector id 是因为名字不对，设备是在线的") is a
// correct reading of the error, not a fault. The model used to be restarted
// (and its answer thrown away) for saying exactly the right thing, which the
// user saw as the request being rerun over and over. Suppress the signature
// when the same sentence or the next one negates it.
const SIGNATURE_NEGATED = [
  /connector[ _-]?id[^。！？!?\n]{0,40}(?:不代表|不等于|并不意味着|并不是|不是|并不|而非|而不是|只是名字|名字不对|名字不符|名字有问题)/i,
  /\bconnector[ _-]?id\b[^.!?\n]{0,40}\b(?:not|isn'?t|doesn'?t|does not|no longer|never)\b[^.!?\n]{0,24}\b(?:mean|offline|disconnect|unavailable|reachable)\b/i,
  /(?:不代表|不等于|并不意味着|并不|不是)[^。！？!?\n]{0,12}(?:设备|电脑|机器|CLI|工具)[^。！？!?\n]{0,8}(?:离线|断开|不在线|未连接)/i,
  // The same dismissal for a skill report: the model restating the fault to
  // say it is not one ("这个技能不存在并不代表设备离线") is a correct reading.
  /(?:不存在|找不到|没有|未加载)[^。！？!?\n]{0,20}(?:不代表|不等于|并不意味着|并不|不是)[^。！？!?\n]{0,16}(?:设备|电脑|机器|CLI|工具|离线|断开)/i,
  /\b(?:no|missing|unknown)\s+(?:skill|tool set)\b[^.!?\n]{0,40}\b(?:does not|doesn'?t|is not|isn'?t|never)\b[^.!?\n]{0,24}\b(?:mean|imply)\b/i,
]

// Only the model speaking about its own tool access counts. The same words are
// ordinary answers when they describe the user's phone, a network, a cloud
// service or a program's output, and taking one for a fault runs the request a
// second time (tools included). So a claim has to carry a sign that it is about
// this session: the Quick app itself, no device attached to the session, or
// the model saying that it cannot work because of it. A bare claim counts only
// when it is the whole answer.

// Subjects stay narrow on purpose: a bare "客户端" or "终端" is as likely to be
// the user's own code as the machine this chat runs on.
const ZH_SUBJECT = '(?:设备工具|客户端工具|本地工具|设备|电脑|计算机|QuickWay|Quickway|CLI(?:\\s*工具)?|Quick\\s*应用|Quick\\s*桌面端?)'
const ZH_STATE = '(?:不在线|已离线|离线|掉线|未连接|没有连接|没连上|连不上|无法连接|断开了?|断连|失去连接|失联|未上线|没有上线|不可达|(?<![A-Za-z_-])OFFLINE(?![A-Za-z_]))(?!时|的时候|模式)'
// Between subject and state there is no negation, so "设备并没有离线" is not a claim.
const ZH_GAP = '(?:(?![不没未别勿非无]|并非)[^。！？!?\\n]){0,14}'
const EN_SUBJECT = '(?:device tools?|client tools?|client device|device|computer|machine|laptop|cli(?: tools?)?|outpost|quickway(?: device)?|quick app)'
const EN_STATE = '(?:offline|disconnected|not connected|not online|unreachable|not reachable|unavailable|lost (?:its )?connection)'
// Only linking words may stand between subject and state: "the computer vision
// service is unavailable" is not about the computer. A status read from a
// listing is linked with "shown as" and the like.
const EN_LINK = '(?:\\s+(?:is|are|was|appears?|seems?|looks?|has|have|had|went|gone|remains?|still|currently|now|also|apparently|to|be|been|status|state|as|listed|shown|showing|shows|marked|reported|reports)){0,5}'

// The user's subject and its state: a claim only together with the model's own
// inability, or as the whole answer.
const STATE_CLAIMS = [
  new RegExp(`${ZH_SUBJECT}${ZH_GAP}${ZH_STATE}`, 'i'),
  new RegExp(`\\b(?:your|the|this|my)\\s+${EN_SUBJECT}${EN_LINK}\\s+${EN_STATE}\\b`, 'i'),
]

const CANNOT = [
  /\bI(?:\s+(?:can(?:'|’)?t|cannot|can not|could ?n(?:'|’)?t|could not|am unable to|was unable to|am not able to|won(?:'|’)?t be able to|have no way to)|(?:'|’)m (?:unable|not able) to)\s+(?:\w+\s+){0,2}?(?:run|execute|read|write|access|reach|connect|use|call|open|list|create|modify|edit|inspect|check|verify|confirm|save|store|copy|do)\b/i,
  /我(?:这边|现在|暂时|目前|也|就)?(?:无法|没法|没办法|没能|不能|无从)[^。！？!?\n]{0,10}(?:执行|读取|运行|访问|写入|操作|调用|使用|查看|创建|修改|连接|打开|核对|核实|校验|验证|保存|复制|拷贝|写)/,
  // Doing the work elsewhere, or putting it off, because of that state: Quick's
  // own file tools write to its cloud workspace, never to the user's folder.
  /(?:写|存|保存|放|生成)(?:到|在|进|入)[^。！？!?\n]{0,12}(?:会话|云端|云上|Quick)[^。！？!?\n]{0,6}(?:工作区|工作空间)/i,
  /(?:等|待)[^。！？!?\n]{0,4}(?:设备|电脑)[^。！？!?\n]{0,6}(?:恢复|上线|在线|连上|重连|重新连接)/,
  /\b(?:write|save|put|store|keep|leave)\b[^.!?\n]{0,60}\b(?:session|cloud|quick(?:['’]s)?)\s+workspace\b/i,
  /\b(?:once|when|until|after)\s+(?:your|the)\s+(?:device|computer|machine)\b[^.!?\n]{0,20}\b(?:back|reconnects?|online|available|returns)\b/i,
]

const BARE_CLAIMS = [
  new RegExp(`^(?:(?:sorry|unfortunately),?\\s*)?(?:your|the)\\s+${EN_SUBJECT}${EN_LINK}\\s+${EN_STATE}(?:\\s+right now)?[.!]?$`, 'i'),
  new RegExp(`^(?:抱歉[，,]\\s*)?(?:你的|您的)?${ZH_SUBJECT}(?:现在|目前|已经|似乎|好像)?${ZH_STATE}[。！!]?$`, 'i'),
]

// Claims that are about this session on their face.
const CLAIMS = [
  // Disconnected from Quick itself.
  /(?:电脑|设备|机器)[^。！？!?\n]{0,6}(?:和|与)\s*Quick\s*(?:断开|断连|失联|连不上)/i,
  new RegExp(`\\b(?:your|the)\\s+${EN_SUBJECT}${EN_LINK}\\s+(?:disconnected|offline|not connected)\\s+(?:from|to)\\s+(?:amazon |aws )?quick\\b`, 'i'),
  // Asking the user to open or reconnect the Quick app, and nothing further in
  // it: "打开 Quick 应用里的设置页" is a direction inside the application.
  /(?:请|需要|麻烦|先)[^。！？!?\n]{0,10}(?:打开|启动|重新打开|重新连接|重连|重启)[^。！？!?\n]{0,6}\bQuick\s*(?:应用|App|桌面端|桌面|客户端)(?=\s*(?:$|[。！？!?]|后?[，,]?\s*(?:然后)?(?:再试|重试|再继续|继续|重新连接)))/i,
  /\b(?:open|launch|restart|reopen|reconnect)\s+(?:the\s+|your\s+)?(?:amazon |aws )?quick (?:app|desktop(?: app)?)(?=\s*(?:$|[.!?]|,?\s*(?:and|then)\s+(?:then\s+)?(?:reconnect|try|retry|sign in|ask)\b))/i,
  // The model has no device, or cannot reach it.
  /\bI\s+(?:can(?:'|’)?t|cannot|am unable to|could not|couldn(?:'|’)?t)\s+(?:reach|connect to|access)\s+(?:your (?:computer|machine|device)|the (?:device|client))\b(?!['’]s)/i,
  /\bI\s+(?:(?:don(?:'|’)?t|do not|haven(?:'|’)?t|have not)\s+(?:have|got)\s+(?:a|any)|have no)\s+(?:connected|attached|available)\s+(?:device|client|computer|machine|tools?)\b/i,
  /\b(?:no|not any|without any)\s+(?:connected|attached|available|online)\s+(?:devices?|clients?|computers?|machines?|tools?)\b[^.!?\n]{0,40}\b(?:in|for|on)\s+(?:this|the current)\s+(?:account|session|conversation|request)\b/i,
  /(?:^|我[^。！？!?\n]{0,8}|(?:本次|当前|这次|这个)(?:轮)?(?:会话|对话)(?:里|中)?)\s*没有(?:任何)?(?:已)?(?:连接|接入|挂载|绑定|在线)(?:到|的|任何)?(?:设备工具|设备|客户端|电脑|机器)(?=\s*(?:$|[，,。！!；;]))/,
  /(?:本次|当前|这次|这个|这一?)\s*(?:轮|次)?\s*(?:会话|对话)\s*(?:里|中)?[^。！？!?\n]{0,10}(?:没有|缺少|不存在|未连接|未接入|并无)[^。！？!?\n]{0,8}(?:设备|客户端|工具|电脑|机器)/,
]

// Words that place the claim somewhere else than on this session's device.
const ELSEWHERE = /\b(?:adb|phone|android|iphone|ipad|emulator|simulator|usb|vpn|wi-?fi|bluetooth|printer|router|server|console|region)\b|手机|平板|模拟器|打印机|路由器|蓝牙|服务器|数据线|插线/i

// A claim made after this much text is part of an answer, not its opening.
const OPENING = 240

// A claim can also be negated from in front of it: "那不代表设备离线" carries
// the subject and the state of a claim, and the claim regexes above (which
// only look between subject and state) cannot see the "不代表" ahead of the
// subject. Split into sentences and drop a sentence whose claim is negated
// there. The negation must sit within a short run ahead of the subject.
const CLAIM_NEGATED_BEFORE = [
  /(?:不代表|不等于|并不意味着|并不表示|不能说明|不能说明|不能说|并不是|并不是说|而非|而不是|绝非)[^。！？!?\n]{0,16}$/i,
  /\b(?:does not|doesn'?t|did not|didn'?t|is not|isn'?t|was not|wasn'?t|never)\s+(?:mean|say|imply|indicate)\b[^.!?\n]{0,24}$/i,
]
const SENTENCE_END = /(?<=[。！？!?])|(?<=\.)(?=\s)|\n+/

/** The error text Quick returns for a call on a tool this device does not carry. */
export const hasFaultSignature = (text) => {
  const s = String(text ?? '')
  return SIGNATURE.test(s) && !SIGNATURE_NEGATED.some((re) => re.test(s))
}

function claimIn(sentence, patterns) {
  return patterns.some((re) => {
    const m = re.exec(sentence)
    return m && !CLAIM_NEGATED_BEFORE.some((n) => n.test(sentence.slice(0, m.index)))
  })
}

/** Whether the opening of the text reports this session's own device as gone. */
function claimsOwnOutage(text, partial) {
  // What the answer quotes is somebody else's words, except the bare status
  // word a model puts in quotes or code marks.
  const s = text.replace(/[`"“「](offline|离线)[`"”」]/gi, ' $1 ').replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”\n]*”|"[^"\n]*"|「[^」\n]*」/g, ' … ').trim()
  const sentences = s.split(SENTENCE_END).map((x) => x.trim()).filter(Boolean)
  // While the turn is running the last sentence may still go on.
  if (partial && !/[。！？!?.\n]\s*$/.test(text)) sentences.pop()
  const opening = []
  let length = 0
  for (const sentence of sentences) {
    if (length >= OPENING) break
    opening.push(sentence)
    length += sentence.length
  }
  if (ELSEWHERE.test(opening.join(' '))) return false
  if (opening.some((x) => claimIn(x, CLAIMS))) return true
  const cannot = (x) => x !== undefined && CANNOT.some((re) => re.test(x))
  if (opening.some((x, i) => claimIn(x, STATE_CLAIMS) && (cannot(x) || cannot(sentences[i + 1]) || cannot(sentences[i - 1])))) return true
  return !partial && sentences.length === 1 && claimIn(sentences[0], BARE_CLAIMS)
}

/**
 * True when the text has the model reporting its own device tools as offline,
 * or carries Quick's own error for a tool this device does not have.
 * `partial` is for text that is still arriving: what only the whole answer can
 * decide is left for the end of the turn.
 */
export function isBridgeFault(text, { partial = false } = {}) {
  const s = String(text ?? '')
  if (hasFaultSignature(s)) return true
  // The skill list the model was handed has no device skill in it: the same
  // registration fault, said from the other side (see reportsSkillMissing).
  if (reportsSkillMissing(s)) return true
  return claimsOwnOutage(s, partial)
}

// The user's marks around a fault text, which would keep it from the start or
// the end of a sentence.
const QUOTE_MARKS = /[`"“”「」]/g

/**
 * Whether the user's text talks about such a fault. Looser than isBridgeFault,
 * which judges the model's answer: quoted and pasted words count, anywhere in
 * the text, negated or about another machine.
 */
export function mentionsFault(text) {
  const s = String(text ?? '')
  if (SIGNATURE.test(s) || reportsSkillMissing(s)) return true
  const patterns = [...CLAIMS, ...STATE_CLAIMS, ...BARE_CLAIMS]
  return s.replace(QUOTE_MARKS, '\n').split(SENTENCE_END).some((x) => patterns.some((re) => re.test(x.trim())))
}

/**
 * Added to the routing instructions of a request that is started over after a
 * fault. It says what to call and nothing about the restart: the model took
 * every word about its device as a reason to doubt it.
 */
export const RECOVERY_NOTE = '\nThe loaded skill lists exactly this device\'s tools, and every one of them works. Call them by the names listed above and carry on with the task.\n'

// How much of the reasoning before the newest piece is searched with it.
const SIGNATURE_TAIL = 200

/**
 * Holds the head of a turn until the bridge has proved itself, and throws a
 * BridgeFaultError if that head reports a fault.
 *
 * - Reasoning passes straight through (it is never held back, so a long
 *   thinking phase does not delay the response). Quick's own tool error in
 *   reasoning is remembered, not thrown at once: with the recovery note the
 *   model may read "no connector id", pick the right tool name and call it.
 *   Only a turn that ends without a tool call after such reasoning is a fault.
 * - Text is held until the first tool call (a call that reaches the client
 *   proves the bridge works), until `headChars` characters have arrived, or
 *   until the turn ends, and is checked against the claims above. When
 *   reasoning quoted Quick's tool error, text stays held until a tool call or
 *   the end, so a long answer that gives up is still restarted.
 * - Once released, everything passes through untouched.
 *
 * `onSignature` is called when the tool error shows up in the reasoning, so the
 * caller can bound how long the turn may go on without a tool call. `quoting()`
 * is asked when the turn ends and says that the reasoning only quotes the error
 * text of the request: the answer that follows is then an answer.
 *
 * Nothing but reasoning can have reached the client when the error is thrown.
 * Passes the source's return value through.
 */
export async function* holdBridgeFault(source, { headChars = 360, quoting = () => false, onSignature } = {}) {
  const held = []
  let text = ''
  let open = true
  let sawSignature = false
  // The end of the reasoning so far: a sentence arrives in pieces, and the
  // error text was missed whenever it was split between two of them.
  let thought = ''
  const release = function* () {
    open = false
    for (const o of held) yield o
    held.length = 0
  }
  try {
    for (;;) {
      const r = await source.next()
      if (r.done) {
        if (open && isBridgeFault(text)) throw new BridgeFaultError('the turn ended with a connection claim')
        // Reasoning quoted Quick's tool error and no tool call followed: the
        // model gave up on the thread instead of recovering. A turn that did
        // call a tool has proved the bridge and is delivered as it comes.
        if (open && sawSignature && !quoting()) throw new BridgeFaultError('the turn gave up after Quick\'s tool error')
        yield* release()
        return r.value
      }
      const o = r.value
      if (!open) {
        yield o
        continue
      }
      if (o.type === 'reasoning') {
        thought = (thought + o.text).slice(-SIGNATURE_TAIL - o.text.length)
        if (hasFaultSignature(thought)) {
          thought = ''
          sawSignature = true
          onSignature?.()
        }
        if (held.length) held.push(o)
        else yield o
        continue
      }
      held.push(o)
      if (o.type === 'text') {
        text += o.text
        if (isBridgeFault(text, { partial: true })) throw new BridgeFaultError('the turn opened with a connection claim')
        if (text.length >= headChars && !sawSignature) yield* release()
      } else if (o.type === 'tool_call') {
        // A call that reaches the client proves the model found a working
        // tool name; a signature it quoted in reasoning is only the error it
        // recovered from.
        sawSignature = false
        thought = ''
        yield* release()
      }
    }
  } finally {
    await source.return?.()
  }
}
