import { timing } from '../../contracts/index'
import { BIRD_MODEL, decodeStageModelPath, isPngModel } from '../../contracts/modelAssets.mjs'
import type { Bus, LocalEvents } from './bus'
import type { Calibration } from './calibration'
import type { FrameStore } from './FrameState'
import type { Live2DHost } from './Live2DHost'
import type { StageHostHandle } from './stageController'
import { loadPngActor } from './png/actor'
import { PngStage } from './png/PngStage'

/** Keep the last working renderer visible until the selected model has loaded. */
export function createStageHost(
  stage: HTMLElement,
  bus: Bus,
  frames: FrameStore,
  calibration: Calibration,
  demo: boolean,
  desktop: boolean,
  onRendered: () => void,
  interactive: boolean
): StageHostHandle & { destroy(): void } {
  let png: PngStage | null = null
  let live: { host: Live2DHost; surface: HTMLElement } | null = null
  let pending: {
    url: string
    abort: AbortController
    result: Promise<boolean>
    viewport?: LocalEvents['viewport']
  } | null = null
  let preview = false
  let clock = 0
  const placeholder = document.createElement('div')
  placeholder.className = 'stage-empty'
  placeholder.textContent = '等待角色'
  if (interactive) stage.appendChild(placeholder)
  const emptyFrame = (now: number) => {
    frames.advancePlayback(now)
    clock = requestAnimationFrame(emptyFrame)
  }
  clock = requestAnimationFrame(emptyFrame)

  const disposeLive = () => {
    if (!live) return
    live.host.destroy()
    live.surface.remove()
    live = null
  }
  const cancelPendingLoadIfNot = (keep: string) => {
    if (!pending || pending.url === keep) return
    pending.abort.abort()
    pending = null
    live?.host.cancelPendingLoadIfNot(keep)
    if (!live?.host.currentModelUrl) disposeLive()
  }
  const mount = async (url: string, request: AbortController) => {
    if (decodeStageModelPath(url) === null) throw new Error('角色路径无效')
    if (isPngModel(url)) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timing.modelLoadMs)])
      const actor = url === BIRD_MODEL
        ? (await import('./png/bird')).bird
        : await loadPngActor(url, signal)
      let next
      try {
        signal.throwIfAborted()
        next = new PngStage(stage, bus, frames, calibration, actor, url, demo, desktop, onRendered, interactive)
      } catch (error) {
        actor.dispose()
        throw error
      }
      png?.destroy()
      png = next
      disposeLive()
    } else {
      if (!live) {
        const { Live2DHost } = await import('./Live2DHost')
        request.signal.throwIfAborted()
        const surface = document.createElement('div')
        Object.assign(surface.style, { position: 'absolute', inset: '0', visibility: 'hidden' })
        stage.appendChild(surface)
        try {
          live = { surface, host: new Live2DHost(surface, bus, frames, calibration, demo, desktop, onRendered, interactive, () => live?.host) }
        } catch (error) {
          surface.remove()
          console.error('Live2D renderer unavailable', error)
          throw new Error('Live2D 舞台初始化失败，请检查 WebGL 支持')
        }
      }
      const loaded = await live.host.load(url)
      if (request.signal.aborted) return false
      if (!loaded) {
        if (!live.host.currentModelUrl) disposeLive()
        return false
      }
      live.surface.style.visibility = ''
      png?.destroy()
      png = null
    }
    // Apply directly so the controller doesn't treat the replay as a new gesture.
    if (pending?.viewport) (png ?? live?.host)?.receiveViewport(pending.viewport)
    cancelAnimationFrame(clock)
    placeholder.hidden = true
    if (preview) bus.emit('preview_request', undefined)
    return true
  }

  function load(url: string): Promise<boolean> {
    if (pending?.url === url) return pending.result
    cancelPendingLoadIfNot(url)
    const abort = new AbortController()
    const result = mount(url, abort).catch(error => {
      if (!abort.signal.aborted) {
        bus.emit('resource_error', {
          code: 'model_load',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    }).finally(() => {
      if (pending?.abort === abort) pending = null
    })
    pending = { url, abort, result }
    return result
  }
  function unload() {
    cancelPendingLoadIfNot('')
    png?.destroy()
    png = null
    disposeLive()
    placeholder.hidden = false
    cancelAnimationFrame(clock)
    clock = requestAnimationFrame(emptyFrame)
  }
  const current = () => png?.currentModelUrl ?? live?.host.currentModelUrl ?? ''
  const off = [
    // A direct load_model can publish framing before the renderer exists.
    bus.on('viewport', value => {
      if (pending && (value.modelId === undefined || value.modelId === pending.url)) pending.viewport = value
    }),
    bus.on('preview_request', () => { preview = true }),
    bus.on('preview_stop', () => { preview = false }),
    bus.on('load_model', ({ url }) => {
      if (!url) unload()
      else if (url === current()) cancelPendingLoadIfNot(url)
      else void load(url)
    }),
  ]
  return {
    get currentModelUrl() { return current() },
    load, unload, cancelPendingLoadIfNot,
    destroy() {
      for (const dispose of off) dispose()
      unload()
      cancelAnimationFrame(clock)
      placeholder.remove()
    },
  }
}
