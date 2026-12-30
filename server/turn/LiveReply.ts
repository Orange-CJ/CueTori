import { budgetMs, promptCacheRate } from '../../contracts/index'
import type { MemoryChatPair, OperatorDiagnostics, TurnMetrics, TurnTiming } from '../../contracts/index'
import { ContentSafetyFilter } from '../ContentSafety'
import type { TTSPipeline } from '../TTSPipeline'
import type { Window } from '../Window'
import { notify, notifyTrace, readDiagnostic, viewerKind, viewerText } from '../types'
import { ReplyModel, type ReplyRequest } from './ReplyModel'
import { ReplyOutput } from './ReplyOutput'
import { decideMemory, decideReply, shouldRetryPaid, type ReplySettlement } from './ReplySettlement'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost, TurnSettings } from './types'

function elapsed(start: number | null | undefined, end: number | null | undefined): number | null {
  return start != null && end != null && end >= start ? Math.round(end - start) : null
}

/** Streams one live reply at a time. Only the coordinator admits or requeues turns. */
export class LiveReply {
  lastReplyAt: number | null = null
  replyFailures = 0
  private readonly model: ReplyModel
  private readonly safety: ContentSafetyFilter
  private readonly withBasic: ContentSafetyFilter

  constructor(
    private readonly deps: ReplyDeps,
    private readonly preferences: TurnSettings,
    private readonly host: ReplyHost,
  ) {
    this.model = new ReplyModel(deps, host)
    const custom = deps.config?.blockedWords ?? []
    this.safety = new ContentSafetyFilter(custom)
    this.withBasic = new ContentSafetyFilter(custom, true)
  }

  get replyFilter() {
    if (this.preferences.settings.basicReplyFilter) return this.safety.active ? 'combined' : 'basic'
    return this.safety.active ? 'custom' : 'off'
  }

  get state(): OperatorDiagnostics['llm'] {
    return this.model.state
  }

  invalidateProvider(): void {
    const provider = this.deps.replyProvider
    if (!provider) return
    this.deps.context.clearPromptSessions()
    notify('provider.invalidate', () => provider.invalidate())
  }

  private prepareContext({ decision }: ActiveTurn): ReplyContext {
    const { traces, recap } = this.deps.metrics
    const session = readDiagnostic('turn.start', () =>
      decision.kind === 'idle' ? recap.idle() : traces.start(decision.selected, decision.id))
    const settings = structuredClone(this.preferences.settings)
    // Answer the selected message even if the queue outlived its discussion.
    const selectedInDiscussion = decision.arrived >= this.preferences.discussionStartedAt
    const question = viewerText(decision.selected)
    if (settings.longQuestionLow && settings.thinking === 'disabled' &&
        Array.from(question).length >= 80 && /为什么|推导|算一下/u.test(question)) {
      settings.thinking = 'low'
    }
    return { settings, selectedInDiscussion, session }
  }

  private commit(request: ReplyRequest, settlement: ReplySettlement, said: string, pipeline: TTSPipeline,
    window: Pick<Window, 'markReplied'>): MemoryChatPair['delivery'] {
    const { turn, context, output: { text } } = request
    const { decision } = turn
    const { settings, selectedInDiscussion } = context
    const { ok, ending } = settlement
    const { traces } = this.deps.metrics
    // A backup failure must not retire an unrelated provider warmup.
    if (!request.usedFallback && (!ok || text.blocked || turn.revoked || text.clamped)) this.invalidateProvider()
    const { skip, delivery } = decideMemory(turn, text.blocked, settlement, said, pipeline.hasSentenceFailure)
    if (skip) {
      notifyTrace(traces, decision.id, 'skipped', { memory: skip })
    } else {
      this.deps.context.commit(
        {
          id: decision.id,
          eventId: decision.selected.id,
          kind: decision.kind === 'idle' ? 'idle' : viewerKind(decision.selected),
          ask: decision.kind === 'idle' ? '（直播间安静暖场）' : viewerText(decision.selected),
          nickname: decision.kind === 'idle' ? '暖场' : decision.selected.nickname,
          said,
          delivery,
          captionChars: Array.from(text.caption).length,
          ending,
        },
        decision.kind !== 'idle' && ok && decision.selected.tags.includes('chat') ? decision.selected.uid : null,
        { settings, selectedInDiscussion, others: decision.peers.flat() }
      )
      notifyTrace(traces, decision.id, 'committed', { memory: delivery })
    }
    if (decision.kind === 'idle' || turn.revoked) return delivery
    if (settlement.markReplied) window.markReplied(decision.selected)
    if (ok) {
      this.lastReplyAt = Date.now()
      this.replyFailures = 0
    } else if (!turn.abort.signal.aborted && !text.blocked) {
      this.replyFailures++
    }
    return delivery
  }

  private recordTimings(
    request: ReplyRequest, pipeline: TTSPipeline, outcome: TurnTiming['outcome'], delivery: MemoryChatPair['delivery'],
  ): void {
    const { turn, watchdog, usage, context: { session } } = request
    const { decision, playback } = turn
    const { firstToken, firstText } = watchdog
    const timing: TurnTiming = {
      id: decision.id,
      outcome,
      stages: {
        window: elapsed(decision.arrived, decision.decidedAt),
        queue: elapsed(decision.decidedAt, turn.started),
        request: elapsed(turn.started, watchdog.firstRequestFlushedAt),
        token: elapsed(watchdog.firstRequestFlushedAt, firstToken),
        reasoning: elapsed(firstToken, firstText),
        sentence: elapsed(firstText, pipeline.synthesisStartedAt),
        synthesis: elapsed(pipeline.synthesisStartedAt, pipeline.firstRawPcmAt),
        buffer: elapsed(pipeline.firstRawPcmAt, playback.firstPcm),
        submit: elapsed(playback.firstPcm, playback.firstAccepted),
        device: elapsed(playback.firstAccepted, playback.firstPlayout),
        total: elapsed(decision.arrived, playback.firstPlayout),
      },
    }
    const diagnostics = this.deps.metrics
    if (decision.kind !== 'idle') notify('turn.timing', () => diagnostics.recordTurn(timing))
    notify('turn.recap', () => diagnostics.recap.turn(session, decision.kind === 'idle', timing, decision.arrived, delivery))
    const metrics: TurnMetrics = {
      id: decision.id,
      firstTokenMs: firstToken === null ? null : firstToken - turn.started,
      firstTextMs: firstText === null ? null : firstText - turn.started,
      usage,
      cacheHitRate: promptCacheRate(usage),
      p95Ms: Object.fromEntries(
        Object.keys(budgetMs).map(key => [key, readDiagnostic('turn.p95', () => diagnostics.p95(key)) ?? null])
      ) as TurnMetrics['p95Ms'],
    }
    notify('turn.metrics', () => this.host.emit({ type: 'metrics', ...metrics }, 'operator'))
  }

  async run(turn: ActiveTurn, window: Pick<Window, 'markReplied' | 'tryFiller'>): Promise<void> {
    const { decision, playback } = turn
    // Queue notifications can withdraw a claimed turn before model setup.
    const cancelledBeforeSetup = turn.abort.signal.aborted
    let output: ReplyOutput | undefined
    let request: ReplyRequest | undefined
    let settlement: ReplySettlement | undefined

    try {
      if (cancelledBeforeSetup) return
      const context = this.prepareContext(turn)
      const filter = context.settings.basicReplyFilter ? this.withBasic : this.safety
      output = new ReplyOutput(turn, context, this.deps, this.host, filter)
      request = this.model.prepare(turn, context, output, window)
      const audio = output.start(request.watchdog)
      try {
        await this.model.stream(request, audio.finish)
      } finally {
        // A provider can still fail after playback. Settle only after both paths have finished.
        const audioOk = await audio.finish()
        const { text } = output
        if (text.clamped) notifyTrace(this.deps.metrics.traces, decision.id, 'clamped')
        if (playback.stopped) await playback.cutoffResult
        const said = playback.confirmedText(audio.pipeline)
        settlement = decideReply(turn, text, {
          finishAccepted: request.finishAccepted, audioOk,
          said,
          retryIfUndelivered: request.retryIfUndelivered, canRetryPaid: this.host.canRetryPaid(),
        })
        playback.release()
        const delivery = this.commit(request, settlement, said, audio.pipeline, window)
        const { ok, cancelled } = settlement
        this.recordTimings(request, audio.pipeline, ok ? 'ok' : cancelled ? 'interrupted' : 'incomplete', delivery)
      }
    } finally {
      try {
        if (!settlement) {
          request?.watchdog.stop()
          output?.cancelModel()
          // Yield to startRun and wait for any prior filler stop even if the pump never started.
          await playback.cutoffResult
          if (playback.stopped || playback.firstPcm !== null || this.host.hasFiller(decision.id)) {
            await playback.cutoff()
          }
          playback.release()
        }
        this.host.emitSpeakDone({
          id: decision.id,
          ok: settlement?.ok ?? false,
          cancelled: settlement?.cancelled ?? (turn.abort.signal.aborted && !output?.text.midTurnBlocked),
          ...(settlement?.captionOnly ? { captionOnly: true } : {}),
          firstAudioMs: playback.firstAccepted === null ? null : playback.firstAccepted - turn.started,
        })
      } finally {
        output?.dispose()
        // Publication can veto the decision made before commit, never reopen it.
        const retry = () => shouldRetryPaid(turn, !!output?.text.blocked, this.host.canRetryPaid(), settlement?.requeue)
        // Even the trace can re-enter an operator command. Keep the turn visible until handoff.
        if (retry()) notifyTrace(this.deps.metrics.traces, decision.id, 'retry')
        const outcome = settlement?.paidOutcome ?? (cancelledBeforeSetup ? 'interrupted' : 'failed')
        this.host.settled(turn, retry() ? 'retry' : outcome)
      }
    }
  }
}
