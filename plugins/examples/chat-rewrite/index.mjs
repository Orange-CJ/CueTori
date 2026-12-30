import { createInterface } from 'node:readline'

const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'hello') {
    if (frame.apiVersion !== 1) throw new Error(`Unsupported plugin API ${frame.apiVersion}`)
    send({ type: 'ready', apiVersion: 1 })
  } else if (frame.type === 'event.filter') {
    const { event, requestId } = frame
    if (event.tags[0] === 'chat' && event.text === '!topic') {
      send({ type: 'event.result', requestId, action: 'replace', text: "What is today's topic?" })
    } else {
      send({ type: 'event.result', requestId, action: 'pass' })
    }
  }
}
