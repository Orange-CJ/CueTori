import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { checkLocalDirectory } from './locale.mjs'

// Keep live credentials out of the child. Only local synthesis needs CUDA discovery.
export async function startWorker(base, options, notify) {
  checkLocalDirectory(base)
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'session-'))
  const env = { ELECTRON_RUN_AS_NODE: '1', TSX_DISABLE_CACHE: '1', PYTHONDONTWRITEBYTECODE: '1' }
  const keys = ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'SystemDrive', 'TEMP', 'TMP']
  if (options.audio) keys.push('CUDA_PATH_V12_8', 'CUDA_PATH', 'LIVE2D_CUDA_BIN', 'CUDA_VISIBLE_DEVICES')
  for (const key of keys) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  let child
  try {
    child = spawn(process.execPath, ['--import', 'tsx', 'server/playground/worker.ts', dir], {
      env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
  } catch (cause) {
    await rmdir(dir)
    throw cause
  }
  // A failed asynchronous spawn has no PID, even when Node still reports connected.
  const spawned = child.pid !== undefined
  const ready = Promise.withResolvers()
  const done = Promise.withResolvers()
  let stopping = false
  let stopped = false
  let failed = false
  let deadline = setTimeout(() => { ready.resolve('start_failed'); stop() }, options.audio ? 75000 : 12000)
  function stop() {
    if (!stopping) {
      stopping = true
      clearTimeout(deadline)
      // A worker reporting failed has already entered its own shutdown path.
      if (spawned && !failed && child.connected) child.send({ type: 'stop' })
      deadline = setTimeout(() => { child.kill(); done.resolve(false) }, 12000)
    }
    return done.promise
  }
  function reportExit() {
    if (spawned && !stopping && !failed) notify(null, 'worker_exit')
  }
  child.on('error', cause => {
    console.error('playground.worker', cause?.code ?? 'io_error')
    reportExit()
    ready.resolve('start_failed')
    stop()
  })
  child.on('message', message => {
    if (message.type === 'stopped') stopped = true
    if (stopping) return
    switch (message.type) {
      case 'ready': clearTimeout(deadline); ready.resolve(null); break
      case 'failed': failed = true; ready.resolve(message.code); break
      case 'snapshot': notify(message.snapshot); break
      case 'invalid': notify(null, 'invalid_action'); break
    }
  })
  child.once('close', async code => {
    reportExit()
    stopping = true
    clearTimeout(deadline)
    ready.resolve('start_failed')
    let clean = !spawned || (stopped && code === 0)
    try { await rmdir(dir) }
    catch { clean = false }
    done.resolve(clean)
  })
  child.once('spawn', () => {
    if (!stopping) child.send({ type: 'start', options })
  })
  return {
    ready: ready.promise, stop,
    send(action) {
      if (stopping || !child.connected) return false
      child.send({ type: 'action', action })
      return true
    },
  }
}
