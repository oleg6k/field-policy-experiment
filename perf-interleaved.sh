#!/bin/sh
# Cost with the ways of writing interleaved: one run of each per round, 7 rounds.
mkdir -p rr
for rep in 1 2 3 4 5 6 7; do
  for v in A_save B_overwrite_upsert E_guarded_upsert C_checks_in_app C2_checks_in_app_locked D_derived_upsert B_overwrite_upsert+trigger D_derived_upsert+trigger D_derived_upsert+generic_trigger; do
    PERF=1 ONLY=$v OUT=rr/$v.$rep.json npx tsx src/run-all.ts 1 5000
  done
done
