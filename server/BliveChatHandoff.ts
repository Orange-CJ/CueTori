import { appendFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { BliveChatIdentities, identityLimit, type IdentityIssue } from './input/BliveChatIdentities'
import type { TurnRuntime } from './TurnRuntime'
import type { MemoryWriter } from './MemoryWriter'
import type { BliveChatEvidence } from './input/BliveChatEvidence'
import type { Metrics } from './Metrics'
import { normalizeEventId, notify, notifyCount, readDiagnostic } from './types'

// A protected run stays pending even after a clean exit. Only offline reconciliation
// can release it. Keep one anchor with the bridge if the runtime is replaced.
export function armBliveChatHandoff(files: readonly string[]): string {
  const session = randomUUID()
  const header = JSON.stringify({ session, started: Date.now() }) + '\n'
  for (const file of files) writeFileSync(file, header, { flag: 'wx', mode: 0o600, flush: true })
  return session
}

type Session = Pick<TurnRuntime, 'context' | 'revokeEvents'>

// Only predict whether to stop. The coordinator alone decides which keys to admit.
function exceedsCapacity({ context }: Session, targets: Set<string>): boolean {
  const { revokedLimit, revokedCount } = context.getCounts()
  let required = targets.size
  if (required + revokedCount <= revokedLimit) return false
  for (const id of context.exportState().revokedEventIds ?? []) {
    if (!targets.has(id) && context.revocationStatus(id) === 'pending') required++
  }
  return required > revokedLimit
}

interface SaveCheck {
  ids: Set<string>
  write?: Promise<boolean>
}

export class BliveChatHandoff {
  private failed = false
  private remainingFailures = identityLimit
  private readonly checks = new Set<SaveCheck>()

  constructor(
    private readonly turn: Session,
    private readonly memory: Pick<MemoryWriter, 'prepareFlush'>,
    private readonly metrics: Pick<Metrics, 'count'>,
    private readonly files: readonly string[],
    readonly signal: AbortSignal,
    private readonly stop: () => void,
    readonly evidence?: BliveChatEvidence,
  ) {}

  get hasFailed(): boolean { return this.failed }
  get hasPendingChecks(): boolean { return this.checks.size !== 0 }

  openRoom(room: string): BliveChatIdentities {
    return new BliveChatIdentities(room, dirname(this.files[0]), this.turn.context.exportState(),
      issues => this.fail('identity', issues.map(issue => issue.id), issues))
  }

  private halt(): void {
    if (this.failed) return
    this.failed = true
    this.stop()
  }

  fail(reason: 'capacity' | 'registration' | 'save' | 'stop' | 'identity' | 'invalid_delete' | 'identity_save' | 'input_gap',
    ids: readonly string[] = [], issues?: IdentityIssue[]): void {
    this.halt()
    // A closing socket may keep sending deletes. Bound the private fault log too.
    if (this.remainingFailures <= 0) return
    this.remainingFailures -= Math.max(1, ids.length)
    const incomplete = this.remainingFailures <= 0 || undefined
    console.error(JSON.stringify({ type: 'blivechat.handoff_failed', reason, count: ids.length }))
    // Keep recoverable keys outside diagnostics. Neither an IO failure nor a
    // successful shutdown retry clears the pre-existing interlock.
    for (const file of this.files) {
      try {
        appendFileSync(file, JSON.stringify({ reason, ids, issues, incomplete }) + '\n', { mode: 0o600, flush: true })
        return
      } catch {
        console.error('blivechat.handoff_write_failed')
      }
    }
  }

  revoke(ids: readonly string[]): void {
    const targets = new Set(ids.map(normalizeEventId))
    const check: SaveCheck = { ids: new Set(targets) }
    const { evidence } = this
    const batch = evidence && readDiagnostic('blivechat.batch', () => evidence.nextBatch())
    try {
      const risk = exceedsCapacity(this.turn, targets)
      if (risk) this.halt()
      // Claim only the first check for each key, even if registration or storage
      // synchronously delivers another delete. Always register the entire batch.
      for (const other of this.checks)
        for (const id of check.ids) if (other.ids.has(id)) check.ids.delete(id)
      this.checks.add(check)
      const flush = this.memory.prepareFlush()
      const { added, rejected, needsSave } = this.turn.revokeEvents([...targets])
      if (rejected.size) {
        this.fail('capacity', [...rejected])
        notifyCount(this.metrics, 'sc.revoke_rejected', rejected.size)
        for (const id of rejected) check.ids.delete(id)
      } else if (risk) this.fail('registration', [...targets])
      if (evidence && batch !== undefined) for (const id of targets) {
        notify('blivechat.register', () => evidence.register(batch, id,
          rejected.has(id) ? 'rejected' : added.has(id) ? 'new' :
            this.turn.context.revocationStatus(id) === 'saved' ? 'existing' : 'pending'))
      }
      if (!needsSave) return
      for (const id of check.ids) if (this.turn.context.revocationStatus(id) === 'saved') check.ids.delete(id)
      if (check.ids.size) this.confirm(check, flush)
    } catch {
      this.fail('registration', [...targets])
      this.evidence?.markIncomplete()
    } finally {
      if (!check.write) this.checks.delete(check)
    }
  }

  private confirm(check: SaveCheck, flush: () => Promise<boolean>): void {
    let write: Promise<boolean>
    try { write = flush() } catch {
      this.fail('save', [...check.ids])
      if (this.evidence) notify('blivechat.confirm', () => this.evidence?.confirm(check.ids, false))
      return
    }
    for (const other of this.checks) {
      if (other.write !== write) continue
      for (const id of check.ids) other.ids.add(id)
      return
    }
    check.write = write
    const finish = (ok: boolean) => {
      this.checks.delete(check)
      const unresolved = [...check.ids].filter(id => !ok || this.turn.context.revocationStatus(id) !== 'saved')
      if (unresolved.length) this.fail('save', unresolved)
      if (this.evidence) notify('blivechat.confirm', () => this.evidence?.confirm(check.ids, ok, new Set(unresolved)))
    }
    void write.then(finish, () => finish(false))
  }
}
