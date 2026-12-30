// Read-only check on demand. No OBS credentials or polling in the kernel.
import { createHash } from 'node:crypto'
import { on } from 'node:events'
import { parseArgs } from 'node:util'
import { WebSocket } from 'ws'
import { isRecord } from '../../server/types'
import { bridgeSocketOptions } from './api'
import preset from './spout.json'

const { values: { port, source, sender } } = parseArgs({
  options: {
    port: { type: 'string', default: '4455' }, source: { type: 'string' },
    sender: { type: 'string', default: preset.inputSettings.spoutsenders },
  },
})
if (!/^\d+$/.test(port) || +port < 1 || +port > 65535 || !source?.trim() || !sender.trim())
  throw Error('Expected --source <OBS source name> [--sender <Spout sender>] [--port <OBS WebSocket port>]')

const near = (v: unknown, expected: number, tolerance: number) =>
  typeof v === 'number' && Math.abs(v - expected) <= tolerance

const socket = new WebSocket('ws://127.0.0.1:' + port, {
  ...bridgeSocketOptions, maxPayload: 1024 * 1024,
})
const messages = on(socket, 'message', { signal: AbortSignal.timeout(10000), close: ['close'] })
async function receive(op: number) {
  for (;;) {
    const next = await messages.next()
    if (next.done) throw Error('OBS closed the connection. Check the WebSocket password.')
    const message: unknown = JSON.parse(next.value[0].toString())
    if (isRecord(message) && message.op === 5) continue // Unsolicited OBS event, not a reply.
    if (!isRecord(message) || message.op !== op || !isRecord(message.d)) throw Error('Unexpected OBS response')
    return message.d
  }
}
async function get(requestType: string, requestData: object = {}) {
  socket.send(JSON.stringify({ op: 6, d: { requestType, requestData, requestId: requestType } }))
  const response = await receive(7)
  if (response.requestId !== requestType || !isRecord(response.requestStatus) ||
      response.requestStatus.result !== true || !isRecord(response.responseData))
    throw Error('OBS request failed: ' + requestType)
  return response.responseData
}

try {
  const { authentication: challenge } = await receive(0)
  let authentication
  if (challenge !== undefined) {
    const password = process.env.OBS_WEBSOCKET_PASSWORD
    if (!password) throw Error('Set OBS_WEBSOCKET_PASSWORD for this process')
    if (!isRecord(challenge) || typeof challenge.salt !== 'string' || typeof challenge.challenge !== 'string')
      throw Error('Invalid OBS challenge')
    const hash = (text: string) => createHash('sha256').update(text).digest('base64')
    authentication = hash(hash(password + challenge.salt) + challenge.challenge)
  }
  socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0, authentication } }))
  await receive(2)
  const { inputKind, inputSettings } = await get('GetInputSettings', { inputName: source })
  if (inputKind !== preset.inputKind || !isRecord(inputSettings) || inputSettings.spoutsenders !== sender ||
      inputSettings.compositemode !== preset.inputSettings.compositemode)
    throw Error('Expected Spout2 Capture / ' + sender + ' / Premultiplied Alpha')
  const { propertyItems } = await get('GetInputPropertiesListPropertyItems',
    { inputName: source, propertyName: 'spoutsenders' })
  if (!Array.isArray(propertyItems) || !propertyItems.some(p => p?.itemValue === sender && p.itemEnabled !== false))
    throw Error('Spout sender unavailable: ' + sender)
  const { currentProgramSceneName: sceneName } = await get('GetCurrentProgramScene')
  const { sceneItems } = await get('GetSceneItemList', { sceneName })
  const items = Array.isArray(sceneItems) && sceneItems.filter(i => i?.sourceName === source && i.sceneItemEnabled === true)
  if (!items || items.length !== 1) throw Error('Expected one enabled source directly in the program scene')
  const t = items[0].sceneItemTransform
  if (!isRecord(t) || typeof t.sourceWidth !== 'number' || typeof t.sourceHeight !== 'number' ||
      t.sourceWidth <= 0 || t.sourceHeight <= 0 || !near(t.scaleX, 1, 1e-5) || !near(t.scaleY, 1, 1e-5) ||
      !near(t.width, t.sourceWidth, 0.1) || !near(t.height, t.sourceHeight, 0.1))
    throw Error('No texture or non-native scale. Check 1:1 sizing in OBS.')
  console.log(JSON.stringify({ sender, width: t.sourceWidth, height: t.sourceHeight, alpha: 'premultiplied', scale: 1 }))
} finally {
  if (socket.readyState === WebSocket.OPEN) socket.close(1000)
  else if (socket.readyState === WebSocket.CONNECTING) socket.terminate()
}
