/**
 * A TCP relay in front of PostgreSQL that holds every chunk for NET_DELAY_MS in each direction:
 * a stand-in for a database that is across a network.
 *
 *   NET_DELAY_MS=1 npx tsx src/relay.ts &          # listens on 127.0.0.1:6432, forwards to 127.0.0.1:5432
 *   PGHOST=127.0.0.1 PGPORT=6432 PERF=1 npx tsx src/run-all.ts 5 5000
 */
import net from 'node:net'

const delay = Number(process.env.NET_DELAY_MS ?? 1)
const port = Number(process.env.RELAY_PORT ?? 6432)
const target = { host: process.env.RELAY_TARGET_HOST ?? '127.0.0.1', port: Number(process.env.RELAY_TARGET_PORT ?? 5432) }

function delayed(to: net.Socket) {
  const queue: { at: number; chunk: Buffer }[] = []
  let timer: NodeJS.Timeout | undefined
  const flush = () => {
    timer = undefined
    const now = performance.now()
    while (queue.length && queue[0].at <= now) to.write(queue.shift()!.chunk)
    if (queue.length) timer = setTimeout(flush, Math.max(0, queue[0].at - now))
  }
  return (chunk: Buffer) => {
    queue.push({ at: performance.now() + delay, chunk })
    timer ??= setTimeout(flush, delay)
  }
}

net.createServer(client => {
  const server = net.connect(target)
  client.setNoDelay(true)
  server.setNoDelay(true)
  client.on('data', delayed(server))
  server.on('data', delayed(client))
  const close = () => { client.destroy(); server.destroy() }
  for (const s of [client, server]) { s.on('close', close); s.on('error', close) }
}).listen(port, '127.0.0.1')
