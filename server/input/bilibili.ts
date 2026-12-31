import { createHash } from 'node:crypto'
import { blivechatSource, blivechatViewerPrefix, numericViewerIdPattern, openIdPattern } from '../../contracts/chatIdentity'
import { giftText, type Gift, type WorldEvent } from '../../contracts/index'
import { clean, makeWorld, type ChatRules, type EventKind } from './chat'

export const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
export const isRecordingSource = (source: unknown) => source === 'bilibili' || source === blivechatSource

export const bridgeIdPattern = /^[A-Za-z0-9_.:-]{1,160}$/u

// Quarantine must cover exactly the key a subsequent SC deletion can target.
export function bridgeTargetId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim() : ''
  return bridgeIdPattern.test(id) ? id : null
}

const guardNames = { 1: '总督', 2: '提督', 3: '舰长' } as const
const guardName = (level: unknown): string => level === 1 || level === 2 || level === 3 ? guardNames[level] : '大航海'
const giftKind = (gold: unknown) =>
  typeof gold === 'number' && Number.isFinite(gold) && gold > 0 ? 'gift' : 'free_gift'

function transactionId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
}

function makeGift(room: string, rawId: unknown, name: string, count: number): Gift {
  const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? String(rawId)
    : typeof rawId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(rawId) && rawId !== '0' ? rawId : undefined
  return { room, name, count, ...(id && { id }) }
}

function paidMessage(raw: string, price: unknown) {
  const text = clean(raw, 200) || '支持主播'
  return typeof price === 'number' && Number.isFinite(price) && price > 0 ? { text, price: Math.round(price) } : { text }
}

function paidText(message: NonNullable<WorldEvent['paidMessage']>) {
  return '醒目留言' + (message.price === undefined ? '' : '(¥' + message.price + ')') + '：' + message.text
}

// The Web worker sends large integer IDs as decimal strings. Never round-trip them through Number.
function webScBusinessId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim()
    : typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
  return /^[A-Za-z0-9_.:-]{1,160}$/u.test(id) ? `sc:${id}` : null
}

/** 第三方 raw 唯一语义入口；重放也走这里。 */
export function normalizeWorld(
  raw: unknown,
  ts: number,
  source: string,
  room: string,
  config: ChatRules
): WorldEvent | null {
  if (!isRecordingSource(source) || raw === null || typeof raw !== 'object') return null
  const details: Pick<WorldEvent, 'gift' | 'membership' | 'paidMessage'> = {}
  if (source === blivechatSource) {
    const message = raw as Record<string, unknown>
    if (
      typeof message.id !== 'string' || !bridgeIdPattern.test(message.id) ||
      typeof message.open_id !== 'string' || !openIdPattern.test(message.open_id) ||
      typeof message.nickname !== 'string'
    ) return null
    let kind: EventKind
    let text: string
    if (message.kind === 'chat' && typeof message.text === 'string') {
      kind = 'chat'
      text = message.text
    } else if (
      message.kind === 'gift' && typeof message.giftName === 'string' &&
      typeof message.count === 'number' && Number.isSafeInteger(message.count) && message.count > 0
    ) {
      // BliveChat v1.10.4 reports paid gold in totalCoin and free coins separately.
      kind = giftKind(message.totalCoin)
      details.gift = makeGift(room, message.giftId, clean(message.giftName, 64), message.count)
      text = giftText(details.gift)
    } else if (message.kind === 'guard' && (message.level === 1 || message.level === 2 || message.level === 3)) {
      kind = 'guard'
      details.membership = { name: guardName(message.level) }
      text = '开通' + details.membership.name
    } else if (message.kind === 'sc' && typeof message.text === 'string') {
      kind = 'sc'
      details.paidMessage = paidMessage(message.text, message.price)
      text = paidText(details.paidMessage)
    } else return null
    return makeWorld(kind, text, message.nickname, blivechatViewerPrefix + message.open_id, source + ':' + room + ':' + message.id,
      ts, source, config, details)
  }
  const payload = raw as Record<string, any>
  if (typeof payload.cmd !== 'string') return null
  const command = payload.cmd.split(':')[0]
  let uid: unknown,
    nickname: unknown,
    text: unknown,
    businessId: unknown,
    upstream: unknown,
    kind: EventKind
  if (command === 'DANMU_MSG') {
    const info = payload.info
    if (!Array.isArray(info) || !Array.isArray(info[2]) || !Array.isArray(info[0])) return null
    uid = info[2][0]
    nickname = info[2][1]
    text = info[1]
    upstream = info[0][4]
    let extra: unknown = info[0][15]?.extra
    if (typeof extra === 'string') {
      try {
        extra = JSON.parse(extra)
      } catch {
        extra = undefined
      }
    }
    const legacyId = info[0][5]
    if (extra && typeof extra === 'object' && 'id_str' in extra &&
        typeof extra.id_str === 'string' && extra.id_str.trim()) {
      businessId = extra.id_str
    } else if ((typeof legacyId === 'string' && legacyId.length > 0) ||
        (typeof legacyId === 'number' && Number.isInteger(legacyId) && legacyId > 0)) {
      businessId = legacyId
    }
    kind = 'chat'
  } else if (command === 'SEND_GIFT' || command === 'GUARD_BUY') {
    const data = payload.data
    if (data === null || typeof data !== 'object') return null
    uid = data.uid
    nickname = data.uname ?? data.username
    kind = command === 'GUARD_BUY' ? 'guard' : giftKind(data.coin_type === 'gold' ? data.total_coin : 0)
    if (kind === 'guard') {
      const months: number | undefined = Number.isSafeInteger(data.num) && data.num > 0 ? data.num : undefined
      details.membership = { name: guardName(data.guard_level), ...(months !== undefined && { months }) }
      text = '开通' + details.membership.name + (months ? ' ' + months + ' 个月' : '')
    } else {
      const name = data.giftName ?? data.gift_name
      details.gift = makeGift(room, data.giftId ?? data.gift_id, typeof name === 'string' ? clean(name, 80) : '',
        Number.isSafeInteger(data.num) && data.num > 0 ? data.num : 1)
      text = giftText(details.gift)
    }
    upstream = data.timestamp ?? data.start_time
    businessId = transactionId(data.tid) ?? transactionId(data.id)
  } else if (command === 'SUPER_CHAT_MESSAGE') {
    const data = payload.data
    if (data === null || typeof data !== 'object') return null
    uid = data.uid
    const userInfo = data.user_info !== null && typeof data.user_info === 'object' ? data.user_info : null
    nickname = userInfo?.uname ?? data.uname ?? data.username
    const rawMsg = typeof data.message === 'string' ? data.message : ''
    details.paidMessage = paidMessage(rawMsg, data.price)
    text = paidText(details.paidMessage)
    upstream = data.start_time ?? data.timestamp
    businessId = webScBusinessId(data.id) ?? data.token
    kind = 'sc'
  } else return null
  if (typeof nickname !== 'string' || typeof text !== 'string') return null
  const viewer =
    (typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) ||
    (typeof uid === 'string' && numericViewerIdPattern.test(uid))
      ? String(uid)
      : null
  const id = typeof businessId === 'string' && businessId ? businessId
    : typeof businessId === 'number' && Number.isFinite(businessId) ? String(businessId) : null
  const key = (body: string) => {
    const prefix = source + ':' + room + ':'
    if (id) return prefix + id
    // Dedup runs before merging. Identical display text need not mean the same product or payment.
    const parts = [upstream ?? ts, viewer, body]
    if (details.gift) parts.push(kind, details.gift.id ?? null)
    return prefix + digest(JSON.stringify(parts))
  }
  return makeWorld(kind, text, nickname, viewer, key, ts, source, config, details)
}

export function normalizeRevocations(raw: unknown, source: string, room: string): string[] {
  if (!isRecordingSource(source) || raw === null || typeof raw !== 'object') return []
  if (source === blivechatSource) {
    const message = raw as Record<string, unknown>
    if (message.kind !== 'sc_del' || !Array.isArray(message.ids)) return []
    const revoked: string[] = []
    for (const item of message.ids) {
      const id = bridgeTargetId(item)
      if (id) revoked.push(`${source}:${room}:${id}`)
    }
    return revoked
  }
  const payload = raw as Record<string, any>
  if (typeof payload.cmd !== 'string' || payload.cmd.split(':')[0] !== 'SUPER_CHAT_MESSAGE_DELETE') return []
  const data = payload.data
  if (data === null || typeof data !== 'object' || !Array.isArray(data.ids)) return []
  const revoked: string[] = []
  for (const item of data.ids) {
    const id = webScBusinessId(item)
    if (id !== null) revoked.push(`${source}:${room}:${id}`)
  }
  return revoked
}

// Live transports and recordings use the same rule: a deletion never becomes a reply.
export function decodeFrame(raw: unknown, ts: number, source: string, room: string, rules: ChatRules) {
  const revoked = normalizeRevocations(raw, source, room)
  return { revoked, event: revoked.length ? null : normalizeWorld(raw, ts, source, room, rules) }
}
