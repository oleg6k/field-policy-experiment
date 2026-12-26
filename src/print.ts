/** Print what the policy map of the article's entity derives: constraint, upsert, trigger. */
import { deriveAudit, deriveZones } from './audit'
import { deriveTrigger, deriveUniqueConstraint, deriveUpsert } from './policy'
import { ALLOWED_FROM, FLOWS, TABLE, TERMINAL, transactionPolicies } from './transaction'

console.log(deriveUniqueConstraint(TABLE, transactionPolicies) + ';\n')
console.log(deriveUpsert(TABLE, transactionPolicies) + ';\n')
console.log(deriveTrigger(TABLE, transactionPolicies, ALLOWED_FROM))

const zones = deriveZones(transactionPolicies, FLOWS, ALLOWED_FROM)
console.log(`\n-- shapes: ${zones.stage.length} stages, ${zones.transit.length} in transit, ${zones.impossible.length} impossible; at most ${zones.maxChanges} changes per row`)
console.log(deriveAudit(TABLE, transactionPolicies, zones, TERMINAL) + ';')
