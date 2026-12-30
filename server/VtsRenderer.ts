import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isVtsStatus, type VtsStatus } from '../contracts/index'
import { vtsChangeMs } from '../contracts/vts.mjs'
import { vtsReleaseUnconfirmed } from '../contracts/shutdown.mjs'
import { checkVtsProfile } from '../tools/vts-bridge/profile.mjs'

type ChangeState = 'preparing' | 'prepared' | 'unconfirmed' | 'resuming'
type ChangeReply = 'prepared' | 'unconfirmed' | 'ready' | 'lost'
type HoldSpeech = () => Promise<() => void>

async function requestHold(hold: HoldSpeech) {
  try { return await hold() }
  catch {
    console.warn('vts.cutoff_failed')
    return null
  }
}

// Only loaded for --renderer vts. The bridge is a read-only stage client, never an audio consumer.
export class VtsRenderer {
  private child?: ChildProcess
  private retry?: NodeJS.Timeout
  // A replacement can stop cleanly before it has validated the model and injected a frame.
  private pendingExit?: Error | 'unconfirmed'
  private closing?: Promise<void | 'unconfirmed'>
  private workerStatus: VtsStatus = { state: 'connecting' }
  private change?: ChangeState
  private releaseSpeech?: () => void
  private reply?: (state: ChangeReply) => void

  get status(): VtsStatus {
    return this.change ? { state: this.change } : this.workerStatus
  }

  private constructor(private dir: string, private port: number) {}

  static async load(dir: string, port: number) {
    await checkVtsProfile(dir, port)
    return new VtsRenderer(dir, port)
  }

  start() {
    if (this.closing || this.child || this.change) return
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
        this.workerStatus = { state: message.state, fps: message.fps }
        if (message.state === 'prepared' || message.state === 'unconfirmed' ||
            (message.state === 'ready' && this.change === 'resuming')) this.reply?.(message.state)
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
    this.workerStatus = { state: 'error' }
    // Only a dispatched change can have parked the pinned model. Losing the
    // bridge while waiting for audio is still an ordinary renderer exit.
    if (this.releaseSpeech) {
      this.change = 'unconfirmed'
      this.reply?.('lost')
      console.error('vts.change_interrupted', reason)
      return
    }
    this.change = undefined
    console.error('vts.restart', reason)
    this.retry = setTimeout(() => this.start(), 10_000).unref()
  }

  async changeModel(action: 'prepare' | 'resume' | 'check', holdSpeech: HoldSpeech) {
    const child = this.child
    if (this.closing || !child?.connected) return 'lost'
    if (action === 'check') return this.change === 'prepared' ? 'prepared' : 'busy'
    if (action === 'prepare') {
      if (this.status.state !== 'ready') return 'busy'
      this.change = 'preparing'
      const hold = requestHold(holdSpeech)
      let timer: NodeJS.Timeout | undefined
      const release = await Promise.race([hold, new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), 4000)
      })])
      clearTimeout(timer)
      const connected = this.child === child && child.connected
      // The process can stay connected while the VTS or stage socket drops.
      if (!release || !connected || this.workerStatus.state !== 'ready') {
        // No prepare was sent. A late stop belongs to this request, even after an exit.
        void hold.then(lateRelease => {
          if (this.child === child) this.change = undefined
          lateRelease?.()
        }).catch(() => console.error('vts.speech_resume_failed'))
        if (!connected) return 'lost'
        return release ? 'busy' : 'audio'
      }
      this.releaseSpeech = release
    } else {
      if (this.change !== 'prepared' && this.change !== 'unconfirmed') return 'busy'
      this.change = 'resuming'
    }
    const result = await new Promise<ChangeReply>(resolve => {
      const done = (state: ChangeReply) => {
        if (this.reply !== done) return
        this.reply = undefined
        clearTimeout(timer)
        resolve(state)
      }
      const timer = setTimeout(() => done('lost'), vtsChangeMs)
      this.reply = done
      try { child.send(action, error => { if (error) done('lost') }) }
      catch { done('lost') }
    })
    if (result === 'lost' || this.child !== child) {
      this.change = 'unconfirmed'
      // Never let a timed-out request resume injection behind the operator's back.
      if (this.child === child) {
        this.pendingExit ??= 'unconfirmed'
        void this.close().catch(() => console.error('vts.change_stop_failed'))
      }
      return 'lost'
    }
    this.change = result === 'ready' ? undefined : result
    if (result === 'ready') {
      const release = this.releaseSpeech
      this.releaseSpeech = undefined
      release?.()
    }
    return result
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
    this.reply?.('lost')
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
