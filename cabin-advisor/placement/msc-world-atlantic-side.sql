-- MSC World Atlantic: port/starboard, read from the World-class deck plans (2026-12-09).
--
-- WHY: World Atlantic had 1,915 rooms "port" and 432 "starboard". Its stored y only spans the
-- top half of the ship (deck 10: every room between 0.06 and 0.45), so splitting at the
-- middle put nearly every room on port.
--
-- SOURCE: we hold no plan pictures for Atlantic itself. We hold MSC's plans for its sister
-- World America (deck-plans bucket, msc-world-america/deck-N.jpg, bow on the right, so the
-- top of the picture is port). Atlantic shares 2,264 of its 2,347 room numbers with America,
-- on the same 12 decks. Read on America decks 5, 9, 10, 14 and 19: odd room numbers are printed
-- on the port side and even numbers on the starboard side, the inside blocks included.
-- Independent check: World Europa, loaded separately from its own source, already
-- has every odd room port and every even room starboard apart from the exceptions below.
--
-- Exceptions read off the plan (and already stored this way on every World-class ship):
--   * Deck 5: the ocean-view run 5089-5115 is odd-numbered but sits along the starboard side;
--     inside room 5035 is on the starboard half (5037 beside it is port).
--   * Deck 19: the inside block 19503-19525 sits just starboard of the centreline, with the
--     even block 19502-19512 outboard of it.
-- Non-numeric room ids (16138H) keep their current value.
--
-- Safe to re-run. Touches msc-world-atlantic only (nothing derives from it).

update cabins set side = case
    when deck = 5  and cabin_num ~ '^\d+$' and cabin_num::int between 5089 and 5115 then 'starboard'
    when cabin_num = '5035' then 'starboard'
    when deck = 19 and cabin_num ~ '^\d+$' and cabin_num::int between 19501 and 19599 then 'starboard'
    when cabin_num ~ '^\d+$' and cabin_num::int % 2 = 1 then 'port'
    when cabin_num ~ '^\d+$' and cabin_num::int % 2 = 0 then 'starboard'
    else side
  end
where ship_slug = 'msc-world-atlantic';

-- Check: select side, count(*) from cabins where ship_slug = 'msc-world-atlantic' group by side;
