import { spawn } from 'node:child_process'
import { unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The packaged Python supervisor owns a kill-on-close Job before launching
// Electron. Its fd 3 watches this parent even if Electron exits unexpectedly.
/**
 * @param {string} file
 * @param {string[]} args
 * @param {{signal: AbortSignal, timeout: number, env: NodeJS.ProcessEnv}} options
 * @param {{input?: string, supervise?: boolean}} [io]
 * @returns {Promise<string>}
 */
export function runVoiceProcess(file, args, { signal, timeout, env }, { input, supervise = false } = {}) {
  signal.throwIfAborted()
  return new Promise((accept, reject) => {
    const job = supervise && process.platform === 'win32'
    const child = spawn(job ? resolve('.venv/Scripts/python.exe') : file,
      job ? ['-I', '-S', resolve('workers/plugin-job.py'), file, ...args] : args, {
        env, windowsHide: true, stdio: job ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      })
    let failure, inputError, status = '', stdout = ''
    const stop = error => {
      if (failure) return
      failure = error
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const abort = () => stop(signal.reason)
    const timer = setTimeout(() => stop(new DOMException('Voice process timed out', 'TimeoutError')), timeout)
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', error => { failure ??= error })
    child.stdin.on('error', error => { inputError = error })
    child.stderr.on('error', stop).resume()
    child.stdout.on('error', stop).setEncoding('utf8').on('data', chunk => {
      if (failure) return
      stdout += chunk
      if (stdout.length > 1048576) stop(Error('Voice report too large'))
    })
    if (job && child.pid) {
      child.stdio[3].on('error', stop).on('data', chunk => { status += chunk.toString('ascii') })
    }
    // Only close guarantees the process and pipes are done. Don't let an
    // earlier EPIPE hide a native exit code or race removal of the draft.
    child.once('close', (code, killedBy) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (failure) return reject(failure)
      if (job && !/^[1-9]\d*$/u.test(status.trim())) return reject(Error('Voice supervisor failed'))
      if (code !== 0) return reject(Object.assign(Error('Voice process failed'), { code: code ?? killedBy, stdout }))
      if (inputError) return reject(inputError)
      accept(stdout)
    })
    child.stdin.end(input)
  })
}

export async function voiceCommand(args, options) {
  let output
  try {
    output = await runVoiceProcess(process.execPath, ['--import', 'tsx', ...args], options, { supervise: true })
  } catch (error) {
    if (error.code !== 1 && error.code !== 2) throw error
    let report
    try {
      report = JSON.parse(error.stdout.trim().split(/\r?\n/).at(-1))
    } catch {
      throw error
    }
    if (error.code === 1 && args[0] === 'tools/run-acceptance.ts' && report?.case === 'doctor' && report.status === 'FAIL') return report
    if (error.code === 2 && args[0] === 'tools/speak.ts' && report?.case === 'tts-speak' && report.status === 'INCOMPLETE') return report
    throw error
  }
  return JSON.parse(output.trim().split(/\r?\n/).at(-1))
}

// Windows may briefly retain a file handle after a process or pipeline closes.
export async function removeDraft(file, remove = unlink) {
  for (let retry = 0; ; retry++) {
    try {
      await remove(file)
      return
    } catch (error) {
      if (error.code === 'ENOENT') return
      if (retry === 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
        console.warn('setup.cleanup', error.code ?? error.name)
        return
      }
      await delay(50 * (retry + 1))
    }
  }
}
