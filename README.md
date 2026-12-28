# Field policy experiment

Companion code for the article *"Field Lifecycles as a Design Basis for Concurrent Systems"* (preprint: [doi:10.5281/zenodo.25701023](https://doi.org/10.5281/zenodo.25701023))

Every field of an entity gets one of six mutation policies. From the policy map the code derives the uniqueness constraint, the upsert statement, the types of the write interface and a database trigger. The experiment then writes the same entity in seven ways under duplicated, reordered, concurrent and replayed events and counts what is left of the data.

| Policy | Meaning | In the upsert | In the write interface |
|---|---|---|---|
| `BUSINESS_KEY` | identity of the row | conflict target | required, argument of every lookup |
| `IMMUTABLE` | set at insert, never updated | absent from `SET` | required |
| `SET_ONCE` | empty, written once later, then frozen | `COALESCE(current, new)` | optional |
| `MONOTONIC` | only moves forward | `GREATEST(current, new)` | required |
| `CONTROLLED_MUTABLE` | changes only through allowed transitions | `CASE WHEN current = ANY(allowed) THEN new ELSE current END` | a transition: target and allowed current values |
| `MUTABLE` | freely changeable | new value if the event is not older than the row (follows the `MONOTONIC` field) | required in an event, the only fields of a free-form update |

## Files

- `src/policy.ts`: the policies, the derived types (`Key`, `WriteInput`, `Patch`) and the generators (`deriveUniqueConstraint`, `deriveUpsert`, `deriveTrigger`)
- `src/transaction.ts`: the entity from the article and its policy map
- `src/typecheck.ts`: compile-time tests. Assigning a status, updating the amount, writing without the key or leaving a field unclassified does not compile
- `src/experiment.ts`: workload, write strategies, metrics
- `src/relay.ts`: a TCP relay that adds a delay to every round trip, a stand-in for a database across a network
- `src/instances.ts`: the instances of the service, each a separate process, and the dispatcher that hands them the events
- `src/audit-injected.ts`: a live table of 5,000 transactions with deliberate errors, and what the audit names
- `src/audit-cases.ts`: writes made by hand that bypass the statement, and what the audit names
- `src/audit.ts`: the zones of row shapes (`deriveZones`) and the audit query (`deriveAudit`) derived from the policy map and the business steps
- `src/refuse-or-merge.ts`: three histories of one transaction replayed through the refusing trigger, the merging trigger, the guard and the derived upsert
- `src/convergence.ts`: order independence checked against the real statement, with one counterexample per condition
- `src/shipment.ts`, `src/shipment-experiment.ts`: a second, synthetic entity outside payments with a `MUTABLE` field, and the experiment repeated on it
- `llm/`: prompts with and without the policy map, the statements a language model wrote for them (`llm/out/`), and the scripts that run them through the experiment
- `npm run derive` prints the constraint, the upsert, the trigger and the audit query derived for the entity

## Ways of writing

| Way of writing | Key in the code | Description |
|---|---|---|
| Find, then save | `A_save` | Find by key in application code, then insert or update every column. Nothing declares uniqueness |
| Overwriting upsert | `B_overwrite_upsert` | Unique key, `INSERT .. ON CONFLICT DO UPDATE SET` every column `= EXCLUDED` |
| Timestamp-guarded upsert | `E_guarded_upsert` | The same upsert, applied only when the event is newer than the row; a value the event does not carry keeps the stored one |
| Per-field timestamp check | `F_per_field_guard` | The same comparison moved from the row to each field: a newer event sets the amount and the status, a stored address or identifier is never replaced |
| Checks in code | `C_checks_in_app` | Unique key; read, per-field checks in application code, write what changed (non-atomic) |
| Checks in code, row lock | `C2_checks_in_app_locked` | The same checks under `SELECT .. FOR UPDATE` |
| Derived upsert | `D_derived_upsert` | One upsert derived from the policy map |
| + trigger | | The flat trigger generated from the policy map, added to the overwriting or the derived upsert |
| + generic trigger | | A catalog-driven trigger that reads the policies from column comments on every row, added to the derived upsert |

## Setup

- Correctness: 1,000 transactions per run, 5 runs per way of writing. A transaction produces three or four events (created, address assigned, sent to the network, completed or failed); every event is a snapshot of the upstream object
- Delivery: 30% of deliveries duplicated, 20% of the later events are compact callbacks without the address and the network identifier, random order
- Instances: four instances of the service handle the events (`INSTANCES`). Each is a separate OS process with its own connections to the database and handles four events at a time (`HANDLERS`), so 16 writes are in progress at once. The parent process is the dispatcher: it hands the next event to the first handler that is free
- Waits: each handler waits up to 3 ms before a write; the ways that read before they write spend up to 2 ms between the read and the write
- Then a reprocessing job replays the history of about 20% of the transactions, chosen at random, through a newer mapper that keeps fewer decimals of the amount
- A transaction is correct if its row equals what in-order, exactly-once delivery of the same events would have produced
- Cost: `PERF=1` removes the waits and the replay, and every instance gets its share of the events before the clock starts, so the dispatcher is not measured. One discarded run warms the instances up; 5,000 transactions per run (about 25,000 events), 5 runs per way of writing
- Isolation level: read committed (the PostgreSQL default)
- Hardware for the numbers below: shared 2-vCPU virtual machine, PostgreSQL 16.15

## Correctness (range across 5 runs, per 1,000 transactions): `results-correctness.json`, `results-burst.json`

| Way of writing | Duplicate rows | Amount changed | Value missing | Time behind | Wrong status | Correct | Correct, in bursts | Writes refused |
|---|---|---|---|---|---|---|---|---|
| Find, then save | 3–10 | 187–218 | 486–517 | 683–726 | 683–726 | 154–198 | 4–9 |  |
| Overwriting upsert | 0 | 187–218 | 495–535 | 691–738 | 691–738 | 154–198 | 161–182 |  |
| Timestamp-guarded upsert | 0 | 0 | 91–106 | 0 | 0 | 894–909 | 892–910 |  |
| Checks in code | 0 | 0 | 0 | 0–2 | 0–1 | 998–1,000 | 785–822 |  |
| Checks in code, row lock | 0 | 0 | 0 | 0 | 0 | 1,000 | 1,000 |  |
| Derived upsert | 0 | 0 | 0 | 0 | 0 | 1,000 | 1,000 |  |
| Overwriting upsert + refusing trigger | 0 | 0 | 75–84 | 102–121 | 102–121 | 799–824 | 801–827 | 58–60% |
| Overwriting upsert + merging trigger | 0 | 0 | 0 | 0 | 0 | 1,000 | 1,000 |  |
| Timestamp-guarded upsert + merging trigger | 0 | 0 | 91–106 | 0 | 0 | 894–909 | 894–912 |  |
| Derived upsert + refusing trigger | 0 | 0 | 0 | 0 | 0 | 1,000 | 1,000 |  |
| Derived upsert + generic trigger | 0 | 0 | 0 | 0 | 0 | 1,000 | 1,000 |  |

The columns compare the final row with the expected one when events are spread out. The generated refusing trigger only refuses. A refused write takes its legitimate part with it, so the overwriting upsert stays wrong under it. The timestamp guard drops a late event whole, together with a value that only that event carried.

## Events of one transaction delivered together (`BURST=1`): `results-burst.json`

In the main run the events are spread over the whole run in random order, which tests order. With `BURST=1` the events of one transaction arrive together, still in random order, so handlers in several instances write the same row at the same moment. This tests concurrency. The correct counts are in the table above. Find-then-save leaves duplicate rows for 951–969 transactions per 1,000, because several handlers look the record up before any of them has inserted it. The checks in code without a lock lose 18% to 22% of transactions, because two handlers read the same row before either writes.

## One instance, one handler (`INSTANCES=1 HANDLERS=1`): `results-single-instance.json`

The defects of the overwriting ways and of the timestamp guard come from order and from compact callbacks. They need no concurrency. With one instance that handles one event at a time the correct counts are 154–198 for find-then-save and for the overwriting upsert, and 894–909 for the timestamp-guarded upsert, the same as with four instances.

## Per-field timestamp check (`SAME_TIME=1`, `REPLAY_NEWER=1`): `results-per-field*.json`, `results-same-time.json`, `results-replay-newer.json`

The per-field timestamp check is correct on the main workload, so two more modes separate it from the derived upsert. `SAME_TIME=1` gives steps 1–2 and steps 3–4 the same update time, as a coarse source clock does. `REPLAY_NEWER=1` makes the reprocessing stamp every event 1 ms later than the original. Correct transactions per 1,000, range across 5 runs:

| Mode | Timestamp-guarded upsert | Per-field timestamp check | Derived upsert |
| --- | --- | --- | --- |
| Spread out | 894–909 | 1,000 | 1,000 |
| In bursts (`BURST=1`) | 892–913 | 1,000 | 1,000 |
| Reprocessing mixed into live delivery (`INTERLEAVED=1`) | 808–839 | 898–918 | 899–917 |
| Same update time for adjacent steps (`SAME_TIME=1`) | 441–475 | 541–564 | 1,000 |
| Reprocessing 1 ms newer (`REPLAY_NEWER=1`) | 707–741 | 782–813 | 1,000 |

With the same time the check cannot order two steps, and 436–459 transactions keep the wrong status. With the newer reprocessing it takes the rounded amount in 187–218. On ordered delivery it is correct in all 1,000, with one instance and with four (`results-per-field-ordered-single.json`, `results-per-field-ordered-instances.json`).

## Refuse or merge (`npm run refuse-or-merge`)

The policies can be applied by a trigger in two ways. `deriveTrigger` refuses an `UPDATE` that changes a `BUSINESS_KEY` or `IMMUTABLE` field, rewrites a filled `SET_ONCE` field or moves a `MONOTONIC` field back; or changes the status outside the allowed transitions. A manual reset of a completed transaction to pending is refused. `deriveMergeTrigger` rewrites the incoming row field by field and keeps from it only what each field allows. Both are added to the overwriting upsert, and the merging trigger also to the timestamp-guarded upsert (rows of the table above). The refusing trigger rejects 58–60% of the writes and leaves 799–824 transactions correct. The merging trigger rejects nothing and leaves 1,000 correct in both delivery patterns. Behind the guard it changes nothing (894–909 and 894–912), because the guard drops an event before the trigger sees it.

Of the refused writes, 71–74% are events older than the row (`MONOTONIC`), 22–24% are reprocessed events with a rounded amount (`IMMUTABLE`), and 4–5% are newer compact callbacks that would empty a `SET_ONCE` field. The reason counted is the first rule the write breaks. The first group loses values that only a late event carried, and the last group loses the final status that came with the callback.

`npm run refuse-or-merge` replays three short histories of one transaction through every setup and prints the final row (`results-refuse-or-merge-cases.json`): a late event, a compact callback after a full event, and a complete event that arrives after a newer compact one. The merging trigger and the derived upsert are correct in all three. The refusing trigger is wrong in the last two, and the guard in the last one. A manual `UPDATE` of the amount is answered with an error by the refusing trigger and is silently undone by the merging trigger.

## Audit of the table as it is (same runs): `results-correctness.json`

`deriveZones` takes the policy map and the business steps of the entity and sorts every shape of a row (the status plus which `SET_ONCE` fields are filled) into three zones. The map alone gives 16 shapes, the product of the field states. The business steps cut them down: 6 are stages of the process, 5 are reachable only while events are still on their way, and 5 cannot be produced by any order of events. A row changes at most 4 times, not counting the update time. `deriveAudit` turns the zones into one query that needs no history and no knowledge of what was delivered. It names rows with a duplicate key, rows in an impossible shape, rows that are not in a final status, and final rows with a `SET_ONCE` field still empty.

| Way of writing | Wrong | Duplicate key | Impossible | Not finished | Incomplete | Wrong and named | Named, value never delivered | Named, complete and correct | Missed, only the amount differs | Missed, same shape as a stage |
|---|---|---|---|---|---|---|---|---|---|---|
| Find, then save | 802–846 | 3–10 | 0 | 679–720 | 32–49 | 713–765 (89–90%) | 0–4 | 0 | 81–92 | 0 |
| Overwriting upsert | 802–846 | 0 | 0 | 691–738 | 33–49 | 721–778 (90–92%) | 0–4 | 0 | 68–81 | 0 |
| Timestamp-guarded upsert | 91–106 | 0 | 0 | 0 | 109–115 | 90–102 (96–99%) | 10–19 | 0 | 0 | 1–4 |
| Checks in code | 0–2 | 0 | 0 | 0–1 | 24–32 | 0–1 | 24–32 | 0 | 0 | 0–1 |
| Checks in code, row lock | 0 | 0 | 0 | 0 | 24–32 | 0 | 24–32 | 0 | 0 | 0 |
| Derived upsert | 0 | 0 | 0 | 0 | 24–32 | 0 | 24–32 | 0 | 0 | 0 |
| Overwriting upsert + refusing trigger | 176–201 | 0 | 0 | 102–121 | 79–88 | 176–201 (100%) | 4–14 | 0 | 0 | 0 |
| Overwriting upsert + merging trigger | 0 | 0 | 0 | 0 | 24–32 | 0 | 24–32 | 0 | 0 | 0 |
| Timestamp-guarded upsert + merging trigger | 91–106 | 0 | 0 | 0 | 109–115 | 90–102 (96–99%) | 10–19 | 0 | 0 | 1–4 |
| Derived upsert + refusing trigger | 0 | 0 | 0 | 0 | 24–32 | 0 | 24–32 | 0 | 0 | 0 |
| Derived upsert + generic trigger | 0 | 0 | 0 | 0 | 24–32 | 0 | 24–32 | 0 | 0 | 0 |

The audit runs after all events are delivered. Every row it names is either wrong or a final record whose value was never delivered in any event (24–32 per 1,000 here). It names no row that is complete and correct. A row without a value that the source never sent is a gap to close with the source, so both kinds deserve a look. The rows it misses differ only in a value and keep the shape of a stage: a rounded amount, or a failed transaction that lost its network identifier and looks like one that failed before it was sent. Most rows after the overwriting ways fall under the simplest rule, not finished, which works here because every transaction has had time to finish.

No way of writing produces an impossible shape, because each writes whole events and every event describes one real state. `npm run audit-cases` shows what that rule is for (`results-audit-cases.json`). It changes correct rows by hand and asks the audit what it names. A status reset for a retry, a cleared address and a network identifier entered before the transfer was sent are named as impossible. A cleared network identifier and a transaction closed by hand are named as incomplete. A corrected amount, a replaced network identifier and an outcome swapped to failed are not named.

### Deliberate errors in a live table (`npm run audit-injected`): `results-audit-injected.json`

A table of 5,000 transactions is written correctly by the derived upsert: 4,137 finished, 113 old and stuck before their last events, 750 recent and still in progress. The audit takes the age of a row into account. Before any change it names the 113 stuck transactions, 149 finished ones whose value was never delivered, and none of the recent ones. Then rows are changed by hand, 100 of each kind:

| Error made by hand | Named | Named as |
|---|---|---|
| Status reset to pending for a retry | 100 | impossible 91, not finished 9 |
| Status moved back to processing | 100 | not finished |
| Address cleared | 100 | impossible |
| Network identifier entered before the transfer was sent | 100 | impossible |
| Network identifier cleared | 100 | incomplete |
| Stuck transaction closed by hand | 80 | incomplete |
| Amount corrected | 0 | |
| Network identifier replaced | 0 | |
| Outcome changed from completed to failed | 0 | |

The audit names every error that leaves a record in an impossible, unfinished, or incomplete shape, and none that moves it to another valid final stage or changes only a value. The 20 closed transactions it does not name already had a network identifier and look complete. No untouched row is named because of the changes.

## Statements written by a language model (`llm/`): `results-llm.json`

Does the policy map change the code a language model writes? A small model was asked to rewrite the overwriting upsert so that every row ends up correct. Each answer is one statement with the same `$1..$8`; it runs as the way of writing `G_generated` (`GEN_SQL_FILE`), 3 runs of 1,000 transactions scattered and 3 in bursts, with compact callbacks and reprocessing as in every other run.

| Prompt | Statements | Always 1,000 correct | Correct records in the others |
|---|---|---|---|
| `prompt-full-without-map.md`: table, business process, statement, every delivery condition | 10 | 10 | |
| `prompt-short-without-map.md`: the same, but only "more than once and in any order" | 10 | 4 | 782–800 |
| `prompt-short-with-map.md`: the short prompt and the policy map | 10 | 10 | |

Without the map all ten statements of the short prompt let an event they judge newer replace `crypto_amount`. Six compare `source_updated_at` with `>=` and the reprocessing overwrites the amount (`immutable_changed` 200–218). Four compare with `>` and pass only because a replayed event carries the same time as the stored one. With the map no statement lets an event change `crypto_amount` or `source_created_at` (five assign the stored value to itself).

Model: Claude Haiku (the `haiku` alias of the agent runner on 13 December 2026, the runner does not report the version). Every attempt was a new context with the prompt as the whole task and no tools. One model, one task, ten attempts for each prompt. `llm/overwrite.sql` is the check of the stand: it gives the numbers of `B_overwrite_upsert`.

```
sh llm/evaluate.sh llm/out/*/*.sql && python3 llm/summary.py -v
```

## Cost (`PERF=1`, median and range across 5 runs of 5,000 transactions): `results-perf.json`

| Way of writing | Events/s | p50 ms | p99 ms | Round trips per event |
|---|---|---|---|---|
| Find, then save | 5,464 (5,148–5,520) | 2.67–2.76 | 6.34–8.7 | 4 |
| Overwriting upsert | 12,025 (11,200–12,446) | 1.16–1.19 | 3.09–4.78 | 1 |
| Timestamp-guarded upsert | 11,655 (11,584–11,870) | 1.17–1.23 | 3.11–3.54 | 1 |
| Checks in code | 6,193 (5,906–6,491) | 2.02–2.36 | 5.39–7.01 | 3–5 |
| Checks in code, row lock | 5,221 (5,076–5,395) | 2.61–2.93 | 6.04–7.33 | 3–5 |
| Derived upsert | 9,898 (8,076–10,121) | 1.4–1.62 | 3.86–7.17 | 1 |
| Overwriting upsert + refusing trigger | 8,559 (8,082–8,763) | 1.47–1.76 | 4.43–5.76 | 1 |
| Overwriting upsert + merging trigger | 10,420 (10,204–11,061) | 1.3–1.39 | 3.52–4.23 | 1 |
| Timestamp-guarded upsert + merging trigger | 10,807 (10,293–11,101) | 1.3–1.38 | 3.47–4.08 | 1 |
| Derived upsert + refusing trigger | 9,118 (8,676–9,618) | 1.51–1.64 | 3.96–4.78 | 1 |
| Derived upsert + generic trigger | 4,919 (4,779–5,120) | 2.95–3.09 | 6.8–8.42 | 1 |

Added to the derived upsert, the generated refusing trigger costs 8% of throughput in this series and 6% in the interleaved series below.

### Second machine: `results-perf-laptop.json`, `results-correctness-laptop.json`, `results-burst-laptop.json`

The whole experiment was repeated on a second machine, a 4-core arm64 laptop with PostgreSQL 16.15 in a Linux VM. Correctness, bursts, the convergence test, the refuse-or-merge cases and the audit cases gave the same outcome as on the first machine. The speed did not. Median and range, five runs on the first machine and seven interleaved runs (`perf-interleaved.sh`) on the second:

| Way of writing | First machine, events/s | Second machine, events/s |
|---|---|---|
| Timestamp-guarded upsert | 11,655 (11,584–11,870) | 15,032 (13,187–15,474) |
| Overwriting upsert | 12,025 (11,200–12,446) | 14,291 (5,579–16,296) |
| Derived upsert | 9,898 (8,076–10,121) | 14,793 (12,231–15,895) |
| Derived upsert + refusing trigger | 9,118 (8,676–9,618) | 14,006 (7,524–15,806) |
| Checks in code | 6,193 (5,906–6,491) | 18,704 (15,643–19,917) |
| Find, then save | 5,464 (5,148–5,520) | 12,156 (11,936–13,396) |
| Checks in code, row lock | 5,221 (5,076–5,395) | 12,795 (11,397–13,270) |
| Overwriting upsert + refusing trigger | 8,559 (8,082–8,763) | 22,762 (21,655–24,818) |
| Derived upsert + generic trigger | 4,919 (4,779–5,120) | 11,548 (10,563–11,823) |

On the first machine the instances and the database share two virtual CPUs, and the ways with one round trip are about twice as fast as the ways with three to five. On the second the derived upsert is about 16% faster than the locked checks, the three plain upserts stay within a few percent of each other, the refusing trigger costs about 5%, and the fastest way with a plain statement is the checks in code without a lock, which skip the write when an event changes nothing and which are wrong when events arrive together. The overwriting upsert with the refusing trigger is faster still, because a refused write ends early.

The first machine was measured a second time with the ways interleaved (`results-perf-interleaved.json`): seven rounds, one run of every way of writing per round, so that drift of the machine affects all ways alike. Every run of this series starts new instances. Median and range of events per second:

| Way of writing | Events/s |
|---|---|
| Find, then save | 4,933 (4,675–5,159) |
| Overwriting upsert | 8,557 (8,291–9,023) |
| Timestamp-guarded upsert | 8,300 (7,987–8,877) |
| Checks in code | 5,333 (5,199–5,482) |
| Checks in code, row lock | 4,641 (4,352–4,773) |
| Derived upsert | 7,369 (7,090–7,531) |
| Overwriting upsert + refusing trigger | 7,089 (6,851–7,521) |
| Derived upsert + refusing trigger | 6,960 (6,636–7,085) |
| Derived upsert + generic trigger | 4,102 (4,033–4,359) |

The repetition confirms the order and nothing finer: the ways with one round trip handle about one and a half times as many events per second as the ways with three to five in this series, and about twice as many in the first.

### Database across a network (`src/relay.ts`): `results-perf-network.json`

`src/relay.ts` is a TCP relay in front of PostgreSQL that holds every chunk for 1 ms in each direction. A single `SELECT 1` takes 0.06 ms directly and 2.8 ms through the relay (median of 500). First machine, `PERF=1`, median and range across 5 runs of 5,000 transactions:

| Way of writing | Round trips per event | Direct, events/s | Through the relay, events/s | p50 ms through the relay |
|---|---|---|---|---|
| Find, then save | 4 | 5,464 (5,148–5,520) | 1,008 (1,004–1,017) | 15.67–15.81 |
| Overwriting upsert | 1 | 12,025 (11,200–12,446) | 3,347 (3,218–3,418) | 4.6–4.8 |
| Timestamp-guarded upsert | 1 | 11,655 (11,584–11,870) | 3,389 (3,351–3,423) | 4.59–4.66 |
| Checks in code | 3–5 | 6,193 (5,906–6,491) | 998 (984–1,000) | 15.68–15.85 |
| Checks in code, row lock | 3–5 | 5,221 (5,076–5,395) | 975 (967–978) | 16.14–16.3 |
| Derived upsert | 1 | 9,898 (8,076–10,121) | 3,275 (3,265–3,297) | 4.75–4.81 |

With about 3 ms added to every round trip the ways with one round trip handle 3.2 to 3.5 times as many events per second as the ways with three to five, and the derived upsert stays within 4% of the two simpler upserts.

## Reprocessing mixed into live delivery (`INTERLEAVED=1`): `results-interleaved.json`

| Way of writing | Duplicate rows | Amount changed | Value missing | Time behind | Wrong status | Correct | Writes refused |
|---|---|---|---|---|---|---|---|
| Find, then save | 3–8 | 88–102 | 549–584 | 719–781 | 719–781 | 157–203 |  |
| Overwriting upsert | 0 | 88–100 | 550–585 | 720–780 | 720–780 | 158–203 |  |
| Timestamp-guarded upsert | 0 | 82–102 | 79–90 | 0 | 0 | 808–839 |  |
| Checks in code | 0 | 83–101 | 0 | 0–2 | 0–1 | 897–917 |  |
| Checks in code, row lock | 0 | 83–101 | 0 | 0 | 0 | 899–917 |  |
| Derived upsert | 0 | 83–100 | 0 | 0 | 0 | 900–917 |  |
| Overwriting upsert + refusing trigger | 0 | 83–101 | 64–77 | 88–116 | 88–116 | 727–760 | 3,432–3,626 of 5,788–5,993 |
| Overwriting upsert + merging trigger | 0 | 83–101 | 0 | 0 | 0 | 899–917 |  |
| Timestamp-guarded upsert + merging trigger | 0 | 82–101 | 79–89 | 0 | 0 | 817–841 |  |
| Derived upsert + refusing trigger | 0 | 83–101 | 0 | 0 | 0 | 899–917 |  |
| Derived upsert + generic trigger | 0 | 84–100 | 0 | 0 | 0 | 900–916 |  |

IMMUTABLE trusts the first write. When the newer mapper writes a row first, every way that protects the amount keeps the rounded value.

## Order independence (`npm run converge`): `results-convergence.json`

Every distinct ordering of the events of one record, one of them delivered twice, is applied to its own row through the derived upsert. One final row means the result does not depend on order or repetition. The first line meets the conditions stated in the article; each of the others removes one.

| Scenario | Orderings | Distinct final rows |
|---|---|---|
| conditions hold | 60 | 1 |
| allowed statuses list only the direct predecessor | 60 | 2 |
| lifecycle with a cycle (processing, on hold, processing) | 60 | 2 |
| events name two alternative ends (completed and failed) | 60 | 2 |
| sources disagree about an IMMUTABLE value | 60 | 2 |
| events disagree about a SET_ONCE value | 60 | 2 |
| MUTABLE field follows the MONOTONIC field | 60 | 1 |
| MUTABLE field takes the last write | 60 | 3 |

A second check generates 1,000 records with duplicates and compact callbacks as in the experiment and applies each in 20 random orderings. Every record ends in one final row.

## Second entity (`npm run shipment`, range across 5 runs, per 1,000 shipments): `results-shipment.json`

A synthetic shipment record with a `MUTABLE` field (the estimated delivery, revised by the carrier at every step) under the same delivery as the transaction entity.

| Way of writing | Weight changed | Value missing | Time behind | Wrong status | Stale estimate | Correct |
|---|---|---|---|---|---|---|
| Overwriting upsert | 188–211 | 624–660 | 697–757 | 697–757 | 617–679 | 141–182 |
| Timestamp-guarded upsert | 0 | 90–114 | 0 | 0 | 0 | 886–910 |
| Derived upsert, MUTABLE takes the last write | 0 | 0 | 0 | 0 | 637–676 | 324–363 |
| Derived upsert | 0 | 0 | 0 | 0 | 0 | 1,000 |

## Ordered delivery (`ORDERED=1 INSTANCES=1 HANDLERS=1`, what example-based tests do): `results-ordered.json`

Every transaction in its real order, full snapshots, no duplicates, no replay, one instance that handles one event at a time: every way of writing finishes with all 1,000 transactions correct.

### The same delivery with four instances (`ORDERED=1`): `results-ordered-instances.json`

The source still sends everything once, complete and in order. The events of one transaction are handled by several instances at the same moment, and the instances commit them in an order of their own. Concurrency alone is enough to break three of the six ways. Correct per 1,000 transactions, range across 5 runs:

| Way of writing | One instance, one handler | Four instances |
|---|---|---|
| Find, then save | 1,000 | 11–25 (duplicate rows for 945–967) |
| Overwriting upsert | 1,000 | 374–404 |
| Timestamp-guarded upsert | 1,000 | 1,000 |
| Checks in code | 1,000 | 651–673 |
| Checks in code, row lock | 1,000 | 1,000 |
| Derived upsert | 1,000 | 1,000 |

The timestamp guard is enough here, because every event is complete. It stops being enough when the source itself sends compact or late events (the main run).

## Share of compact callbacks (`COMPACT=0.05`, `COMPACT=0.5`): `results-compact-0.05.json`, `results-compact-0.5.json`

The main run makes 20% of the later events compact. The same run with 5% and with 50%, range across 5 runs, per 1,000 transactions:

| Compact callbacks | Overwriting upsert, correct | Timestamp-guarded upsert, value missing | Timestamp-guarded upsert, correct | Derived upsert, correct |
|---|---|---|---|---|
| 5% | 181–218 | 24–29 | 971–976 | 1,000 |
| 20% (main run) | 154–198 | 91–106 | 894–909 | 1,000 |
| 50% | 116–149 | 211–251 | 749–789 | 1,000 |

The guard loses values at every share, and the loss grows with the share. The derived upsert does not depend on it.

Entities and delivery order are seeded; the timing of the instances is not, so exact counts vary between runs. The pattern does not.

## Run

Requires Node.js 20+ and a PostgreSQL 16 instance (defaults: unix socket in `/tmp`, user `postgres`; override with `PGHOST`, `PGUSER`, etc.).

```bash
npm install
npm start                                   # 5 runs × 1,000 transactions per strategy, 4 instances × 4 handlers
PERF=1 npx tsx src/run-all.ts 5 5000        # cost, no artificial delays
sh perf-interleaved.sh                      # cost, ways interleaved (writes rr/*.json)
NET_DELAY_MS=1 npx tsx src/relay.ts &       # then: PGHOST=127.0.0.1 PGPORT=6432 PERF=1 npx tsx src/run-all.ts 5 5000
ORDERED=1 INSTANCES=1 HANDLERS=1 npx tsx src/run-all.ts 1 1000
ORDERED=1 npx tsx src/run-all.ts 5 1000           # in order from the source, four instances
INTERLEAVED=1 npx tsx src/run-all.ts 5 1000 # reprocessing mixed into live delivery
BURST=1 npx tsx src/run-all.ts 5 1000       # events of one transaction delivered together
INSTANCES=1 HANDLERS=1 ONLY=A_save,B_overwrite_upsert,E_guarded_upsert npx tsx src/run-all.ts 5 1000
COMPACT=0.5 ONLY=B_overwrite_upsert,E_guarded_upsert,D_derived_upsert npx tsx src/run-all.ts 5 1000  # another share of compact callbacks
SAME_TIME=1 ONLY=E_guarded_upsert,F_per_field_guard,D_derived_upsert npx tsx src/run-all.ts 5 1000  # adjacent steps share one update time
REPLAY_NEWER=1 ONLY=E_guarded_upsert,F_per_field_guard,D_derived_upsert npx tsx src/run-all.ts 5 1000  # reprocessing stamps 1 ms later
ONLY=D_derived_upsert npx tsx src/run-all.ts 1 1000
# OUT=file.json sets the output file (default results.json)
npm run converge                            # order independence, with counterexamples
npm run refuse-or-merge                     # three cases: refusing trigger, merging trigger, guard
npm run audit-cases                         # what the audit names after writes made by hand
npm run audit-injected                      # 5,000 transactions, deliberate errors, audit
npm run shipment                            # the experiment on the second entity
npm run derive
npm run typecheck
```
