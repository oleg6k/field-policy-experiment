# Per condition: how many statements run, how many leave every record correct, the range of correct records.
import json, glob, os, sys
res = {}
for d in sorted(glob.glob('llm/out/*/')):
    cond = os.path.basename(d.rstrip('/')); rows = []
    for f in sorted(glob.glob(d + '*.sql')):
        r = {'statement': os.path.basename(f)}
        for mode in ('scattered', 'burst'):
            p = f[:-4] + f'.{mode}.json'
            if os.path.exists(p):
                runs = json.load(open(p))['G_generated']
                r[mode] = [x['correct'] for x in runs]; r[mode + '_entities'] = runs[0]['entities']
            else:
                e = f[:-4] + f'.{mode}.err'
                r[mode] = None; r[mode + '_error'] = open(e).read().strip().splitlines()[0][:160] if os.path.exists(e) else 'not run'
        rows.append(r)
    res[cond] = rows
json.dump(res, open('results-llm.json', 'w'), indent=1)
for cond, rows in res.items():
    ok = [r for r in rows if r['scattered'] and r['burst']]
    full = [r for r in ok if all(c == r['scattered_entities'] for c in r['scattered'] + r['burst'])]
    allc = [c for r in ok for c in r['scattered'] + r['burst']]
    print(f"{cond}: {len(rows)} statements, {len(ok)} run, {len(full)} always correct, correct records {min(allc) if allc else '-'}..{max(allc) if allc else '-'}")
    if '-v' in sys.argv:
        for r in rows: print('  ', r['statement'], r['scattered'], r['burst'], r.get('scattered_error',''))
