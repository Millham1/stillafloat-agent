# consensus.py <ocr.json> -> prints per-number median position + sighting count
import sys, json, statistics as st, collections
d = json.load(open(sys.argv[1]))
by = collections.defaultdict(list)
for h in d['hits']: by[h['n']].append(h)
out = {}
for n, hs in by.items():
    xs = [h['x'] for h in hs]; ys = [h['y'] for h in hs]
    mx, my = st.median(xs), st.median(ys)
    # keep sightings within 1.5% of the median (drops a stray mis-read elsewhere on the page)
    good = [h for h in hs if abs(h['x']-mx) < 0.015 and abs(h['y']-my) < 0.06]
    srcs = {h['src'] for h in good}
    out[n] = {'x': round(st.median([h['x'] for h in good]),4), 'y': round(st.median([h['y'] for h in good]),4), 'k': len(good), 'srcs': len(srcs), 'spread': round(max(xs)-min(xs),3)}
json.dump(out, open(sys.argv[1].replace('.json','-pos.json'),'w'), indent=0)
