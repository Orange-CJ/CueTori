import { createInterface } from 'node:readline'

const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'hello') {
    if (frame.apiVersion !== 1) throw new Error(`Unsupported plugin API ${frame.apiVersion}`)
    send({ type: 'ready', apiVersion: 1 })
  } else if (frame.type === 'context.request') {
    const match = frame.tags[0] === 'chat' && frame.text === "What is today's topic?"
    send({
      type: 'context.result', requestId: frame.requestId,
      entries: match ? ["Today's topic is the night sky."] : [],
    })
  }
}
