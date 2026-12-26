/** Audit of a table as it is, without history: which rows have a shape the field policies cannot produce. */
import { Policies, snake } from './policy'

/** A business step: the status it reports and the SET_ONCE fields its full event carries. */
export type Step = { status: string; carries: readonly string[] }
export type Flow = readonly Step[]

/** A shape is the status plus, for every SET_ONCE field, whether it is filled. */
export type Shape = { status: string; filled: boolean[] }
export type Zones = { setOnce: string[]; stage: Shape[]; transit: Shape[]; impossible: Shape[]; maxChanges: number }

const id = (s: Shape) => `${s.status}|${s.filled.map(Number).join('')}`

export function deriveZones<T>(p: Policies<T>, flows: readonly Flow[], allowedFrom: Record<string, readonly string[]>): Zones {
  const entries = Object.entries(p) as [string, string][]
  const setOnce = entries.filter(([, k]) => k === 'SET_ONCE').map(([f]) => f)
  const merge = (cur: Shape | null, st: Step, compact: boolean): Shape => {
    const carried = setOnce.map(f => !compact && st.carries.includes(f))
    if (!cur) return { status: st.status, filled: carried }
    return {
      status: allowedFrom[st.status].includes(cur.status) ? st.status : cur.status,
      filled: cur.filled.map((x, i) => x || carried[i]),
    }
  }
  const stage = new Map<string, Shape>()
  const reach = new Map<string, Shape>()
  for (const flow of flows) {
    // in order, once, full events: the stages of the business process
    let cur: Shape | null = null
    for (const st of flow) { cur = merge(cur, st, false); stage.set(id(cur), cur) }
    // any order, any repetition, full or compact events: everything a correct write path can produce
    const todo: (Shape | null)[] = [null]
    const seen = new Set<string>(['-'])
    while (todo.length) {
      const s = todo.pop()!
      for (const st of flow) for (const compact of [false, true]) {
        const n = merge(s, st, compact)
        if (!seen.has(id(n))) { seen.add(id(n)); reach.set(id(n), n); todo.push(n) }
      }
    }
  }
  const all: Shape[] = Object.keys(allowedFrom).flatMap(status =>
    Array.from({ length: 2 ** setOnce.length }, (_, m) => ({ status, filled: setOnce.map((_, i) => Boolean(m >> i & 1)) })))
  // the longest lifecycle of the status plus one write for every SET_ONCE field
  const depth = (s: string): number => Math.max(0, ...allowedFrom[s].map(x => 1 + depth(x)))
  const maxChanges = Math.max(...Object.keys(allowedFrom).map(depth)) + setOnce.length
  return {
    setOnce,
    stage: [...stage.values()],
    transit: [...reach.values()].filter(s => !stage.has(id(s))),
    impossible: all.filter(s => !reach.has(id(s))),
    maxChanges,
  }
}

/** One query for the rows the policies do not explain. `settled` selects rows old enough to have received every event. */
export function deriveAudit<T>(table: string, p: Policies<T>, z: Zones, terminal: readonly string[], settled = 'true'): string {
  const entries = Object.entries(p) as [string, string][]
  const key = entries.filter(([, k]) => k === 'BUSINESS_KEY').map(([f]) => `"${snake(f)}"`)
  const status = `"${snake(entries.find(([, k]) => k === 'CONTROLLED_MUTABLE')![0])}"`
  const tuple = `(${[status, ...z.setOnce.map(f => `"${snake(f)}" IS NOT NULL`)].join(', ')})`
  const list = (xs: Shape[]) => xs.map(s => `('${s.status}', ${s.filled.join(', ')})`).join(', ')
  const term = terminal.map(s => `'${s}'`).join(', ')
  return `SELECT * FROM (
  SELECT ${key.join(', ')},
    CASE
      WHEN count(*) OVER (PARTITION BY ${key.join(', ')}) > 1 THEN 'duplicate key'
      WHEN ${tuple} IN (${list(z.impossible)}) THEN 'impossible'
      WHEN (${settled}) AND ${status} NOT IN (${term}) THEN 'not finished'
      WHEN (${settled}) AND ${tuple} IN (${list(z.transit.filter(s => terminal.includes(s.status)))}) THEN 'incomplete'
    END AS finding
  FROM "${table}"
) a WHERE finding IS NOT NULL`
}
