/** Run every variant RUNS times (N entities each); print min–max per metric and write results.json. */
import { writeFileSync } from 'node:fs'
import { entities, rng, run, VARIANTS, Metrics } from './experiment'
import { stopInstances } from './instances'

const RUNS = Number(process.argv[2] ?? 5)
const N = Number(process.argv[3] ?? 1000)

async function main() {
  const out: Record<string, Metrics[]> = {}
  const only = process.env.ONLY?.split(',')
  const variants = VARIANTS.filter(k => !only || only.includes(k))
  // PERF=1: one discarded run first, so that the instances are warm when the clock starts
  if (process.env.PERF === '1') await run(variants[0], entities(1000, rng(1)), 1)
  for (const v of variants) {
    const runs: Metrics[] = []
    for (let i = 0; i < RUNS; i++) runs.push(await run(v, entities(N, rng(100 + i)), 200 + i))
    out[v] = runs
    const keys = ['duplicate_rows', 'immutable_changed', 'set_once_lost', 'monotonic_moved_back', 'wrong_status',
      'correct', 'refused_writes', 'refused_immutable', 'refused_set_once', 'refused_monotonic', 'refused_status', 'events', 'events_per_s', 'p50_ms', 'p99_ms',
      'audit_duplicate_key', 'audit_impossible', 'audit_not_finished', 'audit_incomplete', 'wrong_found', 'correct_flagged',
      'incomplete_at_source', 'named_incomplete_at_source', 'named_complete', 'missed_amount_only', 'missed_same_shape'] as const
    const range = Object.fromEntries(keys.map(k => {
      const x = runs.map(r => r[k])
      const lo = Math.min(...x), hi = Math.max(...x)
      return [k, lo === hi ? `${lo}` : `${lo}–${hi}`]
    }))
    console.log(v, JSON.stringify(range))
  }
  writeFileSync(process.env.OUT ?? 'results.json', JSON.stringify(out, null, 1))
  stopInstances()
}

main().catch(e => { console.error(e); process.exit(1) })
