-- Norwegian Aqua: rooms that are the last door at the forward end of their hallway, beside the
-- bridge area, read off the operator deck plan for deck 14 (2026-12-15). REQUIRES migration 0085.
-- 14701 (Mark 2026-12-15), then 14700 (starboard) and 14100 (port), which end their rows at the
-- same spot on the plan (Mark 2026-12-16).
update cabins set corridor_end = 'bridge'
where ship_slug = 'norwegian-aqua' and deck = 14 and cabin_num in ('14701', '14700', '14100');
