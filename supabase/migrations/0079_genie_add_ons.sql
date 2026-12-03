-- 0079: Cruise Genie, what to price into the quote.
-- Two more facts on the one interview row (genie_sessions), sent with the finish step:
--   add_ons     what they asked Mark to price in: wifi, drinks, dining, or unsure ("tell me what is worth it").
--               NULL = the interview finished before this question existed; '{}' = "just the cruise".
--   room_asked  the room type they went on with from the price card (inside/oceanview/balcony/suite),
--               including a type that showed as sold out at the public price and so had no room picks.
ALTER TABLE public.genie_sessions
  ADD COLUMN IF NOT EXISTS add_ons    text[],
  ADD COLUMN IF NOT EXISTS room_asked text
    CHECK (room_asked IS NULL OR room_asked IN ('inside','oceanview','balcony','suite'));
