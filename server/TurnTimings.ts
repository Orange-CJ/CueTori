import { timingStages, type TimingHistory, type TimingStage, type TurnTiming } from '../contracts/diagnostics'

// Millisecond histograms keep the same nearest-rank convention for a diagnostic window and a whole show.
export class TurnTimings {
  private readonly samples = new Map<TimingStage, Map<number, number>>()
  private cached?: TimingHistory['percentiles']

  add(turn: TurnTiming) {
    for (const stage of timingStages) {
      const value = turn.stages[stage]
      if (value === null) continue
      let histogram = this.samples.get(stage)
      if (!histogram) this.samples.set(stage, histogram = new Map())
      histogram.set(value, (histogram.get(value) ?? 0) + 1)
    }
    this.cached = undefined
  }

  percentiles() {
    if (this.cached) return this.cached
    const result = {} as TimingHistory['percentiles']
    for (const stage of timingStages) {
      const bins = [...(this.samples.get(stage) ?? [])].sort(([a], [b]) => a - b)
      const n = bins.reduce((sum, [, count]) => sum + count, 0)
      let seen = 0
      const row: TimingHistory['percentiles'][TimingStage] = { n, p50: null, p95: null }
      for (const [ms, count] of bins) {
        seen += count
        if (seen >= Math.ceil(n * .5)) row.p50 ??= ms
        if (seen >= Math.ceil(n * .95)) { row.p95 = ms; break }
      }
      result[stage] = row
    }
    return this.cached = result
  }
}
