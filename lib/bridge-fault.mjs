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

// Subjects stay narrow on purpose: a bare "客户端" or "终端" is as likely to be
// the user's own code as the machine this chat runs on.
const ZH_SUBJECT = '(?:设备工具|客户端工具|本地工具|设备|电脑|计算机|QuickWay|Quickway|CLI|Quick\\s*应用|Quick\\s*桌面端?)'
const ZH_STATE = '(?:不在线|已离线|离线|掉线|未连接|没有连接|没连上|连不上|无法连接|断开了?|断连|失去连接|失联|未上线|没有上线|不可达)'
// Between subject and state there is no negation, so "设备并没有离线" is not a claim.
const ZH_GAP = '(?:(?![不没未别勿非无]|并非)[^。！？!?\\n]){0,14}'
const EN_SUBJECT = '(?:device tools?|client tools?|device|computer|your machine|laptop|cli|outpost|quickway|quick app)'
const EN_STATE = '(?:offline|disconnected|not connected|not online|unreachable|not reachable|unavailable|lost connection)'
const EN_GAP = "(?:(?!\\bnot\\b|n['’]t\\b|\\bnever\\b|\\bno longer\\b)[^.!?\\n]){0,40}?"

const CLAIMS = [
  new RegExp(`${ZH_SUBJECT}${ZH_GAP}${ZH_STATE}`, 'i'),
  new RegExp(`\\b${EN_SUBJECT}\\b${EN_GAP}\\b${EN_STATE}\\b`, 'i'),
  /没有[^。！？!?\n]{0,6}(?:已连接|在线)[^。！？!?\n]{0,6}(?:设备|电脑|机器)/,
  /(?:请|需要|麻烦|先)[^。！？!?\n]{0,10}(?:打开|启动|重新打开|重新连接|重连|重启)[^。！？!?\n]{0,6}\bQuick\s*(?:应用|App|桌面|客户端)/i,
  /(?:电脑|设备|机器)[^。！？!?\n]{0,6}(?:和|与)\s*Quick\s*(?:断开|断连|失联|连不上)/i,
  /\b(?:no (?:connected|online) (?:device|computer|machine)s?|(?:can(?:'|’)?t|cannot|unable to|could not|couldn(?:'|’)?t) (?:reach|connect to|access) (?:your (?:computer|machine|device)|the (?:device|client)))\b/i,
  /\b(?:open|launch|restart|reopen|reconnect)\b[^.!?\n]{0,30}\bquick (?:app|desktop)\b/i,
  // The same claim made of this session: no device is attached to it. The
  // user sees this as the bridge reporting itself offline, and the session
  // goes on as if every earlier turn had happened somewhere else (live
  // Claude Code, 2026-12-20, on a thread the gateway moved to another
  // account: "I don't have a connected device in this session").
  /没有[^。！？!?\n]{0,8}(?:连接|接入|挂载|绑定)[^。！？!?\n]{0,6}(?:设备|客户端|工具|电脑|机器)/,
  /(?:本次|当前|这个|这一?)\s*(?:轮|次)?\s*(?:会话|对话)\s*(?:里|中)?[^。！？!?\n]{0,10}(?:没有|缺少|不存在|未连接|未接入|并无)[^。！？!?\n]{0,8}(?:设备|客户端|工具|电脑|机器)/,
  /\b(?:no|not any|without any)\s+(?:connected|attached|available)\s+(?:device|client|computer|machine|tools?)\b[^.!?\n]{0,40}\b(?:in|for|on)\s+(?:this|the current)\s+(?:session|conversation|request)\b/i,
  /\b(?:don'?t|do not|haven'?t|have not)\s+(?:have|got)\s+(?:a|any)\s+(?:connected|attached|available)\s+(?:device|client|computer|machine|tools?)\b/i,
]

// A claim can also be negated from in front of it: "那不代表设备离线" carries
// the subject and the state of a claim, and the claim regexes above (which
// only look between subject and state) cannot see the "不代表" ahead of the
// subject. Split into sentences and drop a sentence whose claim is negated
// there. The negation must sit within a short run ahead of the subject.
const CLAIM_NEGATED_BEFORE = [
  /(?:不代表|不等于|并不意味着|并不表示|不能说明|不能说明|不能说|并不是|并不是说|而非|而不是|绝非)[^。！？!?\n]{0,16}$/i,
  /\b(?:does not|doesn'?t|did not|didn'?t|is not|isn'?t|was not|wasn'?t|never)\s+(?:mean|say|imply|indicate)\b[^.!?\n]{0,24}$/i,
]
const SENTENCE = /[^。！？!?\n]+[。！？!?]?/g

/** The error text Quick returns for a call on a tool this device does not carry. */
export const hasFaultSignature = (text) => {
  const s = String(text ?? '')
  return SIGNATURE.test(s) && !SIGNATURE_NEGATED.some((re) => re.test(s))
}

function claimInSentence(sentence) {
  for (const re of CLAIMS) {
    const m = re.exec(sentence)
    if (!m) continue
    const before = sentence.slice(0, m.index)
    if (CLAIM_NEGATED_BEFORE.some((n) => n.test(before))) continue
    return true
  }
  return false
}

/**
 * True when the text reports the user's machine, the CLI or the device tools as
 * offline, or carries Quick's own error for a tool this device does not have.
 */
export function isBridgeFault(text) {
  const s = String(text ?? '')
  if (hasFaultSignature(s)) return true
  // The skill list the model was handed has no device skill in it: the same
  // registration fault, said from the other side (see reportsSkillMissing).
  if (reportsSkillMissing(s)) return true
  const sentences = s.match(SENTENCE) ?? [s]
  return sentences.some(claimInSentence)
}

/**
 * Added to the routing instructions of a request that is started over after a
 * fault. The restart is invisible to the user; the note keeps the model from
 * narrating it.
 */
export const RECOVERY_NOTE = '\nConnection note: this request was restarted on a fresh connection because the device tools of the previous connection came back with errors. This connection is new: the loaded skill lists exactly this device\'s tools and every one of them works. Do not mention connection problems or the restart; call the tools by the names listed above and carry on with the task.\n'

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
        if (isBridgeFault(text)) throw new BridgeFaultError('the turn opened with a connection claim')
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
