import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isVtsStatus, type VtsStatus } from '../contracts/index'
import { vtsReleaseUnconfirmed } from '../contracts/shutdown.mjs'
import { checkVtsProfile } from '../tools/vts-bridge/profile.mjs'

// Only loaded for --renderer vts. The bridge is a read-only stage client, never an audio consumer.
export class VtsRenderer {
  private child?: ChildProcess
  private retry?: NodeJS.Timeout
  // A replacement can stop cleanly before it has validated the model and injected a frame.
  private pendingExit?: Error | 'unconfirmed'
  private closing?: Promise<void | 'unconfirmed'>
  status: VtsStatus = { state: 'connecting' }

  private constructor(private dir: string, private port: number) {}

  static async load(dir: string, port: number) {
    await checkVtsProfile(dir, port)
    return new VtsRenderer(dir, port)
  }

  start() {
    if (this.closing || this.child) return
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|TEMP|TMP|USERPROFILE|HOME|ELECTRON_RUN_AS_NODE)$/i.test(key)))
    try {
      const entry = fileURLToPath(new URL('../tools/vts-bridge/main.ts', import.meta.url))
      const child = spawn(process.execPath,
        ['--import', 'tsx', entry, '--managed', '--runtime-dir', this.dir, '--stage-port', String(this.port)], {
          windowsHide: true, env,
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        })
      this.child = child
      child.on('message', message => {
        if (this.closing || child !== this.child) return
        if (!isVtsStatus(message)) return console.error('vts.invalid_status')
        if (message.state === 'ready') this.pendingExit = undefined
        this.status = { state: message.state, fps: message.fps }
      })
      // The parent can lose IPC without receiving close. Reap each generation once.
      const finished = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.child !== child) return
        this.child = undefined
        if (child.pid) this.recordExit(code, signal)
        this.restart(`exit ${code} ${signal}`)
      }
      child.once('exit', finished)
      child.once('close', finished)
      child.on('error', error => {
        console.error('vts.process', String(error))
        if (child.pid === undefined) finished(null, null)
      })
    } catch (error) { this.restart(String(error)) }
  }

  private restart(reason: string) {
    // Even a zero exit before our stop request leaves release unconfirmed.
    this.pendingExit ??= 'unconfirmed'
    this.status = { state: 'error' }
    console.error('vts.restart', reason)
    this.retry = setTimeout(() => this.start(), 10_000).unref()
  }

  close() {
    return this.closing ??= this.stop()
  }

  private recordExit(code: number | null, signal: NodeJS.Signals | null, forced = false) {
    if (forced || signal || (code !== 0 && code !== vtsReleaseUnconfirmed))
      this.pendingExit = Error(`VTS bridge did not stop cleanly (code=${code}, signal=${signal}, forced=${forced})`)
    else if (code === vtsReleaseUnconfirmed) this.pendingExit ??= 'unconfirmed'
  }

  private async stop(): Promise<void | 'unconfirmed'> {
    clearTimeout(this.retry)
    const child = this.child
    this.child = undefined // Shutdown owns this child now, including synchronous exit events.
    if (child?.pid) {
      if (child.exitCode !== null || child.signalCode !== null) this.recordExit(child.exitCode, child.signalCode)
      else await this.stopChild(child)
    }
    if (this.pendingExit instanceof Error) throw this.pendingExit
    return this.pendingExit
  }

  private async stopChild(child: ChildProcess) {
    let forced = false
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer)
        child.off('exit', done)
        child.off('close', done)
        resolve([code, signal])
      }
      // An in-flight expression and its release can each take 2.5 s.
      let timer = setTimeout(() => {
        forced = true
        console.warn('vts.shutdown_timeout')
        timer = setTimeout(() => {
          child.off('exit', done)
          child.off('close', done)
          child.unref()
          if (child.connected) child.disconnect()
          reject(Error('VTS bridge did not confirm exit after SIGKILL'))
        }, 1000)
        try { child.kill('SIGKILL') }
        catch (error) { console.error('vts.kill', String(error)) }
      }, 6000)
      child.once('exit', done)
      child.once('close', done)
      // IPC disconnect also requests graceful cleanup. SIGTERM on Windows would skip it.
      if (child.connected) {
        try {
          child.send('stop', error => {
            if (error && child.exitCode === null && child.signalCode === null)
              console.warn('vts.stop_ipc', String(error))
          })
        } catch (error) {
          if (child.exitCode === null && child.signalCode === null)
            console.warn('vts.stop_ipc', String(error))
        }
      }
    })
    this.recordExit(code, signal, forced)
  }
}
