#!/bin/sh
# Run every generated statement in llm/out/<condition>/ through the experiment: scattered and in bursts.
RUNS=${RUNS:-3}; N=${N:-1000}
for f in "$@"; do
  for mode in scattered burst; do
    b=0; [ $mode = burst ] && b=1
    out="${f%.sql}.$mode.json"
    if BURST=$b GEN_SQL_FILE="$f" ONLY=G_generated OUT="$out" npx tsx src/run-all.ts $RUNS $N >/dev/null 2>"${f%.sql}.$mode.err"; then rm -f "${f%.sql}.$mode.err"; else rm -f "$out"; fi
  done
done
