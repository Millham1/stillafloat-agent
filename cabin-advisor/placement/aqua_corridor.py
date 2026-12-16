# Corridor noise for Aqua from the plans (Mark's method, 2026-08-18): the rooms within 4 doors fore and aft
# of an elevator lobby, stairwell or labelled public room, on both rows of that corridor, plus the rooms
# across the corridor from it. Doors are COUNTED along each row, not measured.
import json
exec(open(__file__.replace('aqua_corridor.py', 'aqua_stack.py')).read().split('out = []')[0])
CAP = 0.07                              # a room more than ~7 doors of blank wall away is not "next to" it
QUIET = {'Medical Center'}              # labelled, but not a noise source: never spoken as one
def lobbies(d):
    hv, aft, fwd = ANCH[d]
    L = [('elevator lobby', 'lift', aft - 0.015, aft + 0.015), ('stairwell', 'stairs', aft - 0.048, aft - 0.030),
         ('elevator lobby', 'lift', fwd - 0.013, fwd + 0.013), ('stairwell', 'stairs', fwd + 0.025, fwd + 0.042)]
    if hv is not None: L.append(('The Haven private elevators', 'lift', hv - 0.008, hv + 0.008))
    return [(t, k, to_ref(d, a), to_ref(d, b), {'in', 'out'}) for t, k, a, b in L]
res = {}
for d, rs in decks.items():
    feats = lobbies(d) + [(n, 'venue', to_ref(d, a), to_ref(d, b), bands) for n, a, b, bands, vs in VENUES.get(d, []) if n not in QUIET]
    rowsets = {}
    for r in rs: rowsets.setdefault((r['band'], r['side']), []).append(r)
    for (band, side), row in rowsets.items():
        row.sort(key=lambda r: r['x'])
        for t, k, a, b, bands in feats:
            inside = [r for r in row if a <= r['x'] <= b]
            if band in bands and k == 'venue': inside = []          # the venue itself occupies that stretch of row
            aft = [r for r in row if r['x'] < a and a - r['x'] <= CAP][-4:]
            fwd = [r for r in row if r['x'] > b and r['x'] - b <= CAP][:4]
            for i, r in enumerate(inside + aft[::-1] + fwd):
                res.setdefault((d, r['n']), []).append((0 if r in inside else 1, t, k))
final = {}
for key, hits in res.items():
    hits.sort()
    kinds = {h[2] for h in hits}
    kind = 'lift' if 'lift' in kinds else ('stairs' if 'stairs' in kinds else 'venue')
    names = []
    for _, t, _k in hits:
        if t not in names: names.append(t)
    final[f'{key[0]}|{key[1]}'] = (' and '.join(names), kind)
json.dump(final, open('corridor.json', 'w'), indent=0)
print(len(final), 'rooms near a lobby, stairwell or public room')
