import { openSession, type SessionOptions } from './session'

// This process has one lifetime and one owner. No live server, listener or config loader.
if (!process.send || !process.argv[2]) throw Error('Private desktop channel required')
const controller = new AbortController()
let opening: ReturnType<typeof openSession> | undefined
let running: Awaited<ReturnType<typeof openSession>> | undefined
let timer: ReturnType<typeof setInterval> | undefined
let previous = ''
function send(message: object) {
  if (process.connected) process.send!(message)
}
function update() {
  if (!running || controller.signal.aborted) return
  const snapshot = running.snapshot()
  const key = JSON.stringify(snapshot)
  if (previous === key) return
  previous = key
  send({ type: 'snapshot', snapshot })
}

async function stop() {
  if (controller.signal.aborted) return
  controller.abort()
  clearInterval(timer)
  try {
    const session = await opening?.catch(e => {
      if (e?.message === 'audio_close') throw e
    })
    await session?.stop()
    send({ type: 'stopped' })
  } catch {
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
}

process.once('disconnect', stop)
process.on('message', async (message: { type: string; options: SessionOptions; action: unknown }) => {
  if (controller.signal.aborted) return
  if (message.type === 'stop') return stop()
  if (message.type === 'start' && !opening) {
    try {
      opening = openSession(message.options, process.argv[2], controller.signal)
      running = await opening
      if (controller.signal.aborted) return
      timer = setInterval(update, 120)
      send({ type: 'ready' })
      update()
    } catch (error) {
      const code = error instanceof Error && ['model_config', 'audio_config', 'audio_device', 'audio_tts', 'audio_close'].includes(error.message)
        ? error.message : 'start_failed'
      send({ type: 'failed', code })
      await stop()
    }
  } else if (message.type === 'action' && running) {
    try {
      await running.send(message.action)
      update()
    } catch { send({ type: 'invalid' }) }
  }
})
