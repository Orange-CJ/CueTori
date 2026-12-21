import { initial, type MemoryOp, type MemoryViewerProfile } from '../../contracts/index'
import { externalViewerIdPattern, pluginViewerIdPattern } from '../../contracts/plugin'
import { blivechatViewerPrefix, clip, isRecord, normalizeEventId, numericViewerIdPattern, openIdPattern } from '../types'

const dayMs = 86_400_000
const maxTraitsPerViewer = 3

function selfReportedTrait(text: string): string | null {
  // Check the whole sentence before splitting clauses or clipping a long question.
  for (const sentence of text.split(/(?<=[。！？!?；;\r\n])/u)) {
    if (/[?？]$|[吗呢么]\s*[。！!；;]?\s*$/u.test(sentence)) continue
    for (const part of sentence.split(/[，,。！!；;：:]/u)) {
      const clause = part.trim()
      const report = /^(我叫|我是|我喜欢|我住在|我的职业是)\s*(.{1,20})$/u.exec(clause)
      if (!report) continue
      const value = report[2]
      if (report[1] === '我是' && /^(?:不是|以为|说|真)/u.test(value)) continue
      if (/是不是|[吗呢谁啥]|什么|怎么|哪[儿里个]|[哪么]$/u.test(value)) continue
      return clause
    }
  }
  return null
}

export function isRecognizedViewer(uid: string): boolean {
  return (
    numericViewerIdPattern.test(uid) ||
    (uid.startsWith(blivechatViewerPrefix) && openIdPattern.test(uid.slice(blivechatViewerPrefix.length))) ||
    pluginViewerIdPattern.test(uid) || externalViewerIdPattern.test(uid)
  )
}

function classifyViewerSource(uid: string): MemoryViewerProfile['source'] {
  if (uid.startsWith(blivechatViewerPrefix)) return 'blivechat'
  if (pluginViewerIdPattern.test(uid)) return 'plugin'
  if (externalViewerIdPattern.test(uid)) return 'external'
  return 'bili'
}

interface Profile {
  traits: { text: string; eventId: string | null }[]
  lastSeen: number
  hitCount: number
}

export type PersistedProfile = Omit<Profile, 'traits'> & {
  traits: string[]
  traitEventIds?: (string | null)[]
}

type ProfileOp = Extract<MemoryOp, { op: 'add_trait' | 'delete_trait' | 'delete_profile' | 'clear_profiles' }>

export class ViewerProfiles {
  private profiles = new Map<string, Profile>()

  constructor(private readonly options: { enabled: boolean; ttlDays: number }) {}

  private profileCutoff(now = Date.now()): number {
    return now - this.options.ttlDays * dayMs
  }

  count(now: number): number {
    const cutoff = this.profileCutoff(now)
    let profileCount = 0
    for (const profile of this.profiles.values()) {
      if (profile.lastSeen > cutoff) profileCount++
    }
    return profileCount
  }

  snapshot(now: number): MemoryViewerProfile[] {
    const cutoff = this.profileCutoff(now)
    const ttlMs = this.options.ttlDays * dayMs
    const profiles: MemoryViewerProfile[] = []
    for (const [uid, profile] of this.profiles) {
      if (profile.lastSeen <= cutoff) continue
      profiles.push({
        uid,
        source: classifyViewerSource(uid),
        traits: profile.traits.map(trait => ({ ...trait })),
        hitCount: profile.hitCount,
        lastSeen: profile.lastSeen,
        expiresAt: profile.lastSeen + ttlMs,
      })
    }
    return profiles
  }

  traitsFor(uid: string | null) {
    const profile = this.options.enabled && uid !== null ? this.profiles.get(uid) : undefined
    return profile && profile.lastSeen > this.profileCutoff() && profile.traits.length ? profile.traits : []
  }

  // Prompt invalidation compares retained trait identities, even after eviction of another UID.
  retains(uid: string | null, trait: Profile['traits'][number]): boolean {
    return uid !== null && this.profiles.get(uid)?.traits.includes(trait) === true
  }

  private touch(uid: string, profile: Profile): void {
    this.profiles.delete(uid)
    this.profiles.set(uid, profile)
    if (this.profiles.size > initial.profileLimit) this.profiles.delete(this.profiles.keys().next().value!)
  }

  apply(command: ProfileOp, now: number): { ok: boolean; message: string } {
    const cutoff = this.profileCutoff(now)
    switch (command.op) {
      case 'add_trait': {
        const { uid, text } = command
        if (!isRecognizedViewer(uid)) return { ok: false, message: '无效观众标识' }
        const existing = this.profiles.get(uid)
        const profile: Profile =
          existing && existing.lastSeen > cutoff
            ? existing
            : { traits: [], lastSeen: now, hitCount: 1 }
        profile.lastSeen = now
        if (!profile.traits.some(item => item.text === text)) {
          profile.traits = [...profile.traits, { text, eventId: null }].slice(-maxTraitsPerViewer)
        }
        this.touch(uid, profile)
        return { ok: true, message: '已添加观众特征' }
      }
      case 'delete_trait': {
        const profile = this.profiles.get(command.uid)
        if (profile && profile.lastSeen > cutoff) {
          const index = profile.traits.findIndex(t => t.text === command.text && t.eventId === command.eventId)
          if (index !== -1) {
            profile.traits.splice(index, 1)
            return { ok: true, message: '已移除该条特征' }
          }
        }
        return { ok: false, message: '该特征已变更或不存在，请刷新后重试' }
      }
      case 'delete_profile': {
        if (!this.profiles.delete(command.uid)) return { ok: false, message: '未找到该观众画像' }
        return { ok: true, message: '已遗忘该观众画像' }
      }
      case 'clear_profiles': {
        this.profiles.clear()
        return { ok: true, message: '已清空所有观众画像' }
      }
    }
  }

  clear(): void {
    this.profiles.clear()
  }

  exportState() {
    const cutoff = this.profileCutoff()
    const profiles: Record<string, PersistedProfile> = {}
    const profileOrder: string[] = []
    for (const [uid, profile] of this.profiles) {
      if (profile.lastSeen <= cutoff) continue
      profileOrder.push(uid)
      const traitEventIds = profile.traits.map(trait => trait.eventId)
      profiles[uid] = {
        traits: profile.traits.map(trait => trait.text),
        lastSeen: profile.lastSeen,
        hitCount: profile.hitCount,
        ...(traitEventIds.some(id => id !== null) ? { traitEventIds } : {}),
      }
    }
    return {
      profiles,
      // JSON object keys reorder numeric UIDs, including ties within the same millisecond.
      ...(profileOrder.length > 1 ? { profileOrder } : {}),
    }
  }

  restore(data: Record<string, unknown>, isEventRevoked: (id: string) => boolean): void {
    if (!isRecord(data.profiles)) return
    const cutoff = this.profileCutoff()
    this.profiles.clear()
    for (const [uid, row] of Object.entries(data.profiles)) {
      if (!isRecognizedViewer(uid) || !isRecord(row)) continue
      if (
        !Array.isArray(row.traits) ||
        typeof row.lastSeen !== 'number' ||
        !Number.isFinite(row.lastSeen) ||
        row.lastSeen <= cutoff ||
        typeof row.hitCount !== 'number' ||
        !Number.isInteger(row.hitCount) ||
        row.hitCount < 0
      )
        continue
      const sourceIds: readonly unknown[] =
        Array.isArray(row.traitEventIds) && row.traitEventIds.length === row.traits.length ? row.traitEventIds : []
      const traits = row.traits.flatMap((text: unknown, index) => {
        if (typeof text !== 'string' || !text.trim()) return []
        const id = sourceIds[index]
        if (typeof id === 'string' && isEventRevoked(id)) return []
        return [{ text: clip(text.trim(), 24), eventId: typeof id === 'string' && id ? normalizeEventId(id) : null }]
      }).slice(-maxTraitsPerViewer)
      this.profiles.set(uid, { traits, lastSeen: row.lastSeen, hitCount: row.hitCount })
    }
    const order = new Map<string, number>()
    if (Array.isArray(data.profileOrder)) {
      for (const uid of data.profileOrder) if (typeof uid === 'string') order.set(uid, order.size)
    }
    const entries = [...this.profiles]
    if (entries.every(([uid]) => order.has(uid))) {
      entries.sort(([a], [b]) => order.get(a)! - order.get(b)!)
    } else {
      entries.sort(([, a], [, b]) => a.lastSeen - b.lastSeen)
    }
    this.profiles = new Map(entries.slice(-initial.profileLimit))
  }

  revoke(normalizedIds: ReadonlySet<string>): number {
    let removed = 0
    for (const profile of this.profiles.values()) {
      const traits = profile.traits.filter(trait =>
        trait.eventId === null || !normalizedIds.has(trait.eventId),
      )
      removed += profile.traits.length - traits.length
      profile.traits = traits
    }
    return removed
  }

  record(uid: string, text: string, eventId: string | null): void {
    const now = Date.now()
    const previous = this.profiles.get(uid)
    const profile: Profile =
      previous && previous.lastSeen > this.profileCutoff(now)
        ? previous
        : { traits: [], lastSeen: now, hitCount: 0 }
    profile.hitCount++
    profile.lastSeen = now
    const trait = profile.hitCount >= 2 ? selfReportedTrait(text) : null
    if (trait !== null) {
      const clipped = clip(trait, 24)
      if (!profile.traits.some(previous => previous.text === clipped)) {
        profile.traits = [...profile.traits, { text: clipped, eventId }].slice(-maxTraitsPerViewer)
      }
    }
    this.touch(uid, profile)
  }
}
