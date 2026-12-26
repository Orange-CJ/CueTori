import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { WebSocket, type RawData } from 'ws'
import { vtsCloseMs, vtsHandshakeMs, vtsRequestMs } from '../../contracts/vts.mjs'
import { isRecord } from '../../server/types'
import { readVtsToken, validateVtsToken } from './profile.mjs'

const plugin = { pluginName: 'CueTori Stage Bridge', pluginDeveloper: 'CueTori' }
// ws 8.23 destroys the socket after closeTimeout if the peer never replies.
export const bridgeSocketOptions = { handshakeTimeout: vtsHandshakeMs, closeTimeout: vtsCloseMs, perMessageDeflate: false }
type Data = Record<string, unknown>
type Pending = { type: string; finish: (result: Data | Error) => void }

// An explicit refusal is different from losing the reply to a write VTS may have applied.
export class VtsApiError extends Error {}
export class VtsTimeoutError extends Error {}
export class VtsModelChangedError extends Error {}

// The three VTS queries are separate snapshots. Never mix different avatars.
export function checkResponseModel(data: Data, modelID: string) {
  if (data.modelLoaded !== true || data.modelID !== modelID)
    throw new VtsModelChangedError('The VTS model changed or was unloaded. Retry with the target model loaded.')
}

export class Vts {
  private serial = 0
  private pending = new Map<string, Pending>()
  private changedModel = false
  private constructor(private socket: WebSocket, signal: AbortSignal) {
    socket.on('message', raw => {
      try { this.receive(raw) }
      catch (error) {
        console.error('vts.protocol', String(error))
        socket.terminate()
      }
    })
    socket.on('error', err => { if (!signal.aborted) console.error('vts.socket', err.message) })
    socket.on('close', () => {
      for (const entry of this.pending.values()) entry.finish(Error('VTS disconnected'))
    })
  }

  static async connect(port: number, signal: AbortSignal) {
    signal.throwIfAborted()
    const ws = new WebSocket('ws://127.0.0.1:' + port, {
      ...bridgeSocketOptions, maxPayload: 2 ** 21,
    })
    const client = new Vts(ws, signal)
    try {
      await once(ws, 'open', { signal })
      return client
    } catch (error) {
      client.close()
      // ws 8.23 exposes no error code for the opening handshake deadline.
      if (error instanceof Error && error.message === 'Opening handshake has timed out')
        throw new VtsTimeoutError(error.message, { cause: error })
      throw error
    }
  }

  get open() { return this.socket.readyState === WebSocket.OPEN }
  get modelChanged() { return this.changedModel }
  close() {
    if (this.open) this.socket.close(1000)
    else if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate()
  }

  async finishPreflight() {
    if (!this.open) throw Error('VTS disconnected during preflight')
    // A model event can follow the last response in the same batch of frames.
    const closed = once(this.socket, 'close')
    this.close()
    const [code] = await closed
    if (this.changedModel) throw new VtsModelChangedError('VTS model changed during preflight')
    // ws reports an empty close frame as 1005 and a missing frame as 1006.
    if (code === 1006) return false
    if (code !== 1000 && code !== 1005) throw Error('VTS closed during preflight: ' + code)
    return true
  }

  private receive(raw: RawData) {
    const msg: unknown = JSON.parse(raw.toString())
    if (!isRecord(msg) || msg.apiName !== 'VTubeStudioPublicAPI' || msg.apiVersion !== '1.0')
      throw Error('Unexpected VTS reply')
    // A model switch invalidates the bindings, including a reload of the same model.
    if (msg.messageType === 'ModelLoadedEvent') {
      this.changedModel = true
      console.warn('vts.model_changed')
      this.close()
      return
    }
    if (typeof msg.requestID !== 'string') return
    const entry = this.pending.get(msg.requestID)
    if (!entry) return
    if (msg.messageType === 'APIError') {
      const id = isRecord(msg.data) ? Number(msg.data.errorID) : NaN
      entry.finish(new VtsApiError(entry.type + ' API error ' + id))
    } else if (msg.messageType !== entry.type + 'Response' || !isRecord(msg.data)) {
      entry.finish(Error('Invalid response to ' + entry.type))
    } else entry.finish(msg.data)
  }

  request(type: string, data: Data = {}, timeout: number = vtsRequestMs): Promise<Data> {
    if (!this.open || this.pending.size >= 8) return Promise.reject(Error('VTS not available'))
    const requestID = String(++this.serial)
    const json = JSON.stringify({ apiName: 'VTubeStudioPublicAPI', apiVersion: '1.0',
      messageType: type + 'Request', requestID, data })
    return new Promise((resolve, reject) => {
      const finish = (result: Data | Error) => {
        if (!this.pending.delete(requestID)) return
        clearTimeout(timer)
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      const timer = setTimeout(() => finish(new VtsTimeoutError(type + ' timeout')), timeout)
      this.pending.set(requestID, { type, finish })
      this.socket.send(json, err => { if (err) finish(err) })
    })
  }

  async authenticate(file: string, pair = false) {
    let token: string
    if (pair) {
      console.info('请在目标 VTube Studio 窗口确认 CueTori Stage Bridge。')
      token = validateVtsToken((await this.request('AuthenticationToken', plugin, 120000)).authenticationToken)
    } else token = await readVtsToken(file)
    const result = await this.request('Authentication', { ...plugin, authenticationToken: token })
    if (result.authenticated !== true) throw Error('VTS authorization failed. Pair again with a fresh token file.')
    if (pair) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, token, { flag: 'wx', mode: 0o600 })
    }
  }
}
