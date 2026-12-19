import {
  MAX_MODEL_JSON_BYTES, MAX_PNG_BYTES, MAX_PNG_PIXELS, parsePngModel, readPngSize,
} from '../../../contracts/modelAssets.mjs'
import type { EmotionTag } from '../../../contracts/index'

export interface Pose {
  tag: EmotionTag
  time: number
  open: number
  talking: boolean
  eyes: number
  lookX: number
  lookY: number
  thinking: boolean
  breath: number
  bounce: number
}

export interface Actor {
  width: number
  height: number
  draw(ctx: CanvasRenderingContext2D, pose: Pose): void
  dispose(): void
}

async function fetchBytes(url: URL, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { mode: 'same-origin', redirect: 'error', signal })
  if (!response.ok || !response.body) throw new Error(`读取 ${url.pathname} 失败（HTTP ${response.status}）`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      throw new Error('文件过大 ' + url.pathname)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

// The server validates on commit, but a trial render always precedes that commit.
export async function loadPngActor(path: string, signal: AbortSignal): Promise<Actor> {
  const url = new URL(path, location.origin)
  const json = await fetchBytes(url, MAX_MODEL_JSON_BYTES, signal)
  const { poses, required, back, front } = parsePngModel(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)))
  const sprites = new Map<string, ImageBitmap>()
  const dispose = () => {
    for (const bitmap of sprites.values()) bitmap.close()
    sprites.clear()
  }
  let width = 0, height = 0
  try {
    for (const key of required) {
      signal.throwIfAborted()
      const asset = new URL(key.split('/').map(encodeURIComponent).join('/'), url)
      const bytes = await fetchBytes(asset, MAX_PNG_BYTES, signal)
      const size = readPngSize(bytes, bytes.length)
      if (width && (width !== size.width || height !== size.height)) throw new Error('PNG 画布尺寸不一致')
      width = size.width
      height = size.height
      if (required.length * width * height > MAX_PNG_PIXELS) throw new Error('PNG 角色总像素过多')
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { imageOrientation: 'none' })
      sprites.set(key, image)
      signal.throwIfAborted()
      if (image.width !== width || image.height !== height) throw new Error('PNG 解码尺寸异常')
    }
    return {
      width, height, dispose,
      draw(ctx, p) {
        const face = poses[p.tag] ?? poses.neutral
        const speaking = p.talking ? face.talk ?? poses.neutral.talk : face.idle
        const closed = p.talking ? face.talkBlink : face.blink
        const key = p.eyes < 0.5 && closed ? closed : speaking
        if (back) ctx.drawImage(sprites.get(back)!, 0, 0)
        ctx.save()
        ctx.translate(width * p.lookX * 0.018, -height * (p.lookY * 0.012 + p.bounce * 0.026))
        ctx.translate(width / 2, height)
        ctx.rotate((p.lookX + (p.thinking ? -0.8 : 0)) * 0.035)
        ctx.scale(1 - p.breath * 0.004, 1 + p.breath * 0.009)
        ctx.drawImage(sprites.get(key)!, -width / 2, -height)
        ctx.restore()
        if (front) ctx.drawImage(sprites.get(front)!, 0, 0)
      },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
