cabin-advisor/placement — port/starboard and "what is beside, above and below this room", read off the
operator deck plans. Started 2026-12-09 from Mark's report on Norwegian Aqua 14701 (starboard, end of the
hallway by the bridge area, Mandara Spa & Salon above).

Side fixes (already applied to DEV 2026-12-09):
  norwegian-aqua-side.sql        printed room numbers on every Aqua deck: x1xx/x2xx port, x7xx/x8xx starboard
  msc-world-atlantic-side.sql    odd = port, even = starboard, read on sister World America's plans

Above / below / corridor (needs migration 0084 first):
  norwegian-aqua-placement.sql   generated; do not hand-edit — re-run the tools

Tools (run from a folder holding plans/aqua-N.jpg and aqua-dev.json = the cabins rows):
  swiftc -O ocr.swift -o ocr                      macOS Vision OCR, free and offline
  python ocr_deck.py plans/aqua-14.jpg 14 ocr/d14.json && python consensus.py ocr/d14.json
  python aqua_stack.py      above/below: decks lined up on the elevator shafts (Haven, aft, forward)
  python aqua_corridor.py   rooms within 4 doors (counted) of a lobby, stairwell or labelled public room

Rules: a blank area on the plan is "unknown", never "cabins" and never a venue. Venue names are kept
exactly as printed on the plan, because the page shows them unchanged in both languages.
