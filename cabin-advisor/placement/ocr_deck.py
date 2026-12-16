# ocr_deck.py <plan.jpg> <deck> <out.json>: OCR an NCL plan in both orientations, keep room-number tokens with positions in the ORIGINAL image frame (0..1).
import sys, json, re, subprocess, os, tempfile
from PIL import Image, ImageOps
src, deck, out = sys.argv[1], sys.argv[2], sys.argv[3]
OCR = os.path.join(os.path.dirname(__file__), 'ocr')
im = Image.open(src).convert('RGB')
W, H = im.size
# per-pixel max channel drives saturated fills toward white, keeps dark ink dark; autocontrast; 3x
g = Image.merge('RGB', im.split()).point(lambda v: v)
mx = Image.fromarray(__import__('numpy').asarray(im).max(axis=2).astype('uint8'))
mn = Image.fromarray(__import__('numpy').asarray(im).min(axis=2).astype('uint8'))
pat = re.compile(r'(?<!\d)(' + re.escape(deck) + r'\d{2,3})(?!\d)')
hits = []
for name, base in (('max', mx), ('min', ImageOps.invert(mn))):
    base = ImageOps.autocontrast(base).resize((W*3, H*3))
    for rot in (0, 90, 270):
        img = base.rotate(rot, expand=True)
        with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as f:
            img.save(f.name); p = f.name
        res = subprocess.run([OCR, p], capture_output=True, text=True).stdout.splitlines()
        os.unlink(p)
        for line in res:
            o = json.loads(line)
            t = o['t'].replace('O', '0').replace('o', '0').replace('I', '1').replace('l', '1')
            for m in pat.finditer(t):
                rx, ry = o['x'], o['y']
                if rot == 0: x, y = rx, ry
                elif rot == 90: x, y = 1 - ry, rx        # CCW: orig x = W - ry
                else: x, y = ry, 1 - rx                  # CW
                hits.append({'n': m.group(1), 'x': round(x, 4), 'y': round(y, 4), 'c': round(o['c'], 2), 'src': f'{name}{rot}'})
json.dump({'W': W, 'H': H, 'hits': hits}, open(out, 'w'))
print(src, len(hits), 'hits,', len({h['n'] for h in hits}), 'distinct')
