import { kernelGraceMs } from '../contracts/shutdown.mjs'

// Event dispatch is synchronous, but cancelling a capture can have to wait for begin.
export async function releaseControlCapture(webContents) {
  let timer
  try {
    const released = await Promise.race([
      webContents.executeJavaScript(`(() => {
        const detail = {}
        window.dispatchEvent(new CustomEvent('desktop-control-close', { detail }))
        return detail.release ?? true
      })()`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Microphone release timed out')), 1500)
      }),
    ])
    if (released !== true) throw new Error('Microphone release not confirmed')
  } finally {
    clearTimeout(timer)
  }
}

// Resolve only the managed child's result. Electron owns the platform-specific termination and log drain.
export async function stopManagedKernel(child, forceStop, audit = false) {
  if (child === null) return null
  if (!child.pid) return { error: 'spawn failed' }
  // An unexpected exit while releasing capture is not an acknowledgement of our stop.
  if (child.exitCode === 0) return { error: 'kernel exited before stop' }
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode }
  }
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  child.stdin.end('stop\n')
  const timeoutMs = kernelGraceMs(audit)
  let timer
  try {
    const result = await Promise.race([
      exited,
      new Promise(done => {
        timer = setTimeout(() => done(null), timeoutMs)
      }),
    ])
    if (result !== null) return result
  } finally {
    clearTimeout(timer)
  }
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    await forceStop(child)
  }
  // Forced termination cannot confirm that pending writes reached disk.
  return { timeoutMs }
}

export function desktopExitCode(requested, result) {
  if (result === null || result.code === 0) return requested
  return requested || (result.code ?? 1)
}
