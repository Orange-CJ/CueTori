import { initial } from '../../../contracts/index'
import type { Bus } from '../bus'
import type { Calibration } from '../calibration'
import type { FrameStore } from '../FrameState'
import { mouthDrive } from '../layers/Mouth'
import { Physiology } from '../layers/Physiology'
import { StageViewport, STAGE_REF_HEIGHT } from '../StageViewport'
import type { Actor, Pose } from './actor'

/** One transparent canvas. A decoded pose sheet or the built-in character owns its graphics. */
export class PngStage extends StageViewport {
  private readonly canvas = document.createElement('canvas')
  private readonly ctx: CanvasRenderingContext2D
  private readonly physiology: Physiology
  private readonly off: (() => void)[]
  private readonly resize: ResizeObserver
  private readonly pose: Pose = {
    tag: 'neutral', time: 0, open: 0, talking: false, eyes: 1, lookX: 0, lookY: 0,
    thinking: false, breath: 0, bounce: 0,
  }
  private preview = false
  private capture = false
  private first = true
  private raf = 0
  private previous = 0
  private observed = 0
  private frame = 0
  private dirty = true

  constructor(
    private readonly element: HTMLElement,
    bus: Bus,
    private readonly frames: FrameStore,
    private readonly cfg: Calibration,
    private readonly actor: Actor,
    url: string,
    private readonly diagnostics: boolean,
    private readonly desktop: boolean,
    private readonly onRendered: () => void,
    interactive: boolean,
  ) {
    super(bus)
    const ctx = this.canvas.getContext('2d')
    if (!ctx) throw new Error('此环境无法创建 Canvas 2D 舞台')
    this.ctx = ctx
    this.physiology = new Physiology(cfg)
    this.activeUrl = url
    this.canvas.className = 'png-stage'
    this.canvas.style.width = this.canvas.style.height = '100%'
    this.resize = new ResizeObserver(() => {
      this.dirty = true
      this.capture = this.preview
    })
    this.resize.observe(element)
    this.off = [
      bus.on('viewport', value => this.receiveViewport(value)),
      bus.on('preview_request', () => { this.preview = this.capture = true }),
      bus.on('preview_stop', () => { this.preview = this.capture = false }),
    ]
    if (interactive) this.enablePointerControls(this.canvas)
    element.appendChild(this.canvas)
    this.raf = requestAnimationFrame(this.tick)
  }

  protected get hasModel() { return true }
  protected get logicalHeight() { return this.element.clientHeight }
  protected place() { this.dirty = true }
  get currentModelUrl() { return this.activeUrl }

  private readonly tick = (now: number) => {
    this.raf = requestAnimationFrame(this.tick)
    const elapsed = this.previous ? now - this.previous : 0
    if (!this.dirty && elapsed < 32) return
    this.previous = now
    const dt = Math.min(elapsed / 1000, initial.maxDtSec)
    const frame = this.frames.frame(now, dt, this.physiology.step(dt))
    const p = this.pose
    p.tag = frame.emotion.tag
    p.time = frame.time
    p.eyes = frame.eyeGate
    p.thinking = frame.thinking
    const [x, y] = this.cfg.gaze[frame.gaze_target]
    const follow = -Math.expm1(-dt / 0.11)
    p.lookX += (x - p.lookX) * follow
    p.lookY += (y - p.lookY) * follow
    p.breath = Math.sin(p.time * 2 * Math.PI / this.cfg.breathPeriodSec) * this.cfg.idleEnergy
    p.open = mouthDrive(frame, this.cfg.noiseFloor).open
    p.talking = p.open > (p.talking ? 0.16 : 0.32)
    p.bounce += (p.open - p.bounce) * -Math.expm1(-dt / 0.085)

    const { canvas, ctx, actor } = this
    const w = this.element.clientWidth, h = this.logicalHeight
    if (w === 0 || h === 0) return
    const resolution = this.desktop ? devicePixelRatio : 1
    const width = Math.round(w * resolution), height = Math.round(h * resolution)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    this.dirty = false
    ctx.clearRect(0, 0, width, height)
    const scale = Math.min(width / actor.width, height / actor.height) * 0.86 * this.pan.zoom
    const unit = height / STAGE_REF_HEIGHT
    ctx.save()
    ctx.translate(width / 2 + this.pan.panX * unit, height / 2 + this.pan.panY * unit)
    ctx.scale(scale, scale)
    ctx.translate(-actor.width / 2, -actor.height / 2)
    actor.draw(ctx, p)
    ctx.restore()
    if (this.first) {
      this.first = false
      this.onRendered()
    }
    if (this.capture) {
      this.capture = false
      this.capturePreview(canvas)
    }
    this.frame++
    if (this.diagnostics && now - this.observed >= 100) {
      this.observed = now
      this.bus.emit('render_sample', {
        at: Date.now(), frame: this.frame, rms: frame.audio.rms, speech: frame.speech,
        mouthOpen: p.open, mouthForm: 0, model: this.activeUrl, canvasWidth: width, canvasHeight: height,
        envelopeQueued: this.frames.envelope.queued, envelopeActive: this.frames.envelope.active,
        face: { eyeGate: p.eyes, talking: Number(p.talking), lookX: p.lookX, lookY: p.lookY },
        masks: { contexts: 0, highPrecision: false, bufferSize: 0, webgl: 'Canvas 2D' },
        resolution, logicalWidth: w, logicalHeight: h, devicePixelRatio, fps: elapsed ? 1000 / elapsed : 0,
      })
    }
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.resize.disconnect()
    this.unbindPointer?.()
    for (const off of this.off) off()
    this.actor.dispose()
    this.canvas.remove()
  }
}
