/**
 * Service instances: separate OS processes, each with its own connections to the database.
 * The parent is the dispatcher: it hands the next delivery to an instance as soon as one of its handlers is free.
 * With PERF=1 every instance gets its share before the clock starts, so the dispatcher is not measured.
 *
 *   INSTANCES  number of processes (default 4)
 *   HANDLERS   callbacks one instance handles at the same time (default 4)
 */
import { ChildProcess, fork } from 'node:child_process'
import { Pool, PoolClient } from 'pg'

export type Apply<W> = (c: PoolClient, w: W) => Promise<void>
/** Where an instance finds the way of writing: `require(module)[registry][key]`. */
export type Way = { module: string; registry: string; key: string }
export type Drained = { lat: number[]; refused: number; refusedBy: Record<string, number> }

export const INSTANCES = Number(process.env.INSTANCES ?? 4)
export const HANDLERS = Number(process.env.HANDLERS ?? 4)
const PERF = process.env.PERF === '1'
export const sleep = (ms: number) => PERF ? Promise.resolve() : new Promise(res => setTimeout(res, ms))

// ---------- parent
let kids: ChildProcess[] | undefined

function ask<T>(k: ChildProcess, reply: string, msg?: object): Promise<T> {
  return new Promise((res, rej) => {
    const on = (m: any) => {
      if (!m.error && !(reply in m)) return
      k.off('message', on)
      m.error ? rej(new Error(m.error)) : res(m[reply])
    }
    k.on('message', on)
    if (msg) k.send(msg)
  })
}

async function start() {
  const ks = Array.from({ length: INSTANCES }, () => fork(__filename, [], { env: { ...process.env, FPE_INSTANCE: '1' } }))
  await Promise.all(ks.map(k => ask(k, 'ready')))
  return ks
}

/** Hands every job, in order, to the next free handler of any instance. */
function dispatch<W>(ks: ChildProcess[], jobs: W[]): Promise<void> {
  return new Promise((res, rej) => {
    let next = 0, busy = 0, ended = false
    const finish = (err?: Error) => {
      if (ended) return
      ended = true
      ks.forEach((k, i) => k.off('message', ons[i]))
      err ? rej(err) : res()
    }
    const feed = (k: ChildProcess) => {
      if (next < jobs.length) { busy++; k.send({ job: jobs[next++] }) }
      else if (busy === 0) finish()
    }
    const ons = ks.map(k => (m: any) => {
      if (m.error) finish(new Error(m.error))
      else if (m.free) { busy--; feed(k) }
    })
    ks.forEach((k, i) => k.on('message', ons[i]))
    for (let h = 0; h < HANDLERS; h++) for (const k of ks) feed(k)
  })
}

/** Delivers the jobs to the instances and waits until all of them are handled. */
export async function drain<W>(way: Way, jobs: W[]): Promise<Drained & { wallMs: number }> {
  const ks = kids ??= await start()
  const share = (i: number) => PERF ? jobs.filter((_, j) => j % ks.length === i) : []
  await Promise.all(ks.map((k, i) => ask(k, 'loaded', { load: { way, jobs: share(i) } })))
  const t0 = performance.now()
  if (!PERF) await dispatch(ks, jobs)
  const parts = await Promise.all(ks.map(k => ask<Drained>(k, 'done', { go: true })))
  const out = { lat: [] as number[], refused: 0, refusedBy: {} as Record<string, number>, wallMs: performance.now() - t0 }
  for (const p of parts) {
    out.lat.push(...p.lat)
    out.refused += p.refused
    for (const [by, n] of Object.entries(p.refusedBy)) out.refusedBy[by] = (out.refusedBy[by] ?? 0) + n
  }
  return out
}

export function stopInstances() {
  kids?.forEach(k => k.send({ stop: true }))
  kids = undefined
}

// ---------- instance
async function serve() {
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres', max: HANDLERS })
  // open the connections before the first delivery
  await Promise.all(Array.from({ length: HANDLERS }, () => pool.connect())).then(cs => cs.forEach(c => c.release()))
  let apply: Apply<unknown>, jobs: unknown[] = []
  let out: Drained = { lat: [], refused: 0, refusedBy: {} }

  const handle = async (job: unknown) => {
    const c = await pool.connect()
    try {
      await sleep(Math.random() * 3)
      const a = performance.now()
      try {
        await apply(c, job)
      } catch (err: any) {
        await c.query('ROLLBACK').catch(() => {})
        if (err.code !== '23514') throw err
        out.refused++ // the trigger refused the write; the event is dropped
        const by = String(err.message).split(' is ')[1]
        out.refusedBy[by] = (out.refusedBy[by] ?? 0) + 1
      }
      out.lat.push(performance.now() - a)
    } finally { c.release() }
  }

  process.on('message', async (m: any) => {
    try {
      if (m.load) {
        apply = require(m.load.way.module)[m.load.way.registry][m.load.way.key]
        jobs = m.load.jobs
        process.send!({ loaded: true })
      } else if (m.job) {
        await handle(m.job)
        process.send!({ free: true })
      } else if (m.go) {
        let next = 0
        await Promise.all(Array.from({ length: HANDLERS }, async () => { while (next < jobs.length) await handle(jobs[next++]) }))
        process.send!({ done: out })
        out = { lat: [], refused: 0, refusedBy: {} }
      } else if (m.stop) {
        await pool.end()
        process.exit(0)
      }
    } catch (err: any) {
      process.send!({ error: String(err?.stack ?? err) })
    }
  })
  process.send!({ ready: true })
}

if (process.env.FPE_INSTANCE === '1') serve()
