# Aqua above/below from the deck plans. Positions = OCR of the printed room numbers (ocr/d<N>-pos.json).
# Decks are lined up through shafts that run straight up the ship (Haven private elevators, aft lifts, fwd lifts).
import json, numpy as np
rows = {(r['d'], r['n']): r for r in json.load(open('aqua-dev.json'))}
# anchor x (fraction of that deck's picture): (haven elevators | None, aft lifts, fwd lifts)
ANCH = {9: (0.231, 0.407, 0.700), 10: (None, 0.379, 0.691), 11: (None, 0.3825, 0.698),
        12: (None, 0.3836, 0.7098), 13: (0.1866, 0.3847, 0.7136), 14: (0.1853, 0.3856, 0.718),
        15: (0.182, 0.3833, 0.717), 16: (0.1887, 0.3927, 0.7364)}
REF = 15
def fit(d):
    a, r = ANCH[d], ANCH[REF]
    xs = [p for p in a if p is not None]; ys = [r[i] for i, p in enumerate(a) if p is not None]
    return np.polyfit(xs, ys, 1)
T = {d: fit(d) for d in ANCH}
to_ref = lambda d, x: float(np.polyval(T[d], x))
# Labelled public rooms, measured off each deck's own picture (x range, which bands they cover).
IN, OUT = {'in'}, {'out'}
VENUES = {
  15: [('Mandara Spa & Salon', 0.758, 0.99, IN, 'both'), ('Splash Academy', 0.642, 0.704, IN, 'both')],
  14: [('Entourage', 0.642, 0.704, IN, 'both')],
  16: [('Mandara Spa & Salon', 0.785, 0.915, IN, 'both'), ('Pulse Fitness Center', 0.915, 0.99, IN | OUT, 'both'),
       ('The Haven Lounge & Bar', 0.140, 0.311, IN | OUT, 'port'), ('The Haven Restaurant', 0.140, 0.311, IN | OUT, 'starboard'),
       ('The Haven Sundeck', 0.0, 0.140, IN | OUT, 'both')],
  12: [('Studio Lounge', 0.854, 0.873, IN, 'both'), ('Medical Center', 0.603, 0.695, IN, 'both')],
}
INBOARD = {'Inside', 'Studio'}
HALF = 0.0045          # half a cabin width, in the reference frame
decks = {}
for d in ANCH:
    pos = json.load(open(f'ocr/d{d}-pos.json'))
    rs = []
    for n, p in pos.items():
        r = rows.get((d, n))
        if not r: continue                      # only rooms we store; missing rooms are reported separately
        band = 'in' if r['c'] in INBOARD else 'out'
        rs.append({'n': n, 'x': to_ref(d, p['x']), 'band': band, 'side': None, 'cat': r['c']})
    decks[d] = rs
sides = {(d, n): s for (d, n), s in json.load(open('sides.json')).items()} if False else None
def overlap(a0, a1, b0, b1): return max(0.0, min(a1, b1) - max(a0, b0))
QUIET_ROOMS = {'Medical Center'}
def look(d, room, other):
    if other not in decks: return ('unknown', None)
    x0, x1 = room['x'] - HALF, room['x'] + HALF
    for name, v0, v1, bands, vside in VENUES.get(other, []):
        v0r, v1r = to_ref(other, v0), to_ref(other, v1)
        if room['band'] in bands and (vside == 'both' or vside == room['side']) and overlap(x0, x1, v0r, v1r) >= HALF:
            # A quiet labelled room (the medical centre) is neither cabins nor a noise source: say nothing.
            return ('unknown', None) if name in QUIET_ROOMS else ('open', name)
    for o in decks[other]:
        if o['band'] == room['band'] and o['side'] == room['side'] and overlap(x0, x1, o['x'] - HALF, o['x'] + HALF) >= HALF * 0.8:
            return ('cabins', o['n'])
    return ('unknown', None)
def side_of(d, n):
    if n in ('13850', '14828'): return 'center'
    g = n[len(str(d))]
    if d == 12 and g == '5': return 'port' if int(n) <= 12541 else 'starboard'
    if d == 13 and g == '5': return 'starboard' if n == '13574' or int(n) > 13545 else 'port'
    return 'port' if g in '12' else 'starboard'
for d, rs in decks.items():
    for r in rs: r['side'] = side_of(d, r['n'])
out = []
for d, rs in sorted(decks.items()):
    for r in sorted(rs, key=lambda r: r['n']):
        ak, an = look(d, r, d + 1); bk, bn = look(d, r, d - 1)
        old = rows[(d, r['n'])]
        out.append({'deck': d, 'cabin': r['n'], 'cat': r['cat'], 'side': r['side'], 'band': r['band'],
                    'above': ak, 'above_venue': an if ak == 'open' else None, 'above_room': an if ak == 'cabins' else None,
                    'below': bk, 'below_venue': bn if bk == 'open' else None, 'below_room': bn if bk == 'cabins' else None})
json.dump(out, open('stack.json', 'w'), indent=0)
