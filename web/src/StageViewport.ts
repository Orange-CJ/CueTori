import type { Bus, LocalEvents } from './bus'

export const STAGE_REF_HEIGHT = 1080

/** Common camera coordinates and gestures for Canvas 2D and WebGL. */
export abstract class StageViewport {
  protected activeUrl = ''
  protected pan = { panX: 0, panY: 0, zoom: 1 }
  protected unbindPointer: (() => void) | null = null
  protected dragging = false
  protected deferredViewport: LocalEvents['viewport'] | null = null
  protected selfUpdatingViewport = false

  protected constructor(protected readonly bus: Bus) {}
  protected abstract get hasModel(): boolean
  protected abstract get logicalHeight(): number
  protected abstract place(): void

  protected capturePreview(canvas: HTMLCanvasElement): void {
    if (!this.hasModel || !canvas.height || !canvas.width) return
    const preview = document.createElement('canvas')
    const scale = Math.min(1, 768 / Math.max(canvas.width, canvas.height))
    preview.width = Math.max(1, Math.round(canvas.width * scale))
    preview.height = Math.max(1, Math.round(canvas.height * scale))
    const ctx = preview.getContext('2d')
    if (!ctx) return
    ctx.drawImage(canvas, 0, 0, preview.width, preview.height)
    this.bus.emit('stage_preview', {
      width: canvas.width, height: canvas.height,
      modelId: this.activeUrl,
      viewport: { ...this.pan },
      image: preview.toDataURL('image/webp', 0.92),
    })
  }

  protected receiveViewport(e: LocalEvents['viewport']): void {
    if (this.selfUpdatingViewport || (e.modelId !== undefined && this.activeUrl !== '' && e.modelId !== this.activeUrl)) return
    if (this.dragging) {
      // A failed save may roll back while the pointer is still captured.
      this.deferredViewport = e
      return
    }
    this.pan = { panX: e.panX, panY: e.panY, zoom: e.zoom }
    this.place()
  }
  protected enablePointerControls(canvas: HTMLCanvasElement): void {
    canvas.style.cursor = 'grab'
    canvas.style.touchAction = 'none'
    let pointerId = -1
    let startX = 0
    let startY = 0
    let originPanX = 0
    let originPanY = 0
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
    const commit = (panX: number, panY: number, zoom: number) => {
      this.deferredViewport = null
      this.pan = {
        panX: Math.round(clamp(panX, -2000, 2000)),
        panY: Math.round(clamp(panY, -2000, 2000)),
        zoom: Math.round(clamp(zoom, 0.1, 5) * 100) / 100,
      }
      this.place()
      this.selfUpdatingViewport = true
      try {
        this.bus.emit('viewport', { ...this.pan, ...(this.activeUrl ? { modelId: this.activeUrl } : {}) })
      } finally {
        this.selfUpdatingViewport = false
      }
    }
    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || !this.hasModel) return
      this.dragging = true
      this.deferredViewport = null
      pointerId = event.pointerId
      startX = event.clientX
      startY = event.clientY
      originPanX = this.pan.panX
      originPanY = this.pan.panY
      canvas.setPointerCapture(pointerId)
      canvas.style.cursor = 'grabbing'
    }
    const onMove = (event: PointerEvent) => {
      if (!this.dragging || event.pointerId !== pointerId) return
      const factor = STAGE_REF_HEIGHT / Math.max(this.logicalHeight, 1)
      commit(
        originPanX + (event.clientX - startX) * factor,
        originPanY + (event.clientY - startY) * factor,
        this.pan.zoom
      )
    }
    const onUp = (event: PointerEvent) => {
      if (!this.dragging || event.pointerId !== pointerId) return
      this.dragging = false
      if (this.deferredViewport) {
        this.receiveViewport(this.deferredViewport)
        this.deferredViewport = null
      }
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
      canvas.style.cursor = 'grab'
    }
    const onWheel = (event: WheelEvent) => {
      if (!this.hasModel) return
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const factor = STAGE_REF_HEIGHT / Math.max(rect.height, 1)
      const mx = (event.clientX - rect.left - rect.width / 2) * factor
      const my = (event.clientY - rect.top - rect.height / 2) * factor
      const prevZoom = this.pan.zoom
      const nextZoom = clamp(prevZoom * Math.exp(-event.deltaY * 0.0012), 0.1, 5)
      const ratio = nextZoom / prevZoom
      commit(mx - (mx - this.pan.panX) * ratio, my - (my - this.pan.panY) * ratio, nextZoom)
    }
    const onDoubleClick = () => {
      if (!this.hasModel) return
      commit(0, 0, 1)
    }
    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
    canvas.addEventListener('lostpointercapture', onUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('dblclick', onDoubleClick)
    this.unbindPointer = () => {
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      canvas.removeEventListener('lostpointercapture', onUp)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDoubleClick)
    }
  }
}
