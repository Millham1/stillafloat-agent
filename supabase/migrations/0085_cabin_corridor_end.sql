-- 0085: a room at the very end of its hallway, beside the bridge area.
--
-- WHY (2026-12-09, Mark on Norwegian Aqua 14701): "rooms next to the bridge area should be
-- reasonably quiet and since they are at the end of the hallway there is no elevator or stair
-- noise to contend with." The page had no way to say a room is quiet for that reason.
--
-- 'bridge' is set only where the operator deck plan shows the room is the last door at the forward
-- end of its hallway and the bridge area lies past it. Null claims nothing.

alter table public.cabins
  add column if not exists corridor_end text
    constraint cabins_corridor_end_check check (corridor_end in ('bridge'));

comment on column public.cabins.corridor_end is
  '''bridge'' = last door at the forward end of its hallway, beside the bridge area, read off the operator deck plan. Null claims nothing.';
