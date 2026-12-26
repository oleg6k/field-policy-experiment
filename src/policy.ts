/**
 * Field mutation policies: one word per field, and everything that follows from it.
 *
 * From a policy map this module derives
 *   - the types of the write interface (what a caller may pass, and for which field),
 *   - the uniqueness constraint (the idempotency key),
 *   - the upsert statement,
 *   - a database trigger that refuses writes that bypass the repository.
 */
export type Policy =
  | 'BUSINESS_KEY'       // identity of the row: uniqueness constraint and idempotency key
  | 'IMMUTABLE'          // set at insert, never updated
  | 'SET_ONCE'           // starts as NULL, written once later, then never changes
  | 'MONOTONIC'          // only moves forward
  | 'CONTROLLED_MUTABLE' // changes only through allowed transitions
  | 'MUTABLE'            // freely changeable

/** One policy per field. A field without a policy does not compile, so the classification is total. */
export type Policies<T> = { readonly [K in keyof T]-?: Policy }

type FieldsOf<P, X extends Policy> = { [K in keyof P]: P[K] extends X ? K : never }[keyof P]

/** A CONTROLLED_MUTABLE field is never assigned. The caller asks for a transition. */
export type Transition<S> = { to: S; allowedFrom: readonly S[] }

/** Identity of a row: the argument of every lookup. */
export type Key<T, P extends Policies<T>> = Pick<T, FieldsOf<P, 'BUSINESS_KEY'> & keyof T>

/** The argument of the only write method. Which fields are required, optional or absent follows from the policies. */
export type WriteInput<T, P extends Policies<T>> =
  & { [K in FieldsOf<P, 'BUSINESS_KEY' | 'IMMUTABLE' | 'MONOTONIC' | 'MUTABLE'> & keyof T]: T[K] }
  & { [K in FieldsOf<P, 'SET_ONCE'> & keyof T]?: T[K] }
  & { [K in FieldsOf<P, 'CONTROLLED_MUTABLE'> & keyof T]: Transition<T[K]> }

/** The only fields a free-form update may touch. */
export type Patch<T, P extends Policies<T>> = { [K in keyof T]?: K extends FieldsOf<P, 'MUTABLE'> ? T[K] : never }

export const snake = (s: string) => s.replace(/[A-Z]/g, c => '_' + c.toLowerCase())

const fields = <T>(p: Policies<T>) => Object.entries(p) as [string, Policy][]
const of = <T>(p: Policies<T>, ...kinds: Policy[]) =>
  fields(p).filter(([, k]) => kinds.includes(k)).map(([f]) => snake(f))

/** BUSINESS_KEY fields become the uniqueness constraint. */
export function deriveUniqueConstraint<T>(table: string, p: Policies<T>): string {
  const key = of(p, 'BUSINESS_KEY')
  return `ALTER TABLE "${table}" ADD CONSTRAINT "${table}_business_key" UNIQUE (${key.map(c => `"${c}"`).join(', ')})`
}

/**
 * Every policy has one place in the statement. Parameters: one per field in declaration order,
 * then one text[] of allowed current values per CONTROLLED_MUTABLE field.
 */
export function deriveUpsert<T>(table: string, p: Policies<T>, mutable: 'by-monotonic' | 'last-write' = 'by-monotonic'): string {
  const all = fields(p).map(([f]) => snake(f))
  let n = all.length
  // A MUTABLE field follows the entity's MONOTONIC field: the value of the newest event wins, whatever the arrival order.
  // With no single MONOTONIC field (or mutable = 'last-write') the last write wins and the field is order-dependent.
  const mono = of(p, 'MONOTONIC')
  const clock = mutable === 'by-monotonic' && mono.length === 1 ? mono[0] : null
  const set = fields(p).map(([f, policy]) => {
    const c = snake(f)
    switch (policy) {
      case 'SET_ONCE': return `"${c}" = COALESCE("${table}"."${c}", EXCLUDED."${c}")`
      case 'MONOTONIC': return `"${c}" = GREATEST("${table}"."${c}", EXCLUDED."${c}")`
      case 'MUTABLE': return clock
        ? `"${c}" = CASE WHEN EXCLUDED."${clock}" >= "${table}"."${clock}" THEN EXCLUDED."${c}" ELSE "${table}"."${c}" END`
        : `"${c}" = EXCLUDED."${c}"`
      case 'CONTROLLED_MUTABLE':
        return `"${c}" = CASE WHEN "${table}"."${c}" = ANY($${++n}::text[]) THEN EXCLUDED."${c}" ELSE "${table}"."${c}" END`
      default: return null // BUSINESS_KEY, IMMUTABLE: never in SET
    }
  }).filter(Boolean)
  return `INSERT INTO "${table}" (${all.map(c => `"${c}"`).join(', ')})
VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')})
ON CONFLICT (${of(p, 'BUSINESS_KEY').map(c => `"${c}"`).join(', ')})
DO UPDATE SET
  ${set.join(',\n  ')}`
}

/** Parameters for deriveUpsert, in the same order. */
export function upsertParams<T, P extends Policies<T>>(p: P, row: WriteInput<T, P>): unknown[] {
  const r = row as Record<string, any>
  const values = fields(p).map(([f, policy]) => policy === 'CONTROLLED_MUTABLE' ? r[f].to : r[f] ?? null)
  const allowed = fields(p).filter(([, policy]) => policy === 'CONTROLLED_MUTABLE').map(([f]) => r[f].allowedFrom)
  return [...values, ...allowed]
}

/** The same rules as a trigger that merges instead of refusing: it rewrites the incoming row field by field. */
export function deriveMergeTrigger<T>(table: string, p: Policies<T>, allowedFrom: Record<string, readonly string[]>): string {
  const mono = of(p, 'MONOTONIC')
  const lines = fields(p).map(([f, policy]) => {
    const c = snake(f)
    switch (policy) {
      case 'BUSINESS_KEY':
      case 'IMMUTABLE': return `  NEW."${c}" := OLD."${c}";`
      case 'SET_ONCE': return `  NEW."${c}" := COALESCE(OLD."${c}", NEW."${c}");`
      case 'MUTABLE': return mono.length === 1 ? `  IF NEW."${mono[0]}" < OLD."${mono[0]}" THEN NEW."${c}" := OLD."${c}"; END IF;` : null
      case 'CONTROLLED_MUTABLE': {
        const arms = Object.entries(allowedFrom).map(([to, from]) =>
          `WHEN '${to}' THEN ARRAY[${from.map(x => `'${x}'`).join(', ')}]::text[]`).join(' ')
        return `  IF NOT (OLD."${c}"::text = ANY(CASE NEW."${c}"::text ${arms} ELSE ARRAY[]::text[] END)) THEN NEW."${c}" := OLD."${c}"; END IF;`
      }
      default: return null
    }
  }).filter(Boolean)
  // the MONOTONIC field moves last, after MUTABLE fields have compared the old and the new time
  const last = mono.map(c => `  NEW."${c}" := GREATEST(OLD."${c}", NEW."${c}");`)
  return `CREATE OR REPLACE FUNCTION "${table}_field_merge"() RETURNS trigger AS $$
BEGIN
${[...lines, ...last].join('\n')}
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "${table}_field_merge" BEFORE UPDATE ON "${table}"
FOR EACH ROW EXECUTE FUNCTION "${table}_field_merge"();`
}

/** Last tier: a flat trigger generated per table. It refuses an update that breaks the policy of any field. */
export function deriveTrigger<T>(table: string, p: Policies<T>, allowedFrom: Record<string, readonly string[]> = {}): string {
  const refuse = (cond: string, c: string, policy: string) =>
    `  IF ${cond} THEN RAISE EXCEPTION 'column ${c} is ${policy}' USING ERRCODE = 'check_violation'; END IF;`
  const checks = fields(p).map(([f, policy]) => {
    const c = snake(f)
    switch (policy) {
      case 'BUSINESS_KEY':
      case 'IMMUTABLE': return refuse(`NEW."${c}" IS DISTINCT FROM OLD."${c}"`, c, policy)
      case 'SET_ONCE': return refuse(`OLD."${c}" IS NOT NULL AND NEW."${c}" IS DISTINCT FROM OLD."${c}"`, c, policy)
      case 'MONOTONIC': return refuse(`NEW."${c}" < OLD."${c}"`, c, policy)
      case 'CONTROLLED_MUTABLE': {
        const arms = Object.entries(allowedFrom).map(([to, from]) =>
          `WHEN '${to}' THEN ARRAY[${from.map(x => `'${x}'`).join(', ')}]::text[]`).join(' ')
        return refuse(`NEW."${c}" IS DISTINCT FROM OLD."${c}" AND NOT (OLD."${c}"::text = ANY(CASE NEW."${c}"::text ${arms} ELSE ARRAY[]::text[] END))`, c, policy)
      }
      default: return null
    }
  }).filter(Boolean)
  return `CREATE OR REPLACE FUNCTION "${table}_field_policies"() RETURNS trigger AS $$
BEGIN
${checks.join('\n')}
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "${table}_field_policies" BEFORE UPDATE ON "${table}"
FOR EACH ROW EXECUTE FUNCTION "${table}_field_policies"();`
}

/** The policy stored next to the column, for the catalog-driven trigger and for humans in psql. */
export function deriveComments<T>(table: string, p: Policies<T>, allowedFrom: Record<string, readonly string[]> = {}): string {
  return fields(p).map(([f, policy]) => {
    const transitions = policy === 'CONTROLLED_MUTABLE' ? ` ${JSON.stringify(allowedFrom)}` : ''
    return `COMMENT ON COLUMN "${table}"."${snake(f)}" IS 'FieldPolicy: ${policy}${transitions}';`
  }).join('\n')
}

/** The generic trigger from the article: reads policies from column comments on every row. Slower, kept for the cost comparison. */
export const GENERIC_TRIGGER = (table: string) => `CREATE OR REPLACE FUNCTION enforce_field_policies() RETURNS trigger AS $$
DECLARE
  col record;
  old_val text; new_val text;
BEGIN
  FOR col IN
    SELECT a.attname AS name, substring(d.description FROM 'FieldPolicy: (\\w+)') AS policy,
           substring(d.description FROM '\\{.*\\}')::jsonb AS allowed
    FROM pg_attribute a
    JOIN pg_description d ON d.objoid = a.attrelid AND d.objsubid = a.attnum
    WHERE a.attrelid = TG_RELID AND d.description LIKE 'FieldPolicy:%'
  LOOP
    EXECUTE format('SELECT ($1).%I::text, ($2).%I::text', col.name, col.name)
      INTO old_val, new_val USING OLD, NEW;
    IF col.policy IN ('IMMUTABLE', 'BUSINESS_KEY') AND new_val IS DISTINCT FROM old_val THEN
      RAISE EXCEPTION 'column % is %', col.name, col.policy USING ERRCODE = 'check_violation';
    ELSIF col.policy = 'SET_ONCE' AND old_val IS NOT NULL AND new_val IS DISTINCT FROM old_val THEN
      RAISE EXCEPTION 'column % is SET_ONCE and already set', col.name USING ERRCODE = 'check_violation';
    ELSIF col.policy = 'MONOTONIC' AND new_val < old_val THEN
      RAISE EXCEPTION 'column % is MONOTONIC, cannot move backwards', col.name USING ERRCODE = 'check_violation';
    ELSIF col.policy = 'CONTROLLED_MUTABLE' AND new_val IS DISTINCT FROM old_val
        AND NOT COALESCE((col.allowed -> new_val) ? old_val, false) THEN
      RAISE EXCEPTION 'column % is CONTROLLED_MUTABLE', col.name USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "${table}_generic_policies" BEFORE UPDATE ON "${table}"
FOR EACH ROW EXECUTE FUNCTION enforce_field_policies();`
