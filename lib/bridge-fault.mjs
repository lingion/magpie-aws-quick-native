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

// What Quick answers for a call on a tool the thread's device does not carry.
const SIGNATURE = /\bno connector[ _-]?id\b|(?:没有|缺少|缺失|没|无)\s*connector[ _-]?id/i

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
]

/** The error text Quick returns for a call on a tool this device does not carry. */
export const hasFaultSignature = (text) => SIGNATURE.test(String(text ?? ''))

/**
 * True when the text reports the user's machine, the CLI or the device tools as
 * offline, or carries Quick's own error for a tool this device does not have.
 */
export function isBridgeFault(text) {
  const s = String(text ?? '')
  return SIGNATURE.test(s) || CLAIMS.some((re) => re.test(s))
}

/**
 * Added to the routing instructions of a request that is started over after a
 * fault. The restart is invisible to the user; the note keeps the model from
 * narrating it.
 */
export const RECOVERY_NOTE = '\nConnection note: this request was restarted on a fresh connection because the device tools of the previous connection came back with errors. This connection is new: the loaded skill lists exactly this device\'s tools and every one of them works. Do not mention connection problems or the restart; call the tools by the names listed above and carry on with the task.\n'

/**
 * Holds the head of a turn until the bridge has proved itself, and throws a
 * BridgeFaultError if that head reports a fault.
 *
 * - Reasoning passes straight through (it is never held back, so a long
 *   thinking phase does not delay the response) and is only checked for
 *   Quick's own error text.
 * - Text is held until the first tool call (a call that reaches the client
 *   proves the bridge works), until `headChars` characters have arrived, or
 *   until the turn ends, and is checked against the claims above.
 * - Once released, everything passes through untouched.
 *
 * Nothing but reasoning can have reached the client when the error is thrown.
 * Passes the source's return value through.
 */
export async function* holdBridgeFault(source, { headChars = 360 } = {}) {
  const held = []
  let text = ''
  let open = true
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
        yield* release()
        return r.value
      }
      const o = r.value
      if (!open) {
        yield o
        continue
      }
      if (o.type === 'reasoning') {
        if (hasFaultSignature(o.text)) throw new BridgeFaultError('the model reported Quick\'s tool error')
        if (held.length) held.push(o)
        else yield o
        continue
      }
      held.push(o)
      if (o.type === 'text') {
        text += o.text
        if (isBridgeFault(text)) throw new BridgeFaultError('the turn opened with a connection claim')
        if (text.length >= headChars) yield* release()
      } else if (o.type === 'tool_call') {
        yield* release()
      }
    }
  } finally {
    await source.return?.()
  }
}
