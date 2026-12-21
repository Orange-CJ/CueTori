import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paidOutcomes, type PaidOutcome, type ReplyItem, type TurnTiming } from '../contracts/diagnostics'
import { counters, isRecapList, recapLimits, type Recap, type RecapCommand, type RecapMark, type RecapPage } from '../contracts/recap'
import type { MemoryChatPair } from '../contracts/wire'
import type { TraceCode } from '../contracts/trace'
import { writeJsonAtomic } from './config'
import { TurnTimings } from './TurnTimings'

type Kind = ReplyItem['kind']
type Alert = 'timeout' | 'astraTimeout' | 'fallback' | 'shortAudio' | 'underrun' | 'audioError' | 'deviceExit' | 'ttsExit'
const archive = 'recaps.json'
const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(k => [k, 0])) as Record<K, number>

// Held only by the existing in-memory trace. No event, user or turn identifiers go to disk.
export interface RecapTicket {
  session: string
  paid: boolean
  counted?: TraceCode
  highlight?: RecapMark
}

export class StreamRecap {
  private directory?: string
  private replay = false
  private automatic = true
  private storage: RecapPage['storage'] = 'ok'
  private sessions: Recap[] = []
  private timer?: NodeJS.Timeout
  private writing?: Promise<void>
  private dirty = false
  private startTime = 0
  private lastInput = 0
  private awaitingRecovery = false
  private timing = new TurnTimings()

  private get active() {
    return this.sessions[0]?.status === 'active' ? this.sessions[0] : undefined
  }

  async open(directory: string, replay: boolean) {
    this.directory = directory
    this.replay = replay
    try {
      const path = join(directory, archive)
      const info = await lstat(path)
      if (!info.isFile() || info.size > 1024 * 1024) throw Error('invalid archive')
      const data: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (!isRecapList(data)) throw Error('invalid archive')
      this.sessions = data
      const previous = this.active
      if (previous) previous.status = 'checkpoint'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.storage = 'invalid'
        console.error('recap.archive_unreadable')
      }
    }
  }

  private begin(origin: Recap['origin']) {
    this.startTime = performance.now()
    this.lastInput = 0
    this.awaitingRecovery = false
    this.timing = new TurnTimings()
    const session: Recap = {
      id: randomUUID(), startedAt: Date.now(), elapsed: 0, origin, replay: this.replay, status: 'active',
      counts: zeros(counters), paid: zeros(paidOutcomes), timing: this.timing.percentiles(), timeline: [],
    }
    this.sessions.unshift(session)
    this.sessions.splice(recapLimits.sessions)
    this.timer = setInterval(() => { void this.save() }, 30_000).unref()
    return session
  }

  private elapsed() { return Math.max(0, Math.round(performance.now() - this.startTime)) }

  private mark(session: Recap, mark: RecapMark) {
    const marks = session.timeline
    if (mark.kind !== 'manual' && marks.length >= recapLimits.automatic &&
        marks.filter(m => m.kind !== 'manual').length >= recapLimits.automatic) {
      marks.splice(marks.findIndex(m => m.kind !== 'manual'), 1)
      session.counts.omitted++
    }
    marks.push(mark)
  }

  private gap(now: number): RecapMark | null {
    const duration = now - this.lastInput
    return duration >= recapLimits.quietMs ? { kind: 'quiet', ms: this.lastInput, duration } : null
  }

  receive(kind: Kind, paid: boolean, dropped: boolean): RecapTicket | undefined {
    if (!this.directory) return
    const session = this.active ?? (this.automatic && !dropped ? this.begin('input') : undefined)
    if (!session) return
    if (!dropped) {
      const now = this.elapsed()
      const gap = this.gap(now)
      if (gap) this.mark(session, gap)
      this.lastInput = now
    }
    session.counts[kind]++
    return { session: session.id, paid: paid && !dropped }
  }

  selected(ticket: RecapTicket) {
    const session = this.active
    if (session?.id === ticket.session) session.counts.selected++
  }

  finish(ticket: RecapTicket, kind: Kind, outcome: TraceCode) {
    // A trace may settle after recording stops. Only reverse a receipt counted in this recap.
    const late = ticket.session !== this.active?.id
    const session = late && ticket.counted && outcome === 'revoked'
      ? this.sessions.find(s => s.id === ticket.session) : this.active
    if (session?.id !== ticket.session) return
    const adjust = (code: TraceCode, amount: number) => {
      if (code === 'merged') session.counts.merged += amount
      else if (code !== 'replied') session.counts.skipped += amount
      if (ticket.paid && paidOutcomes.includes(code as PaidOutcome)) session.paid[code as PaidOutcome] += amount
    }
    if (ticket.counted) adjust(ticket.counted, -1)
    adjust(outcome, 1)
    ticket.counted = outcome
    if (outcome === 'revoked' && ticket.highlight) {
      session.timeline = session.timeline.filter(m => m !== ticket.highlight)
    } else if (outcome === 'replied' && kind !== 'chat') {
      ticket.highlight = { ms: this.elapsed(), kind }
      this.mark(session, ticket.highlight)
    }
    if (late) setImmediate(() => { void this.save() })
  }

  idle() {
    if (!this.directory) return
    const session = this.active ?? (this.automatic ? this.begin('idle') : undefined)
    if (!session) return
    session.counts.idle++
    return session.id
  }

  alert(kind: Alert, id: string | null | undefined) {
    const session = this.active
    if (!session || (id !== null && id !== session.id)) return
    session.counts[kind]++
    this.mark(session, { ms: this.elapsed(), kind })
  }

  turn(id: string | undefined, proactive: boolean, timing: TurnTiming, arrived: number, delivery?: MemoryChatPair['delivery']) {
    const session = this.active
    if (!session || id !== session.id) return
    const { counts } = session
    const ms = this.elapsed()
    if (!proactive) {
      this.timing.add(timing)
      const { total, queue } = timing.stages
      if (total !== null && total >= 5000) {
        const arrival = Math.max(0, Math.min(ms, Math.round(arrived - this.startTime)))
        this.mark(session, { kind: 'slow', ms: arrival, duration: total, ...(queue !== null && { queue }) })
      }
      if (delivery === 'caption_only') counts.captionOnly++
    }
    if (delivery === 'spoken') {
      if (proactive) counts.idleSpoken++
      else counts.spoken++
      if (this.awaitingRecovery && !proactive && timing.outcome === 'ok') {
        counts.recovered++
        this.mark(session, { kind: 'recovered', ms })
        this.awaitingRecovery = false
      }
    } else if (delivery === 'partial') {
      counts.partial++
      this.mark(session, { kind: 'partial', ms })
    }
    if (timing.outcome !== 'ok') {
      const kind = timing.outcome === 'interrupted' ? 'interrupted' : 'failed'
      if (kind === 'interrupted') this.awaitingRecovery = true
      counts[kind]++
      this.mark(session, { kind, ms })
    }
  }

  private end(status: 'ended' | 'exit') {
    const current = this.active!
    clearInterval(this.timer)
    current.elapsed = this.elapsed()
    const gap = this.gap(current.elapsed)
    if (gap) this.mark(current, gap)
    current.timeline.sort((a, b) => a.ms - b.ms)
    current.timing = this.timing.percentiles()
    current.status = status
    this.automatic = false
  }

  async command({ action, id }: RecapCommand): Promise<boolean> {
    if (!this.directory || id !== (this.sessions[0]?.id ?? null)) return false
    const session = this.active
    if (action === 'start') {
      if (session) return false
      this.begin('manual')
    } else {
      if (!session) return false
      if (action === 'end') this.end('ended')
      else {
        const ms = this.elapsed()
        const marks = session.timeline.filter(m => m.kind === 'manual')
        const last = marks.at(-1)
        if (last && ms - last.ms < recapLimits.markMs) return true
        if (marks.length >= recapLimits.manual) return false
        this.mark(session, { kind: 'manual', ms })
      }
    }
    await this.save()
    return true
  }

  page(): RecapPage {
    const sessions = this.sessions.slice()
    const session = this.active
    if (session) {
      const current = {
        ...session, elapsed: this.elapsed(), timing: this.timing.percentiles(),
        timeline: session.timeline.slice(), counts: { ...session.counts },
      }
      const gap = this.gap(current.elapsed)
      if (gap) this.mark(current, gap)
      current.timeline.sort((a, b) => a.ms - b.ms)
      sessions[0] = current
    }
    return { sessions, storage: this.storage, automatic: this.automatic }
  }

  // At most one write in flight. Changes during a write request a fresh snapshot, not a stale queued copy.
  private async save() {
    const directory = this.directory
    if (!directory || this.storage === 'invalid') return
    this.dirty = true
    if (this.writing) return this.writing
    this.writing = (async () => {
      while (this.dirty) {
        this.dirty = false
        try {
          await writeJsonAtomic(directory, archive, 'recaps', this.page().sessions, 'recap.cleanup')
          this.storage = 'ok'
        } catch {
          this.storage = 'failed'
          console.error('recap.save_failed')
        }
      }
    })()
    try { await this.writing } finally { this.writing = undefined }
  }

  async close() {
    if (!this.directory) return
    if (this.active) this.end('exit')
    if (this.sessions.length && !this.automatic) await this.save()
    this.directory = undefined
    if (this.storage === 'failed') throw new Error('Final recap save failed')
  }
}
