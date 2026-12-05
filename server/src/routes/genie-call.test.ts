// Mark 2026-12-04: the Cruise Genie's chosen call time goes on his calendar. The times arrive as the page drew them (a day and a clock time on
// his clock); these check they become the right instants, and that his file says plainly whether the calendar holds the call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callInstants, fileRows } from "./genie";

// Friday 2026-12-04, 1:00 PM Eastern
const NOW = new Date("2026-12-04T18:00:00Z");

test("call times: a day and a clock time on Mark's clock become instants, in the order chosen", () => {
  assert.deepEqual(callInstants([{ iso: "2026-12-08", t: "3:00 PM" }, { iso: "2026-12-07", t: "7:30 AM" }, { iso: "2026-12-09", t: "12:00 PM" }], NOW),
    ["2026-12-08T20:00:00.000Z", "2026-12-07T12:30:00.000Z", "2026-12-09T17:00:00.000Z"]);
  assert.deepEqual(callInstants([{ iso: "2027-07-06", t: "12:30 AM" }], NOW), ["2027-07-06T04:30:00.000Z"], "summer time, and 12 AM is midnight");
});

test("call times: the past, repeats, a fourth time and anything that is not a real day and time are dropped", () => {
  assert.deepEqual(callInstants([{ iso: "2026-12-04", t: "9:00 AM" }], NOW), [], "earlier today");
  assert.deepEqual(callInstants([{ iso: "2026-12-08", t: "3:00 PM" }, { iso: "2026-12-08", t: "3:00 PM" }], NOW), ["2026-12-08T20:00:00.000Z"]);
  assert.equal(callInstants([1, 2, 3, 4].map((d) => ({ iso: `2026-12-1${d}`, t: "3:00 PM" })), NOW).length, 3);
  for (const bad of [{ iso: "2026-02-31", t: "3:00 PM" }, { iso: "2026-12-08", t: "15:00" }, { iso: "2026-12-08", t: "13:00 PM" }, { iso: "tomorrow", t: "3:00 PM" }, null, "x", {}]) {
    assert.deepEqual(callInstants([bad], NOW), [], JSON.stringify(bad));
  }
  assert.deepEqual(callInstants("2026-12-08 3:00 PM", NOW), []);
  assert.deepEqual(callInstants(undefined, NOW), []);
});

const base = {
  id: "x", first_name: "Pat", last_name: "Lee", email: "pat@example.com", phone: "555-010-0000", trip: null, ship_slug: null, ship_name: null, sailing: null,
  cabins: [], call_when: "Tue, Dec 8 at 3:00 PM (Eastern time)", status: "finished", created_at: "2026-12-04T18:00:00Z", finished_at: "2026-12-04T18:05:00Z", mark_note: null,
} as unknown as Parameters<typeof fileRows>[0];
const cal = (r: Parameters<typeof fileRows>[0]) => fileRows(r).find(([k]) => k === "On your calendar")?.[1];

test("Mark's file says whether the call is on his calendar", () => {
  assert.equal(cal({ ...base, call_event: { start: "2026-12-08T20:00:00.000Z", minutes: 30, event_id: "e1", booked_at: "2026-12-04T18:05:00Z" } }),
    "Tuesday, December 8 at 3:00 PM Eastern (phone call, 30 minutes)");
  assert.match(cal({ ...base, call_event: null }) ?? "", /Nothing was added/);
  assert.equal(cal({ ...base, call_when: null, call_event: null }), undefined, "no time chosen: no calendar line");
  assert.equal(cal({ ...base, status: "started", call_event: null }), undefined, "not finished yet: no calendar line");
});
