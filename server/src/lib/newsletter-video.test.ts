// newsletter-video.test.ts — replays the week of 2027-01-01 (the Shokz video led the issue for the
// umpteenth time while the Cuba and Margaritaville videos, both out that week, were passed over),
// with the channel's real videos as the six-hourly scan stored them that morning.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  latestLongVideos, pickIssueVideo, issueDate, askOpen, issueLeft, draftOpenForIssue, videoQuestion, type ChannelVideo,
} from "./newsletter-video";

const TZ = "America/New_York";
const MARGARITAVILLE = "jTKUi_3Fk2A";
const CUBA = "ItimylwFEwQ";
const TOOL = "j1prHIcpsT8";
const BID = "O15Xr7vI56o";
const JANUARY = "C8jRe76eAc0";
const SHOKZ = "5HuW50Fh12s";

// Stored newest first, Shorts between the long videos, as on prod.
const CHANNEL: ChannelVideo[] = [
  { id: MARGARITAVILLE, title: "Don’t Book a Margaritaville Cruise Until You Watch This", published: "2026-12-29T03:23:00Z", isShort: false, lang: "en", views: 832 },
  { id: "aCbo1hZAbek", title: "Booking a Brand New Cruise Ship? Know This First #shorts", published: "2026-12-29T03:19:00Z", isShort: true, lang: "en", views: 90 },
  { id: "9hKg9qqsjpI", title: "U.S. Strikes Cuba: What I'd Do If I Had a Cruise Booked #shorts", published: "2026-12-28T20:44:00Z", isShort: true, lang: "en", views: 400 },
  { id: CUBA, title: "U.S. Strikes Cuba: What Cruisers Should Expect", published: "2026-12-28T20:01:00Z", isShort: false, lang: "en", views: 766 },
  { id: TOOL, title: "First-Time Cruiser? You Need to See This Tool", published: "2026-12-18T20:14:00Z", isShort: false, lang: "en", views: 6 },
  { id: BID, title: "Should You Bid on a Cruise Cabin Upgrade? I Did the Math", published: "2026-12-18T02:07:00Z", isShort: false, lang: "en", views: 181 },
  { id: JANUARY, title: "January Cruise Deals vs. The Rest of the Year: I Priced It", published: "2026-12-07T03:59:00Z", isShort: false, lang: "en", views: 414 },
  { id: "-PFeR4dotog", title: "¿Cuánto cuesta de verdad que te bajen de un crucero?", published: "2026-11-02T03:41:00Z", isShort: false, lang: "es", views: 96, titleEs: "¿Cuánto cuesta de verdad que te bajen de un crucero?" },
  { id: "nolang00000", title: "An upload with no recorded language", published: "2026-12-30T00:00:00Z", isShort: false, views: 1 },
  { id: SHOKZ, title: "Shokz OpenFit: Lost the Charging Case, Shokz Said Buy a Whole New $200 Set", published: "2026-06-20T00:00:00Z", isShort: false, lang: "en", views: 2000 },
];

const NEXT_ISSUE = "2027-01-08";

test("the four offered are the four latest long English videos, newest first: no Short, no Spanish upload, none without a recorded language", () => {
  assert.deepEqual(latestLongVideos(CHANNEL).map((v) => v.id), [MARGARITAVILLE, CUBA, TOOL, BID]);
});

test("the order does not depend on how the scan stored them", () => {
  assert.deepEqual(latestLongVideos([...CHANNEL].reverse()).map((v) => v.id), [MARGARITAVILLE, CUBA, TOOL, BID]);
});

test("2027-01-01: the pinned Shokz video is not picked, however long it has been pinned", () => {
  // The picker is never told about the home page pin at all; the old video is simply not among the latest.
  const picked = pickIssueVideo({ videos: CHANNEL, issue: "2027-01-01", led: [] });
  assert.notEqual(picked?.video.id, SHOKZ);
});

test("Mark 2027-01-01, \"next week run the margaritaville video\": with no answer, the newest long video leads", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: NEXT_ISSUE, led: [SHOKZ] });
  assert.equal(picked?.video.id, MARGARITAVILLE);
  assert.equal(picked?.why, "newest");
});

test("the video he accepts on the brief leads, over the newest", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: NEXT_ISSUE, led: [SHOKZ], choice: { issue: NEXT_ISSUE, videoId: CUBA, at: "2027-01-06T13:00:00Z" } });
  assert.equal(picked?.video.id, CUBA);
  assert.equal(picked?.why, "accepted");
});

test("an answer given for one issue does not carry into the next", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: "2027-01-15", led: [SHOKZ, CUBA], choice: { issue: NEXT_ISSUE, videoId: CUBA, at: "2027-01-06T13:00:00Z" } });
  assert.equal(picked?.video.id, MARGARITAVILLE);
});

test("nothing repeats on its own: a video that led an issue is passed over for the next newest", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: "2027-01-15", led: [SHOKZ, MARGARITAVILLE] });
  assert.equal(picked?.video.id, CUBA);
});

test("he may accept a video that already led an issue: his answer wins", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: "2027-01-15", led: [MARGARITAVILLE], choice: { issue: "2027-01-15", videoId: MARGARITAVILLE, at: "2027-01-13T13:00:00Z" } });
  assert.equal(picked?.video.id, MARGARITAVILLE);
});

test("when all four have led and he has not answered, the issue carries no video rather than a repeat", () => {
  assert.equal(pickIssueVideo({ videos: CHANNEL, issue: "2027-02-05", led: [MARGARITAVILLE, CUBA, TOOL, BID] }), null);
});

test("an accepted video that has since left the channel falls back to the newest", () => {
  const picked = pickIssueVideo({ videos: CHANNEL, issue: NEXT_ISSUE, led: [], choice: { issue: NEXT_ISSUE, videoId: "gone0000000", at: "2027-01-06T13:00:00Z" } });
  assert.equal(picked?.video.id, MARGARITAVILLE);
});

test("an empty channel gives no video", () => {
  assert.equal(pickIssueVideo({ videos: [], issue: NEXT_ISSUE, led: [] }), null);
  assert.equal(videoQuestion({ videos: [], led: [], issue: NEXT_ISSUE, tz: TZ }), null);
});

// ── The week, on Mark's clock ────────────────────────────────────────────────
const at = (iso: string): Date => new Date(iso);

test("an issue is named by the Friday it goes out", () => {
  assert.equal(issueDate(at("2027-01-01T14:00:00Z"), TZ), "2027-01-01"); // Friday 9 AM ET
  assert.equal(issueDate(at("2027-01-02T14:00:00Z"), TZ), "2027-01-08"); // Saturday
  assert.equal(issueDate(at("2027-01-06T12:00:00Z"), TZ), "2027-01-08"); // Wednesday 7 AM ET
  assert.equal(issueDate(at("2027-01-07T14:00:00Z"), TZ), "2027-01-08"); // Thursday 9 AM ET
  assert.equal(issueDate(at("2027-01-09T03:30:00Z"), TZ), "2027-01-08"); // Friday 10:30 PM ET (already Saturday in UTC)
});

const LAST_WEEK = { status: "sent", generatedAt: "2026-12-31T14:03:00Z" };

test("the brief asks on Wednesday, Thursday and Friday, and not the rest of the week", () => {
  const days: Array<[string, boolean]> = [
    ["2027-01-02T12:00:00Z", false], // Sat
    ["2027-01-03T12:00:00Z", false], // Sun
    ["2027-01-04T12:00:00Z", false], // Mon
    ["2027-01-05T12:00:00Z", false], // Tue
    ["2027-01-06T12:00:00Z", true],  // Wed 7 AM ET
    ["2027-01-07T12:00:00Z", true],  // Thu 7 AM ET, two hours before the draft
    ["2027-01-08T12:00:00Z", true],  // Fri 7 AM ET, before the send
  ];
  for (const [when, open] of days) assert.equal(askOpen(at(when), TZ, LAST_WEEK), open, when);
});

test("the question stays open while this week's draft waits, and closes once the issue starts going out", () => {
  const drafted = { status: "pending", generatedAt: "2027-01-07T14:03:00Z" };
  assert.equal(askOpen(at("2027-01-07T21:00:00Z"), TZ, drafted), true);
  assert.equal(draftOpenForIssue(at("2027-01-07T21:00:00Z"), TZ, drafted), true);
  for (const status of ["sending", "sent"]) {
    const gone = { status, generatedAt: "2027-01-07T14:03:00Z" };
    assert.equal(askOpen(at("2027-01-08T15:00:00Z"), TZ, gone), false, status);
    assert.equal(issueLeft(at("2027-01-08T15:00:00Z"), TZ, gone), true, status);
    assert.equal(draftOpenForIssue(at("2027-01-08T15:00:00Z"), TZ, gone), false, status);
  }
});

test("last week's issue on file is neither this week's draft nor a reason to stop asking", () => {
  assert.equal(issueLeft(at("2027-01-06T12:00:00Z"), TZ, LAST_WEEK), false);
  assert.equal(draftOpenForIssue(at("2027-01-06T12:00:00Z"), TZ, { status: "pending", generatedAt: "2026-12-31T14:03:00Z" }), false);
  assert.equal(askOpen(at("2027-01-06T12:00:00Z"), TZ, null), true);
});

// ── The question on the brief ────────────────────────────────────────────────
test("the question lists the four with an Accept button each, and says what silence means", () => {
  const q = videoQuestion({ videos: CHANNEL, led: [{ videoId: SHOKZ, issue: "2027-01-01", at: "2027-01-01T14:05:00Z" }], issue: NEXT_ISSUE, tz: TZ });
  assert.ok(q);
  assert.equal(q.title, "Which video leads the newsletter going out Friday, Jan 8?");
  assert.match(q.body, /4 latest long videos/);
  assert.match(q.body, /With no answer, "Don’t Book a Margaritaville Cruise Until You Watch This" leads/);
  assert.equal(q.buttons.length, 4);
  for (const b of q.buttons) {
    assert.equal(b.label, "Accept");
    assert.equal(b.method, "POST");
  }
  assert.deepEqual(q.buttons.map((b) => b.path), [MARGARITAVILLE, CUBA, TOOL, BID].map((id) => `/api/newsletter/video-choice?videoId=${id}`));
  // out dates are on his clock: Margaritaville went up 10:23 PM ET on Dec 28 (Dec 29 in UTC)
  assert.equal(q.buttons[0]!.detail, "Don’t Book a Margaritaville Cruise Until You Watch This (out Dec 28, 832 views)");
  assert.equal(q.buttons[1]!.detail, "U.S. Strikes Cuba: What Cruisers Should Expect (out Dec 28, 766 views)");
});

test("a listed video that already led an issue says so, and silence then means the next one", () => {
  const q = videoQuestion({ videos: CHANNEL, led: [{ videoId: MARGARITAVILLE, issue: "2027-01-08", at: "2027-01-08T14:05:00Z" }], issue: "2027-01-15", tz: TZ });
  assert.ok(q);
  assert.equal(q.buttons[0]!.detail, "Don’t Book a Margaritaville Cruise Until You Watch This (out Dec 28, 832 views, led the Jan 8 issue)");
  assert.match(q.body, /With no answer, "U\.S\. Strikes Cuba: What Cruisers Should Expect" leads/);
});

test("when all four have led, the question says the issue goes out with no video", () => {
  const led = [MARGARITAVILLE, CUBA, TOOL, BID].map((videoId) => ({ videoId, issue: "2027-01-08", at: "2027-01-08T14:05:00Z" }));
  const q = videoQuestion({ videos: CHANNEL, led, issue: "2027-02-05", tz: TZ });
  assert.match(q!.body, /goes out with no video/);
});
