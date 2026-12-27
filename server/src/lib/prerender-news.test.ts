// prerender-news.test.ts — the index policy and the deeper sections (2026-09-09).
//
// Search Console showed the site-wide collapse tracked Google refusing story pages
// outright ("Crawled - currently not indexed" on everything since mid-August). Two
// things changed in the prerender: Low-impact stories are no longer submitted to the
// index, and the two original sections render as paragraphs with a real
// modified-date signal, so the deepened back catalogue is re-read as new content.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEPTH_FLOOR_IMPACT_WORDS,
  DEPTH_FLOOR_TAKE_WORDS,
  belowDepthFloor,
  CARD_TEASER_CHARS,
  FEED_BATCH,
  cardTeaser,
  feedPageHtml,
  teaser,
  hubPageHtml,
  hubNotesFor,
  hubNotesHtml,
  liveHubSlugs,
  hubRailHtml,
  feedXml,
  mentionsPort,
  planBlockHtml,
  planningGuides,
  sitemapFreshness,
  FEED_XML_STORIES,
  FRESHNESS_WINDOW_DAYS,
  PLANNING_GUIDE_SLUGS,
  isNoindex,
  pickRelated,
  railHubs,
  relatedTerms,
  renderParagraphs,
  sitemapXml,
  storyPageHtml,
  storySlug,
  type NewsStory,
} from "./prerender-news";
import { hubBySlug, NEWS_HUBS } from "./news-hubs";
import type { Guide } from "./prerender-guides";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const base: NewsStory = {
  id: "https://example.com/story-1",
  title: "Royal Caribbean Cancels Serenade Alaska Sailing",
  summary: "Summary text.",
  travelerImpact: "If you are booked on the September 12 sailing, call the line before Friday.",
  editorialReasoning: "My read is that the propulsion fault is the real story.\n\nI would hold the booking.",
  impactLevel: "Medium",
  approvedAt: "2026-09-01T12:00:00.000Z",
  link: "https://example.com/story-1",
};
const low: NewsStory = { ...base, id: "https://example.com/story-2", title: "Line Names Chief Dog Officer", impactLevel: "Low" };
// `base` keeps its short sections for the rendering tests. Index-policy tests use a
// story at real depth: since 2026-09-13 a page under the depth floor is noindex.
const pad = (text: string, n: number): string => `${text} ${Array.from({ length: n }, () => "detail").join(" ")}`;
const indexable: NewsStory = { ...base, travelerImpact: pad(base.travelerImpact!, 40), editorialReasoning: pad(base.editorialReasoning!, 80) };

describe("index policy", () => {
  it("keeps Low-impact stories out of the index, Medium/High in", () => {
    assert.equal(isNoindex(low, storySlug(low), "en"), true);
    assert.equal(isNoindex(low, storySlug(low), "es"), true);
    assert.equal(isNoindex(indexable, storySlug(indexable), "en"), false);
    assert.equal(isNoindex({ ...indexable, impactLevel: "High" }, "x", "en"), false);
    assert.equal(isNoindex({ ...indexable, impactLevel: "" }, "x", "en"), false, "no level = no verdict = indexable");
  });
  it("an explicit seo-override pins a story either way", () => {
    assert.equal(isNoindex(low, "x", "en", { noindex: false }), false);
    assert.equal(isNoindex(base, "x", "en", { noindex: true }), true);
  });
  it("keeps the legacy zero-intent ES page out", () => {
    assert.equal(isNoindex(base, "carnival-s-website-is-down-for-18-hours-abc123", "es"), true);
    assert.equal(isNoindex(indexable, "carnival-s-website-is-down-for-18-hours-abc123", "en"), false);
  });
});

describe("story page", () => {
  it("writes the robots noindex meta only for pages the policy excludes", () => {
    assert.match(storyPageHtml(low, storySlug(low), "en", []), /<meta name="robots" content="noindex">/);
    assert.doesNotMatch(storyPageHtml(indexable, storySlug(indexable), "en", []), /<meta name="robots" content="noindex">/);
  });
  it("renders the two original sections as paragraphs, escaped", () => {
    const html = storyPageHtml({ ...base, travelerImpact: "Call <the> line.\n\nThen wait." }, storySlug(base), "en", []);
    assert.match(html, /<div class="traveler-impact-panel"><div class="tip-label">💡 What This Means For You<\/div><p>Call &lt;the&gt; line\.<\/p><p>Then wait\.<\/p><\/div>/);
    assert.match(html, /<div class="editorial-panel"><div class="tip-label">📝 Mark's Take<\/div><p>My read is that the propulsion fault is the real story\.<\/p><p>I would hold the booking\.<\/p><\/div>/);
  });
  it("carries contentUpdatedAt into dateModified so a rewritten page is re-read", () => {
    const html = storyPageHtml({ ...base, contentUpdatedAt: "2026-09-10T00:00:00.000Z" }, storySlug(base), "en", []);
    assert.match(html, /"dateModified":"2026-09-10T00:00:00.000Z"/);
    assert.doesNotMatch(storyPageHtml(base, storySlug(base), "en", []), /dateModified/);
  });
  it("the newer of contentUpdatedAt and the override's updatedAt wins", () => {
    const newerOverride = storyPageHtml({ ...base, contentUpdatedAt: "2026-09-10T00:00:00.000Z" }, storySlug(base), "en", [], { updatedAt: "2026-09-11T00:00:00.000Z" });
    assert.match(newerOverride, /"dateModified":"2026-09-11T00:00:00.000Z"/);
    const newerBody = storyPageHtml({ ...base, contentUpdatedAt: "2026-09-12T00:00:00.000Z" }, storySlug(base), "en", [], { updatedAt: "2026-09-11T00:00:00.000Z" });
    assert.match(newerBody, /"dateModified":"2026-09-12T00:00:00.000Z"/);
  });
});

describe("renderParagraphs", () => {
  it("splits on blank lines, joins single newlines, escapes, drops empties", () => {
    assert.equal(renderParagraphs("a\nb\n\n\n  c & d  \n\n"), "<p>a b</p><p>c &amp; d</p>");
    assert.equal(renderParagraphs(""), "");
  });
});

describe("news sitemap", () => {
  it("does not submit noindex pages, and dates rewritten pages by contentUpdatedAt", () => {
    const xml = sitemapXml([{ ...indexable, contentUpdatedAt: "2026-09-10T00:00:00.000Z" }, low]);
    const baseSlug = storySlug(indexable);
    const lowSlug = storySlug(low);
    assert.match(xml, new RegExp(`<loc>https://stillafloatcruising.com/news/${baseSlug}.html</loc><lastmod>2026-09-10</lastmod>`));
    assert.match(xml, new RegExp(`<loc>https://stillafloatcruising.com/es/news/${baseSlug}.html</loc>`));
    assert.doesNotMatch(xml, new RegExp(lowSlug), "a Low-impact story is not submitted in either language");
    assert.match(xml, /<loc>https:\/\/stillafloatcruising.com\/news.html<\/loc>/);
  });
  it("an override can pull a Low story back into the sitemap", () => {
    const xml = sitemapXml([low], { [String(low.id)]: { noindex: false } });
    assert.match(xml, new RegExp(storySlug(low)));
  });
});

// ── the hub rail ─────────────────────────────────────────────────────────────
// Mark, 2026-09-12: the pill block above the stories pushed the news down the
// page. The hub links belong in a plain list down the right instead.
const line = (id: string, title: string, day: string): NewsStory => ({
  ...base,
  id,
  title,
  approvedAt: `2026-09-${day}T12:00:00.000Z`,
});
const feed: NewsStory[] = [
  line("c1", "Carnival Cancels a Celebration Key Call", "10"),
  line("c2", "Carnival Raises Its Gratuity Rate", "09"),
  line("c3", "Carnival Jubilee Shifts Its Drydock", "08"),
  line("r1", "Wonder of the Seas Skips Nassau", "07"),
  line("r2", "Royal Caribbean Adds a Perfect Day Pass", "06"),
  line("r3", "Royal Caribbean Trims Its Drink Package", "05"),
  line("p1", "Princess Names a New Captain", "04"),
];
const assignments = {
  c1: ["carnival"], c2: ["carnival"], c3: ["carnival"],
  r1: ["royal-caribbean"], r2: ["royal-caribbean"], r3: ["royal-caribbean"],
  p1: ["princess"],
};

describe("hub rail", () => {
  it("is a plain list of links, not a row of pills", () => {
    const rail = hubRailHtml(feed, "en", assignments);
    assert.match(rail, /<aside class="hub-rail"/);
    assert.doesNotMatch(rail, /hub-nav/, "the pill nav is gone");
    assert.doesNotMatch(rail, /border-radius:999px/, "no pills in the rail");
    assert.doesNotMatch(rail, /style=/, "the rail is styled by class, not inline");
    assert.match(rail, /<a href="\/news\/carnival.html">Carnival Cruise Line<\/a>/);
  });
  it("only lists a line once it has real coverage, best-covered first", () => {
    const hubs = railHubs(feed, assignments).map((h) => h.slug);
    assert.deepEqual(hubs, ["carnival", "royal-caribbean"]);
    assert.ok(!hubs.includes("princess"), "one story is a thin page, not a rail entry");
    assert.equal(hubRailHtml([], "en", {}), "", "no covered lines = no rail");
  });
  it("a line below the story floor has no hub page, so nothing links to one", () => {
    const live = liveHubSlugs(feed, assignments);
    assert.deepEqual([...live].sort(), ["carnival", "royal-caribbean"]);
    assert.ok(!live.has("princess"), "one story: no page, no link from its story, no llms.txt line");
    assert.equal(liveHubSlugs([], {}).size, 0);
  });
  it("marks the line the reader is already on", () => {
    const rail = hubRailHtml(feed, "en", assignments, "carnival");
    assert.match(rail, /href="\/news\/carnival.html" aria-current="page"/);
    assert.doesNotMatch(rail, /royal-caribbean.html" aria-current/);
  });
  it("the Spanish rail links to the Spanish hubs", () => {
    const rail = hubRailHtml(feed, "es", assignments);
    assert.match(rail, /href="\/es\/news\/carnival.html"/);
    assert.match(rail, /Noticias por naviera/);
  });
  it("on a phone the rail lifts back above the stories instead of falling to the page bottom", () => {
    // DOM order puts the rail last, which on one column would bury it under
    // every story and the archive — roughly 20,000px down on the live feed.
    const css = hubPageHtml(hubBySlug("carnival")!, feed.slice(0, 3), "en", hubRailHtml(feed, "en", assignments));
    assert.match(css, /@media\(max-width:900px\)\{\.news-cols\{display:flex;flex-direction:column\}\.hub-rail\{order:-1/);
  });
  it("a hub page puts the stories first and the rail after, so it stacks below on a phone", () => {
    const hub = hubBySlug("carnival")!;
    const html = hubPageHtml(hub, feed.slice(0, 3), "en", hubRailHtml(feed, "en", assignments, "carnival"));
    assert.match(html, /<div class="news-cols">/);
    assert.ok(
      html.indexOf('class="news-col-main"') < html.indexOf('class="hub-rail"'),
      "stories come before the rail in the markup",
    );
    assert.match(html, /\.news-cols\{display:grid/, "the two-column rule ships with the page");
  });
});

describe("story page links up to its line", () => {
  const hub = hubBySlug("carnival")!;
  it("offers the line hub beside the feed link, and names the line over the related list", () => {
    const html = storyPageHtml(feed[0]!, storySlug(feed[0]!), "en", feed.slice(1, 3), undefined, [hub]);
    assert.match(html, /<a href="\/news\/carnival.html">More Carnival Cruise Line news<\/a>/);
    assert.match(html, /<h2>More Carnival Cruise Line news<\/h2>/);
  });
  it("falls back to the generic heading when the story is on no line", () => {
    const html = storyPageHtml(feed[0]!, storySlug(feed[0]!), "en", feed.slice(1, 3));
    assert.match(html, /<h2>More cruise news<\/h2>/);
    assert.doesNotMatch(html, /More Carnival/, "no hub link when the story has no line");
  });
  it("the Spanish story page uses the Spanish label and hub", () => {
    const html = storyPageHtml(feed[0]!, storySlug(feed[0]!), "es", feed.slice(1, 3), undefined, [hub]);
    assert.match(html, /href="\/es\/news\/carnival.html">Más noticias de Carnival</);
  });
});

// A TDZ hole tsc will not catch: the hub assignments are read inside the
// story-page loop, which is a nested block, so a use BEFORE the declaration
// compiles clean and then throws "Cannot access 'hubAssignmentsForPages'
// before initialization" at the first prerender tick on the box — which is how
// this shipped to dev on 2026-09-12. The order is the contract.
describe("prerender order", () => {
  it("classifies stories before any page reads the assignments", () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../src/lib/prerender-news.ts"),
      "utf8",
    );
    const declared = src.indexOf("const hubAssignmentsForPages = classified.assignments");
    const firstUse = src.indexOf("hubAssignmentsForPages[");
    assert.ok(declared > 0, "the assignments are still declared in runNewsPrerender");
    assert.ok(firstUse > 0, "a page still reads the assignments");
    assert.ok(declared < firstUse, "assignments must be computed before the first page reads them");
  });
});

// ── the original mapping ─────────────────────────────────────────────────────
// Mark, 2026-09-13: news.html is the homepage's news compilation with every
// approved story; "Open Story Detail" opens the cliffnote, which carries his
// paragraph of the gist and the link to the source. On 2026-07-13 the card was
// switched to that full gist paragraph for SEO, which made the cliffnote a
// repeat of the feed. These tests hold the mapping in place.
describe("teaser", () => {
  it("passes short text through untouched", () => {
    assert.equal(teaser("Call the line before Friday."), "Call the line before Friday.");
    assert.equal(teaser(""), "");
  });
  it("packs whole sentences up to the limit and never ends mid-sentence", () => {
    const a = "The ship skips Nassau on both October sailings.";
    const b = "Guests get a $50 onboard credit per stateroom.";
    const c = "Anyone booked on a Bahamas excursion should rebook with the line directly, because third-party refunds are not guaranteed.";
    const out = teaser(`${a} ${b} ${c}`, 120);
    assert.equal(out, `${a} ${b}`);
    assert.ok(out.length <= 120);
  });
  it("does not treat an abbreviation as the end of a sentence", () => {
    const out = teaser("The U.S. Coast Guard held the ship for six hours at St. Maarten. Guests missed the island entirely. The line has not offered compensation yet.", 70);
    assert.ok(out.startsWith("The U.S. Coast Guard held the ship for six hours at St. Maarten"), out);
    assert.doesNotMatch(out, /^The U\.S\.$/);
  });
  it("starts a Spanish sentence at an inverted question mark", () => {
    const out = teaser("El barco cambia de puerto. ¿Qué significa para tu crucero? Llama a la naviera antes del viernes para confirmar tu excursión.", 60);
    assert.equal(out, "El barco cambia de puerto. ¿Qué significa para tu crucero?");
  });
  it("cuts one overlong sentence on a word, with an ellipsis", () => {
    const long = "Travelers booked on any of the affected sailings between October and December ".repeat(6).trim() + ".";
    const out = teaser(long, 100);
    assert.ok(out.length <= 100, String(out.length));
    assert.ok(out.endsWith("…"));
    assert.doesNotMatch(out, /\s…$/, "no dangling space before the ellipsis");
    assert.ok(long.startsWith(out.slice(0, -1)), "a cut, not a rewrite");
  });
  it("collapses paragraph breaks", () => {
    assert.equal(teaser("One.\n\nTwo."), "One. Two.");
  });
});

const gist = (id: string, n: number): NewsStory => ({
  ...base,
  id: `https://example.com/g${id}`,
  title: `Story ${id} headline`,
  summary: `GIST-${id}: Mark's paragraph of the gist for story ${id}, which belongs on the cliffnote page only.`,
  travelerImpact: `IMPACT-${id}: If you are booked, call the line. The change applies to every sailing this fall. Anyone on a shore excursion should rebook directly with the line rather than a third party.`,
  editorialReasoning: `TAKE-${id}: My read is that this sticks.`,
  approvedAt: new Date(Date.UTC(2026, 8, 1) - n * 3600_000).toISOString(),
});

describe("feed card", () => {
  it("shows the opening of what it means for you, never the gist", () => {
    const s = gist("a", 0);
    const text = cardTeaser(s, "en");
    assert.ok(text.startsWith("IMPACT-a: If you are booked, call the line."), text);
    assert.ok(text.length <= CARD_TEASER_CHARS);
    assert.doesNotMatch(text, /GIST-a/);
  });
  it("falls back to Mark's take, then to the gist only so a card is never blank", () => {
    assert.match(cardTeaser({ ...gist("b", 0), travelerImpact: "" }, "en"), /^TAKE-b/);
    assert.match(cardTeaser({ ...gist("c", 0), travelerImpact: "", editorialReasoning: "" }, "en"), /^GIST-c/);
  });
  it("a card whose paragraph is the passenger impact carries the story page's own label; a fallback card carries none", () => {
    const withImpact = gist("m1", 0);
    const noImpact = { ...gist("m2", 1), travelerImpact: "" } as NewsStory;
    const html = feedPageHtml([withImpact, noImpact], "en");
    const cards = html.split('<article class="story').slice(1);
    assert.equal(cards.length, 2);
    assert.match(cards[0]!, /<p class="means-label">💡 What This Means For You<\/p>\n<p>IMPACT-m1/);
    assert.doesNotMatch(cards[1]!, /means-label/);
    assert.match(html, /<p class="feed-signature">💡 What This Means For You is on every story/);
    assert.match(feedPageHtml([withImpact], "es"), /<p class="feed-signature">💡 Lo que esto significa para ti está en cada historia/);
  });
  it("the Spanish card uses the Spanish field", () => {
    const s = { ...gist("d", 0), travelerImpact_es: "IMPACTO-d: Si tienes reserva, llama a la naviera." } as NewsStory;
    assert.match(cardTeaser(s, "es"), /^IMPACTO-d/);
  });
});

describe("feed page", () => {
  const stories = Array.from({ length: 25 }, (_, i) => gist(String(i), i));
  const cardCount = (html: string): number => (html.match(/<article class="story[" ]/g) || []).length;

  for (const lang of ["en", "es"] as const) {
    const html = feedPageHtml(stories, lang);
    it(`${lang}: no story's gist appears anywhere on the feed`, () => {
      for (const s of stories) assert.doesNotMatch(html, new RegExp(`GIST-${s.id!.slice(-2).replace(/^g/, "")}:`));
      assert.doesNotMatch(html, /GIST-/);
    });
    it(`${lang}: every story is a card, and every story page stays linked`, () => {
      assert.equal(cardCount(html), stories.length);
      assert.doesNotMatch(html, /class="archive"/, "no bare link list");
      for (const s of stories) assert.ok(html.includes(`/news/${storySlug(s)}.html`), storySlug(s));
    });
    it(`${lang}: the first ${FEED_BATCH} show, the rest wait behind Load More`, () => {
      assert.equal((html.match(/<article class="story">/g) || []).length, FEED_BATCH);
      assert.equal((html.match(/<article class="story is-later">/g) || []).length, stories.length - FEED_BATCH);
      assert.match(html, /id="load-more-news"/);
      assert.match(html, lang === "es" ? />Cargar más historias</ : />Load More Stories</);
      assert.match(html, /\.js article\.story\.is-later\{display:none\}/, "hidden only when JavaScript runs");
      assert.ok(html.indexOf('classList.add("js")') < html.indexOf("<body>"), "the flag is set before the body parses");
    });
  }
  it("no Load More button when everything already fits", () => {
    const html = feedPageHtml(stories.slice(0, FEED_BATCH), "en");
    assert.doesNotMatch(html, /load-more-news/);
    assert.doesNotMatch(html, /<article class="story is-later">/, "no card is held back");
  });
});

describe("hub page follows the same mapping", () => {
  const stories = Array.from({ length: 14 }, (_, i) => gist(`h${i}`, i));
  const html = hubPageHtml(hubBySlug("carnival")!, stories, "en");
  it("teaser cards, no gist, Load More, no link list", () => {
    assert.doesNotMatch(html, /GIST-/);
    assert.match(html, /IMPACT-h0:/);
    assert.match(html, /id="load-more-news"/);
    assert.doesNotMatch(html, /class="archive"/);
  });
});

describe("cliffnote page carries the gist", () => {
  it("gist first, then what it means for you, then Mark's take, then the source", () => {
    const s = gist("p", 0);
    const page = storyPageHtml(s, storySlug(s), "en", []);
    // Measure inside the story body: the page's own meta description may quote
    // the gist too, which is correct — it is this page's description.
    const html = page.slice(page.indexOf('<div class="story-content">'));
    const at = (needle: string): number => {
      const i = html.indexOf(needle);
      assert.ok(i > 0, `missing: ${needle}`);
      return i;
    };
    const order = [at("GIST-p:"), at("IMPACT-p:"), at("TAKE-p:"), at(">Read Full Article<")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });
});

// ── depth floor ──────────────────────────────────────────────────────────────
// 2026-09-13: Google indexes the deepened story pages again; 148 of 314 submitted
// English pages were still under the floor new stories must meet. Those stay out
// of the index (and the sitemap) until they are deepened.
const words = (n: number, w = "word"): string => Array.from({ length: n }, () => w).join(" ");
const deep: NewsStory = { ...base, id: "https://example.com/deep", impactLevel: "Medium", travelerImpact: words(DEPTH_FLOOR_IMPACT_WORDS), editorialReasoning: words(DEPTH_FLOOR_TAKE_WORDS) };

describe("depth floor", () => {
  it("a story at the floor is indexable", () => {
    assert.equal(belowDepthFloor(deep), false);
    assert.equal(isNoindex(deep, storySlug(deep), "en"), false);
  });
  it("one word short on either section keeps it out of the index, in both languages", () => {
    const thinImpact = { ...deep, travelerImpact: words(DEPTH_FLOOR_IMPACT_WORDS - 1) };
    const thinTake = { ...deep, editorialReasoning: words(DEPTH_FLOOR_TAKE_WORDS - 1) };
    for (const s of [thinImpact, thinTake]) {
      assert.equal(isNoindex(s, storySlug(s), "en"), true);
      assert.equal(isNoindex(s, storySlug(s), "es"), true, "Spanish follows the English decision");
    }
  });
  it("a longer Spanish translation does not rescue a thin story", () => {
    const s = { ...deep, editorialReasoning: words(20), editorialReasoning_es: words(200, "palabra") } as NewsStory;
    assert.equal(isNoindex(s, storySlug(s), "es"), true);
  });
  it("an override keeps a thin page that still earns traffic", () => {
    const s = { ...deep, editorialReasoning: words(10) };
    assert.equal(isNoindex(s, storySlug(s), "en", { noindex: false }), false);
  });
  it("a thin page is not submitted in the sitemap", () => {
    const s = { ...deep, id: "https://example.com/thin", title: "Thin One", editorialReasoning: words(10) };
    const xml = sitemapXml([deep, s]);
    assert.match(xml, new RegExp(storySlug(deep)));
    assert.doesNotMatch(xml, new RegExp(storySlug(s)));
  });
});

// --- related stories pick by SUBJECT, not recency (audit 2026-09-20, task 6a9c9968) ---
// Every Carnival story linked to the same three — the three NEWEST in the hub — because the
// old selection was filter(sameHub).slice(0,3) over a newest-first list. 64 of 67 Carnival
// pages got no sibling link, and a Manhattan-terminal story pointed at two Galveston stories.
describe("related stories", () => {
  it("relatedTerms drops words that carry no signal inside a cruise hub", () => {
    const t = relatedTerms("Carnival Jubilee adds Galveston sailings for 2028");
    assert.ok(t.has("jubilee") && t.has("galveston"), "keeps the ship and the port");
    assert.ok(!t.has("carnival"), "the line name is in every title in the hub");
    assert.ok(!t.has("sailings"), "generic cruise vocabulary carries no signal");
  });

  it("pickRelated prefers a shared subject over a newer story", () => {
    const story = { id: "a", title: "Carnival Venezia guests warned about the Manhattan terminal" };
    const pool = [
      { id: "n1", title: "Carnival Jubilee adds Galveston sailings for 2028" },
      { id: "n2", title: "Carnival Miracle guests told to skip early arrival" },
      { id: "n3", title: "Carnival Tropicale bookings open, Galveston debut" },
      { id: "m1", title: "Manhattan terminal construction closes a lane" },
    ];
    const got = pickRelated(story, pool, 3).map((s) => s.id);
    assert.equal(got[0], "m1", "the Manhattan story shares the subject and must lead");
  });

  it("pickRelated never returns the story itself and still fills when nothing matches", () => {
    const story = { id: "a", title: "Zzzz qqqq wwww" };
    const pool = [{ id: "a", title: "Zzzz qqqq wwww" }, { id: "b", title: "Unrelated one" },
                  { id: "c", title: "Unrelated two" }];
    const got = pickRelated(story, pool, 3).map((s) => s.id);
    assert.ok(!got.includes("a"), "must never link to itself");
    assert.deepEqual(got, ["b", "c"], "falls back to newest-first so a page is never linkless");
  });

  it("pickRelated spreads links instead of pooling them on the newest three", () => {
    const pool = [
      { id: "1", title: "Jubilee Galveston terminal" }, { id: "2", title: "Miracle early arrival" },
      { id: "3", title: "Tropicale Galveston debut" }, { id: "4", title: "Venezia Manhattan terminal" },
      { id: "5", title: "Elation itinerary change" },
    ];
    const linked = new Set<string>();
    for (const s of pool) for (const r of pickRelated(s, pool, 3)) linked.add(r.id as string);
    assert.ok(linked.size >= 4, `subject-based linking must reach more than the newest 3 (reached ${linked.size})`);
  });
});


// ── Approved search batches, built 2026-12-14 ────────────────────────────────
// What Mark approved on the dashboard between 2026-11-25 and 2026-12-13 and
// nothing had built: links from the pages Google already shows to the pages it
// has never fetched, a feed, and a check on the sitemap's dates.
const guideSet: Guide[] = [
  ...PLANNING_GUIDE_SLUGS.map((slug, i) => ({
    slug,
    title: `Guide ${i} title`,
    title_es: `Guía ${i} título`,
    hook: `Hook ${i}`,
    hook_es: `Gancho ${i}`,
    bodyHtml: "<p>body</p>",
    bodyHtml_es: "<p>cuerpo</p>",
    updatedAt: "2026-09-30T01:49:14Z",
  })),
  { slug: "vancouver-cruise-embarkation-2026", title: "Vancouver", bodyHtml: "<p>en only</p>", hook: "EN only", updatedAt: "2026-07-26" },
  { slug: "room-concierge", title: "Room Concierge", title_es: "Concierge", toolHref: "/room-concierge.html" },
];

describe("the rail lists every line that has a page", () => {
  it("is not cut at the 14 best-covered lines", () => {
    const hubs = NEWS_HUBS.slice(0, 20);
    const many: NewsStory[] = [];
    const assigned: Record<string, string[]> = {};
    hubs.forEach((h, hi) => {
      for (let n = 0; n < 3 + (hubs.length - hi); n++) {
        const id = `${h.slug}-${n}`;
        many.push({ ...base, id, title: `Story ${id}` });
        assigned[id] = [h.slug];
      }
    });
    assert.equal(railHubs(many, assigned).length, 20);
    const rail = hubRailHtml(many, "en", assigned);
    for (const h of hubs) assert.ok(rail.includes(`href="/news/${h.slug}.html"`), `${h.slug} is linked`);
  });
  it("a tall rail scrolls inside itself instead of running off the bottom of the window", () => {
    const html = feedPageHtml(feed, "en", assignments);
    assert.match(html, /\.hub-rail\{max-height:calc\(100vh - 36px\);overflow-y:auto\}/);
    assert.match(html, /@media\(max-width:900px\)\{[^@]*\.hub-rail\{max-height:none;overflow-y:visible\}/, "a phone shows the whole list");
  });
  it("the Spanish AIDA hub is named the way Spanish searchers write it", () => {
    const aida = hubBySlug("aida")!;
    assert.equal(aida.es.name, "Cruceros AIDA");
    assert.equal(aida.es.h1, "Noticias de Cruceros AIDA");
    assert.equal(aida.en.name, "AIDA Cruises", "English is unchanged");
  });
});

describe("feed page: latest cruise news, dated, with the lines named", () => {
  const en = feedPageHtml(feed, "en", assignments, guideSet);
  const es = feedPageHtml(feed, "es", assignments, guideSet);
  it("the heading is the search it answers", () => {
    assert.match(en, /<h1>Latest Cruise News<\/h1>/);
    assert.match(es, /<h1>Últimas Noticias de Cruceros<\/h1>/);
    assert.doesNotMatch(en, /Travel Pulse<\/h1>/);
  });
  it("is dated from the newest story, not from the hour it was rebuilt", () => {
    assert.match(en, /<p class="feed-updated">Updated September 10, 2026<\/p>/);
    assert.match(es, /<p class="feed-updated">Actualizado 10 de septiembre de 2026<\/p>/);
  });
  it("names each covered line in the intro with a link to its hub", () => {
    assert.match(en, /Latest by line: <a href="\/news\/carnival.html">Carnival Cruise News<\/a>/);
    assert.match(en, /<a href="\/news\/royal-caribbean.html">Royal Caribbean News<\/a>/);
    assert.match(es, /Lo último por naviera: <a href="\/es\/news\/carnival.html">Noticias de Carnival<\/a>/);
    assert.doesNotMatch(en, /princess.html">Princess Cruises News/, "a line with no page is not named");
  });
  it("announces the feed", () => {
    assert.match(en, /<link rel="alternate" type="application\/rss\+xml" title="[^"]+" href="https:\/\/stillafloatcruising.com\/feed.xml">/);
    assert.match(es, /href="https:\/\/stillafloatcruising.com\/es\/feed.xml">/);
  });
});

describe("planning block", () => {
  it("lists the four booking guides in order, in the page's language", () => {
    const en = planningGuides(guideSet, "en");
    assert.deepEqual(en.map((g) => g.href), PLANNING_GUIDE_SLUGS.map((s) => `/guides/${s}.html`));
    assert.equal(planningGuides(guideSet, "es")[0]!.href, `/es/guides/${PLANNING_GUIDE_SLUGS[0]}.html`);
    assert.equal(planningGuides(guideSet, "es")[0]!.title, "Guía 0 título");
  });
  it("leaves out a guide that is not published in that language", () => {
    const enOnly = guideSet.map((g) => (g.slug === PLANNING_GUIDE_SLUGS[1] ? { ...g, title_es: "", bodyHtml_es: "" } : g));
    assert.equal(planningGuides(enOnly, "es").length, 3);
    assert.equal(planningGuides(enOnly, "en").length, 4);
  });
  it("the feed carries the guides, Work with Mark, the guides index and both port tools", () => {
    const en = feedPageHtml(feed, "en", assignments, guideSet);
    assert.match(en, /<h2>Planning &amp; booking<\/h2>/);
    for (const slug of PLANNING_GUIDE_SLUGS) assert.ok(en.includes(`href="/guides/${slug}.html"`), slug);
    assert.match(en, /<a class="btn" href="\/work-with-mark.html">Work with Mark →<\/a>/);
    assert.match(en, /<a class="all" href="\/guides.html">/);
    assert.match(en, /<a href="\/weather.html">Port weather forecasts<\/a><a href="\/webcams.html">Live port webcams<\/a>/);
    assert.ok(en.indexOf("load-more-news") === -1 || en.indexOf('class="plan-block"') > en.indexOf('id="load-more-news"'), "under the stories, never above them");
  });
  it("the Spanish feed carries the Spanish block and opens only Spanish pages", () => {
    const es = feedPageHtml(feed, "es", assignments, guideSet);
    assert.match(es, /<h2>Planifica tu crucero con Mark<\/h2>/);
    assert.match(es, /href="\/es\/work-with-mark.html"/);
    assert.match(es, /href="\/es\/guides.html"/);
    assert.match(es, /href="\/es\/weather.html"/);
    assert.match(es, /href="\/es\/webcams.html"/);
    const block = es.slice(es.indexOf('<section class="plan-block"'), es.indexOf("</section>", es.indexOf('<section class="plan-block"')));
    for (const m of block.matchAll(/href="([^"]+)"/g)) assert.ok(m[1]!.startsWith("/es/"), `${m[1]} is not a Spanish page`);
  });
  it("with no guides to list it is the plain CTA, never an empty list", () => {
    const html = planBlockHtml("en", []);
    assert.doesNotMatch(html, /plan-guides/);
    assert.match(html, /Work with Mark →/);
  });
  it("a hub keeps the question its CTA always asked, and gains the guides", () => {
    const html = hubPageHtml(hubBySlug("carnival")!, feed.slice(0, 3), "en", "", guideSet);
    assert.match(html, /<h2>Planning a cruise\?<\/h2>/);
    assert.ok(html.includes(`href="/guides/${PLANNING_GUIDE_SLUGS[0]}.html"`));
    assert.match(html, /href="\/work-with-mark.html"/);
  });
});

describe("a hub links to its twin in the other language", () => {
  it("English to Spanish and back, as a link a reader can see", () => {
    const en = hubPageHtml(hubBySlug("carnival")!, feed.slice(0, 3), "en");
    const es = hubPageHtml(hubBySlug("carnival")!, feed.slice(0, 3), "es");
    assert.match(en, /<a href="\/es\/news\/carnival.html" hreflang="es" lang="es">Leer en español →<\/a>/);
    assert.match(es, /<a href="\/news\/carnival.html" hreflang="en" lang="en">Read in English →<\/a>/);
  });
});

describe("a hub's dated written section", () => {
  const stored = {
    notes: {
      msc: [
        {
          heading: "MSC private islands",
          heading_es: "Las islas privadas de MSC",
          html: "<p>Ocean Cay is open.</p>",
          html_es: "<p>Ocean Cay está abierta.</p>",
          updatedAt: "2026-12-14T12:00:00Z",
        },
        { heading: "English only", html: "<p>Not translated yet.</p>", updatedAt: "2026-12-14T12:00:00Z" },
      ],
      carnival: "not a list",
    },
  };

  it("is read per hub, and anything malformed is no section at all", () => {
    assert.equal(hubNotesFor(stored, "msc").length, 2);
    assert.deepEqual(hubNotesFor(stored, "carnival"), []);
    assert.deepEqual(hubNotesFor(stored, "princess"), []);
    assert.deepEqual(hubNotesFor({}, "msc"), []);
    assert.deepEqual(hubNotesFor(null, "msc"), []);
  });

  it("shows above the stories with its heading and the date the words were checked", () => {
    const html = hubPageHtml(hubBySlug("msc")!, feed.slice(0, 3), "en", "", [], hubNotesFor(stored, "msc"));
    assert.match(html, /<section class="hub-note"><h2>MSC private islands<\/h2><p class="hub-note-date">Updated December 14, 2026<\/p><p>Ocean Cay is open\.<\/p><\/section>/);
    assert.ok(html.indexOf('class="hub-note"') < html.indexOf("<article"), "the section sits above the story list");
    assert.ok(html.indexOf('class="hub-note"') > html.indexOf("</h1>"), "and below the hub's headline");
  });

  it("never puts an untranslated section on the Spanish hub", () => {
    const es = hubNotesHtml(hubNotesFor(stored, "msc"), "es");
    assert.match(es, /Las islas privadas de MSC/);
    assert.match(es, /Actualizado/);
    assert.ok(!es.includes("English only") && !es.includes("Not translated"));
    assert.equal((es.match(/class="hub-note"/g) ?? []).length, 1);
  });

  it("leaves a hub with no section exactly as it was", () => {
    const html = hubPageHtml(hubBySlug("carnival")!, feed.slice(0, 3), "en");
    assert.ok(!html.includes('<section class="hub-note"'));
    assert.equal(hubNotesHtml([], "en"), "");
  });
});

describe("a story that mentions a port links to the port cameras", () => {
  const port: NewsStory = { ...indexable, id: "port-1", title: "Carnival Skips the Port of Nassau" };
  const none: NewsStory = { ...indexable, id: "none-1", title: "Line Changes Its Drink Package", summary: "The price went up.", travelerImpact: pad("The package costs more.", 40) };
  it("decides from the headline and the cliffnote", () => {
    assert.equal(mentionsPort(port), true);
    assert.equal(mentionsPort(none), false);
    assert.equal(mentionsPort({ ...none, summary: "Passports are checked at boarding." }), false, "'passports' is not a port");
  });
  it("links the page in the reader's language, and only when a port is named", () => {
    assert.match(storyPageHtml(port, storySlug(port), "en", []), /<a href="\/webcams.html"[^>]*>📹 Cruise port webcams: see the port live →<\/a>/);
    assert.match(storyPageHtml(port, storySlug(port), "es", []), /<a href="\/es\/webcams.html"/);
    assert.doesNotMatch(storyPageHtml(none, storySlug(none), "en", []), /webcams.html/);
  });
});

describe("RSS feed", () => {
  const many = Array.from({ length: FEED_XML_STORIES + 10 }, (_, i) => ({
    ...indexable,
    id: `feed-${i}`,
    title: `Feed story ${i} & more`,
    approvedAt: new Date(Date.UTC(2026, 11, 13) - i * 3600_000).toISOString(),
  }));
  const en = feedXml([low, ...many], guideSet, "en");
  const es = feedXml([low, ...many], guideSet, "es");
  const items = (xml: string): string[] => xml.match(/<item>.*?<\/item>/g) ?? [];
  it("is RSS that names itself", () => {
    assert.match(en, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<rss version="2.0"/);
    assert.match(en, /<atom:link href="https:\/\/stillafloatcruising.com\/feed.xml" rel="self" type="application\/rss\+xml"\/>/);
    assert.match(es, /<atom:link href="https:\/\/stillafloatcruising.com\/es\/feed.xml"/);
    assert.match(es, /<language>es-419<\/language>/);
  });
  it("carries the newest stories that are in the index, newest first, then every guide in that language", () => {
    const news = items(en).filter((i) => i.includes("<category>News</category>"));
    assert.equal(news.length, FEED_XML_STORIES);
    assert.ok(news[0]!.includes(`/news/${storySlug(many[0]!)}.html`));
    assert.ok(!en.includes(storySlug(low)), "a story kept out of the index is not announced");
    const guides = items(en).filter((i) => i.includes("<category>Guides</category>"));
    assert.equal(guides.length, 5, "four booking guides and the English-only guide; the tool tile has no page");
    assert.equal(items(es).filter((i) => i.includes("<category>Guías</category>")).length, 4, "the English-only guide is not in the Spanish feed");
    assert.ok(es.includes(`https://stillafloatcruising.com/es/guides/${PLANNING_GUIDE_SLUGS[0]}.html`));
  });
  it("dates every story and escapes its text", () => {
    assert.match(items(en)[0]!, /<pubDate>Sun, 13 Dec 2026 00:00:00 GMT<\/pubDate>/);
    assert.match(items(en)[0]!, /<title>Feed story 0 &amp; more<\/title>/);
    assert.doesNotMatch(en, /<title>[^<]*&(?!amp;|lt;|gt;|quot;)/);
  });
});

describe("sitemap freshness check", () => {
  const now = Date.UTC(2026, 11, 14, 12);
  const recent = (id: string, daysAgo: number): NewsStory => ({
    ...indexable,
    id,
    title: `Recent ${id}`,
    approvedAt: new Date(now - daysAgo * 24 * 3600_000).toISOString(),
  });
  const set = [recent("a", 1), recent("b", 3), { ...recent("c", 2), impactLevel: "Low" }, recent("old", FRESHNESS_WINDOW_DAYS + 5)];
  const xml = sitemapXml(set);
  it("passes the sitemap the prerender writes", () => {
    const r = sitemapFreshness(set, xml, {}, now);
    assert.deepEqual(r.problems, []);
    assert.equal(r.checked, 4, "two recent stories in two languages; the Low story and the old one are not held to it");
  });
  it("says which story is missing", () => {
    const loc = `https://stillafloatcruising.com/news/${storySlug(set[1]!)}.html`;
    const cut = xml.replace(new RegExp(`<url><loc>${loc}</loc>.*?</url>\\n?`), "");
    assert.notEqual(cut, xml);
    const r = sitemapFreshness(set, cut, {}, now);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0]!, /is missing from the news sitemap/);
    assert.ok(r.problems[0]!.includes(loc));
  });
  it("says when a date is not the story's", () => {
    const stale = xml.replace(/<lastmod>2026-12-13<\/lastmod>/g, "<lastmod>2026-11-01</lastmod>");
    const r = sitemapFreshness(set, stale, {}, now);
    assert.ok(r.problems.some((p) => /news.html is dated 2026-11-01, the newest story is 2026-12-13/.test(p)));
    assert.ok(r.problems.some((p) => /is dated 2026-11-01 in the news sitemap, the story says 2026-12-13/.test(p)));
  });
  it("a rewrite moves the date the check expects", () => {
    const rewritten = [{ ...set[1]!, contentUpdatedAt: "2026-12-13T08:00:00.000Z" }, set[0]!];
    assert.deepEqual(sitemapFreshness(rewritten, sitemapXml(rewritten), {}, now).problems.filter((p) => !/news.html/.test(p)), []);
    assert.ok(sitemapFreshness(rewritten, sitemapXml([set[1]!, set[0]!]), {}, now).problems.some((p) => /the story says 2026-12-13/.test(p)));
  });
  it("fails on an empty file", () => {
    assert.ok(sitemapFreshness(set, "", {}, now).problems.length >= 6);
  });
});
