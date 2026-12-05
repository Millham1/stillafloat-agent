-- 0081: Cruise Genie, the call on Mark's calendar (Mark 2026-12-04: "still afloat didn't get ... the appointment").
-- One more fact on the one interview row (genie_sessions), written by the finish step:
--   call_event  the appointment the site put on Mark's calendar for the first of the client's chosen call times
--               that was open: { start, minutes, event_id, booked_at }. NULL = none was made (no time chosen,
--               every chosen time already held a meeting, or the calendar did not answer); call_when still
--               holds every time the client picked, in words.
ALTER TABLE public.genie_sessions
  ADD COLUMN IF NOT EXISTS call_event jsonb;
