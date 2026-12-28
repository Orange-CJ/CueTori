import { budgetMs, promptCacheRate } from '../../contracts/index'
import type { MemoryChatPair, OperatorDiagnostics, TurnMetrics, TurnTiming } from '../../contracts/index'
import { ContentSafetyFilter } from '../ContentSafety'
import type { OperatorCommands } from '../OperatorCommands'
import type { TTSPipeline } from '../TTSPipeline'
import type { Window } from '../Window'
import { viewerKind } from '../types'
import { ReplyModel, type ReplyRequest } from './ReplyModel'
import { ReplyOutput } from './ReplyOutput'
import { decideReply, shouldRetryPaid, type ReplySettlement } from './ReplySettlement'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost } from './types'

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
    private readonly commands: Pick<OperatorCommands, 'settings' | 'discussionStartedAt'>,
    private readonly host: ReplyHost,
  ) {
    this.model = new ReplyModel(deps, host)
    const custom = deps.config?.blockedWords ?? []
    this.safety = new ContentSafetyFilter(custom)
    this.withBasic = new ContentSafetyFilter(custom, true)
  }

  get replyFilter() {
    if (this.commands.settings.basicReplyFilter) return this.safety.active ? 'combined' : 'basic'
    return this.safety.active ? 'custom' : 'off'
  }

  get state(): OperatorDiagnostics['llm'] {
    return this.model.state
  }

  private prepareContext({ decision }: ActiveTurn): ReplyContext {
    const { traces, recap } = this.deps.metrics
    const session = decision.proactive ? recap.idle() : traces.start(decision.selected, decision.id)
    const settings = structuredClone(this.commands.settings)
    // Answer the selected message even if the queue outlived its discussion.
    const others = decision.arrived >= this.commands.discussionStartedAt ? decision.others : undefined
    if (settings.longQuestionLow && settings.thinking === 'disabled' &&
        Array.from(decision.selected.text).length >= 80 && /为什么|推导|算一下/u.test(decision.selected.text)) {
      settings.thinking = 'low'
    }
    return { settings, others, session }
  }

  private commit(request: ReplyRequest, settlement: ReplySettlement, said: string, window: Pick<Window, 'markReplied'>): void {
    const { turn, context, output: { text } } = request
    const { decision } = turn
    const { settings, others } = context
    const { ok, ending, delivery, skip } = settlement
    const { traces } = this.deps.metrics
    // A backup failure must not retire an unrelated Astra warmup.
    if (!request.usedFallback && (!ok || text.blocked || turn.revoked || text.clamped)) this.deps.replyProvider?.invalidate()
    if (skip) {
      traces.note(decision.id, 'skipped', { memory: skip })
    } else {
      this.deps.context.commit(
        {
          id: decision.id,
          eventId: decision.selected.id,
          kind: decision.proactive ? 'idle' : viewerKind(decision.selected),
          ask: decision.proactive ? '（直播间安静暖场）' : decision.selected.text,
          nickname: decision.proactive ? '暖场' : decision.selected.nickname,
          said,
          delivery,
          captionChars: Array.from(text.caption).length,
          ending,
        },
        !decision.proactive && ok && decision.selected.tags.includes('chat') ? decision.selected.uid : null,
        others ? { settings, others } : undefined
      )
      traces.note(decision.id, 'committed', { memory: delivery })
    }
    if (decision.proactive || turn.revoked) return
    if (settlement.markReplied) window.markReplied(decision.selected)
    if (ok) {
      this.lastReplyAt = Date.now()
      this.replyFailures = 0
    } else if (!turn.abort.signal.aborted && !text.blocked) {
      this.replyFailures++
    }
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
    if (!decision.proactive) this.deps.metrics.recordTurn(timing)
    this.deps.metrics.recap.turn(session, !!decision.proactive, timing, decision.arrived, delivery)
    this.host.emit(
      {
        type: 'metrics',
        id: decision.id,
        firstTokenMs: firstToken === null ? null : firstToken - turn.started,
        firstTextMs: firstText === null ? null : firstText - turn.started,
        usage,
        cacheHitRate: promptCacheRate(usage),
        p95Ms: Object.fromEntries(
          Object.keys(budgetMs).map(key => [key, this.deps.metrics.p95(key)])
        ) as TurnMetrics['p95Ms'],
      },
      'operator'
    )
  }

  async run(turn: ActiveTurn, window: Pick<Window, 'markReplied' | 'tryFiller'>): Promise<void> {
    const { decision, playback } = turn
    let output: ReplyOutput | undefined
    let request: ReplyRequest | undefined
    let settlement: ReplySettlement | undefined

    try {
      const context = this.prepareContext(turn)
      const filter = context.settings.basicReplyFilter ? this.withBasic : this.safety
      output = new ReplyOutput(turn, context, this.deps, this.host, filter)
      request = this.model.prepare(turn, context, output, window)
      const audio = output.start(request.watchdog)
      try {
        await this.model.stream(request, audio.tail)
      } finally {
        // A provider can still fail after playback. Settle only after both paths have finished.
        const deviceOk = await audio.finish(request.complete)
        const { text } = output
        if (text.clamped) this.deps.metrics.traces.note(decision.id, 'clamped')
        if (playback.stopped) await playback.cutoff()
        const said = playback.confirmedText(audio.pipeline)
        settlement = decideReply(turn, text, {
          complete: request.complete, audioOk: deviceOk && !audio.failed,
          said, hasSentenceFailure: audio.pipeline.hasSentenceFailure,
          retryIfUndelivered: request.retryIfUndelivered, canRetryPaid: this.host.canRetryPaid(),
        })
        turn.retryUnplayedPaid = settlement.retryRequested
        this.commit(request, settlement, said, window)
        const { ok, cancelled, delivery } = settlement
        this.recordTimings(request, audio.pipeline, ok ? 'ok' : cancelled ? 'interrupted' : 'incomplete', delivery)
      }
    } finally {
      // Setup can fail before the provider or audio pump starts. Always release the admitted turn.
      try {
        if (!settlement) {
          request?.watchdog.stop()
          output?.cancelModel()
          // Let startRun register this turn before settling the next. A preemption may start a cutoff meanwhile.
          await Promise.resolve()
          if (playback.stopped || playback.firstPcm !== null || this.host.hasFiller(decision.id)) {
            await playback.cutoff().catch(error => console.error('turn.cutoff', decision.id, String(error)))
          }
        }
        // Telemetry errors cannot undo an acknowledged delivery.
        this.host.emitSpeakDone({
          id: decision.id,
          ok: settlement?.ok ?? false,
          cancelled: settlement?.cancelled ?? (turn.abort.signal.aborted && !output?.text.midTurnBlocked),
          ...(settlement?.captionOnly ? { captionOnly: true } : {}),
          firstAudioMs: playback.firstAccepted === null ? null : playback.firstAccepted - turn.started,
        })
      } finally {
        output?.dispose()
        // An operator clear or revocation during publication can still cancel a pending retry.
        const retry = shouldRetryPaid(turn, !!output?.text.blocked, this.host.canRetryPaid())
        this.host.settled(turn, settlement?.paidOutcome ?? 'failed', retry)
      }
    }
  }
}
