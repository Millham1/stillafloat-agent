-- Norwegian Aqua: port/starboard, read from the operator deck plans (2026-12-09).
--
-- WHY: 1,768 of Aqua's 1,776 rooms were stored as "port". The booked-cabin check printed
-- "PORT" on starboard rooms. Mark caught it on 14701, which is starboard.
--
-- HOW IT WAS READ: every Aqua deck plan in the deck-plans bucket (norwegian-aqua/deck-N.jpg,
-- decks 5 and 9-16; bow is on the right, so the top of the picture is port and the bottom
-- is starboard) was enlarged and read room number by room number. On every deck, the rooms
-- printed on the port half are numbered <deck>1xx / <deck>2xx and the rooms on the starboard
-- half are <deck>7xx / <deck>8xx. That includes the forward suites (e.g. 9100 above the
-- centreline, 9700 below) and the aft Haven rooms (13248 port, 13848 starboard).
-- The stored x/y could NOT be used: a few hundred rooms sit at a made-up y near the
-- centreline (in the corridor on the picture), so the printed numbers are the source.
--
-- Exceptions read off the plan:
--   * Studios (<deck>5xx, decks 12-13) are in the middle of the ship. They split at their own
--     centre corridor: 12501-12541 and 13501-13545 are on the port half, 12543-12567 and
--     13547-13577 on the starboard half. 13574 sits beside 13759 on the starboard half.
--   * 13850 and 14828, the aft Haven suites on decks 13 and 14, sit on the centreline: "center".
--
-- Safe to re-run. Touches norwegian-aqua only (Aqua is its own class rep; nothing derives
-- from it). Before this ran, every row was 'port' except 5824-5838 (8 rows 'starboard').

update cabins set side = case
    when cabin_num in ('13850', '14828') then 'center'
    when deck = 12 and substr(cabin_num, 3, 1) = '5'
      then case when cabin_num::int <= 12541 then 'port' else 'starboard' end
    when deck = 13 and substr(cabin_num, 3, 1) = '5'
      then case when cabin_num = '13574' then 'starboard'
                when cabin_num::int <= 13545 then 'port' else 'starboard' end
    when substr(cabin_num, length(deck::text) + 1, 1) in ('1', '2') then 'port'
    when substr(cabin_num, length(deck::text) + 1, 1) in ('7', '8') then 'starboard'
    else side
  end
where ship_slug = 'norwegian-aqua';

-- Check: expect 0 rows left over, and a near-even split.
--   select side, count(*) from cabins where ship_slug = 'norwegian-aqua' group by side;
--   select cabin_num from cabins where ship_slug = 'norwegian-aqua'
--     and substr(cabin_num, length(deck::text) + 1, 1) not in ('1','2','5','7','8');
