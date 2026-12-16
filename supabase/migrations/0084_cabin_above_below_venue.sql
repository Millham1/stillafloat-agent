-- 0084: name the public room directly above / below a cabin.
--
-- WHY (2026-12-09, Mark on Norwegian Aqua 14701): "above it is the Mandara Spa". The booked-cabin
-- check had no way to say so. above_kind/below_kind (0020) only say cabins | open | unknown, and the
-- single noise_nearby slot (0021) already holds the elevator lobby / stairwell beside the door, so a
-- room with BOTH (Aqua 14117-14123: stairwell beside, spa above) could only ever keep one of them.
--
-- These hold the venue's name as printed on the operator deck plan ("Mandara Spa", "Entourage teen
-- club"), read off the plan — never derived. When set, the matching *_kind is 'open'.
-- Null means no public room is known to be there, which is NOT a claim that cabins are.

alter table public.cabins
  add column if not exists above_venue text,
  add column if not exists below_venue text;

comment on column public.cabins.above_venue is
  'Public room directly above this cabin, as printed on the operator deck plan. Read from the plan, never derived.';
comment on column public.cabins.below_venue is
  'Public room directly below this cabin, as printed on the operator deck plan. Read from the plan, never derived.';
