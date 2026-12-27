// prerender-commentary.test.ts — every published commentary is a real page with its own address,
// its author and its date in the HTML (site audit, 2026-12-26).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  slugFromTitle, slugsOf, slugForNew, piecePath, piecePageHtml, pieceJsonLd, descriptionOf, bodyToHtml,
  expectedPages, commentarySitemapXml, dateLabel, hasSpanish, type CommentaryPiece,
} from "./prerender-commentary";

const farOut: CommentaryPiece = {
  id: "5ad58e8f-8101-4729-9921-4d996e61bf4a",
  title: "Book a Cruise Far Out and Keep a Spare Plan in Your Pocket",
  title_es: "Reserva tu Crucero con Mucha Anticipación y Guarda un Plan Alternativo en el Bolsillo",
  body_en: "<p>MSC moved a ship and three thousand people found out by email. Here is what I tell my own clients about booking eighteen months ahead, and why the spare plan matters more than the deposit.</p><p>Second paragraph.</p>",
  body_es: "<p>MSC movió un barco y tres mil personas se enteraron por correo. Esto es lo que les digo a mis clientes sobre reservar con dieciocho meses de anticipación.</p><p>Segundo párrafo.</p>",
  tags: ["Cruise Planning", "Cruise Itinerary Changes"],
  tags_es: ["Planificación de cruceros", "Cambios de itinerario"],
  status: "published",
  published_at: "2026-10-28T23:41:05.000Z",
  updated_at: "2026-12-26T20:41:00.000Z",
};
const princess: CommentaryPiece = {
  id: "4a2797fc-50bd-4e02-8625-5b5573287356",
  title: 'Princess Calls It "Consistency." Call It What It Is: More of Your Money, Held Longer.',
  body_en: "<p>" + "Princess changed its payment schedule. ".repeat(12) + "</p>",
  status: "published",
  published_at: "2026-09-20T15:00:00.000Z",
};

describe("the address of a piece", () => {
  it("is built from the title: lower case, words joined by hyphens, no quotes or punctuation", () => {
    assert.equal(slugFromTitle(farOut.title), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket");
    assert.equal(slugFromTitle(princess.title), "princess-calls-it-consistency-call-it-what-it-is-more-of-your-money-held-longer");
    assert.equal(slugFromTitle("Don't Skip Café Días & Nights"), "dont-skip-cafe-dias-and-nights");
    assert.equal(slugFromTitle("¿?"), "commentary", "a title with no letters still gets an address");
  });

  it("a very long title is cut at a word, never mid-word, and stays under 81 characters", () => {
    const s = slugFromTitle("The Drink Package Is Not a Deal and It Never Was Unless You Drink Like a Sailor on Shore Leave Every Single Day");
    assert.ok(s.length <= 80, `${s.length} characters`);
    assert.ok(!s.endsWith("-"));
    assert.ok("the-drink-package-is-not-a-deal-and-it-never-was-unless-you-drink-like-a-sailor-on-shore-leave-every-single-day".startsWith(s));
    assert.ok(/-(a|sailor|like|on|shore|leave|drink|you|unless|was|never)$/.test(s), `cut at a whole word: ${s}`);
  });

  it("two published pieces never share an address: the later one gets -2", () => {
    const twin: CommentaryPiece = { ...farOut, id: "a043e971-d6e7-461d-a082-2d5bf4997399", published_at: "2026-10-28T23:41:15.000Z" };
    const slugs = slugsOf([twin, farOut]);
    assert.equal(slugs.get(farOut.id), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket");
    assert.equal(slugs.get(twin.id), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket-2");
  });

  it("a copy that was taken down has no address, so the published one keeps the plain address", () => {
    const down: CommentaryPiece = { ...farOut, id: "a043e971-d6e7-461d-a082-2d5bf4997399", status: "unpublished", published_at: "2026-10-28T23:41:00.000Z" };
    const slugs = slugsOf([down, farOut]);
    assert.equal(slugs.has(down.id), false);
    assert.equal(slugs.get(farOut.id), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket");
  });

  it("an address that was written down never moves when the title is edited", () => {
    const edited: CommentaryPiece = { ...farOut, title: "Book Early and Keep a Spare Plan", slug: "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket" };
    assert.equal(slugsOf([edited]).get(edited.id), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket");
  });

  it("a new piece gets an address no published piece has", () => {
    const again: CommentaryPiece = { ...farOut, id: "new-id", status: "published", published_at: "2026-12-27T12:00:00.000Z" };
    assert.equal(slugForNew([farOut, princess], again), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket-2");
    assert.equal(slugForNew([princess], again), "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket");
  });

  it("English and Spanish share the slug", () => {
    assert.equal(piecePath("x-y", "en"), "/commentary/x-y.html");
    assert.equal(piecePath("x-y", "es"), "/es/commentary/x-y.html");
  });
});

describe("the page of a piece", () => {
  const slug = "book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket";
  const en = piecePageHtml(farOut, slug, "en");
  const es = piecePageHtml(farOut, slug, "es");

  it("carries its own title, description, text, author and date in the HTML a search engine reads", () => {
    assert.match(en, /<title>Book a Cruise Far Out and Keep a Spare Plan in Your Pocket \| Still Afloat<\/title>/);
    assert.match(en, /<meta name="description" content="MSC moved a ship and three thousand people found out by email\./);
    assert.match(en, /<h1 class="post-title">Book a Cruise Far Out and Keep a Spare Plan in Your Pocket<\/h1>/);
    assert.match(en, /By <a href="\/work-with-mark\.html" rel="author">Mark Millham<\/a>/);
    assert.match(en, /<time datetime="2026-10-28T23:41:05\.000Z">October 28, 2026<\/time>/);
    assert.match(en, /<article class="article-body"><p>MSC moved a ship/);
    assert.match(en, /<html lang="en">/);
  });

  it("the Spanish page is Spanish all the way down: title, byline, date, text, tags, links", () => {
    assert.match(es, /<html lang="es-419">/);
    assert.match(es, /<title>Reserva tu Crucero con Mucha Anticipación/);
    assert.match(es, /Por <a href="\/es\/work-with-mark\.html" rel="author">Mark Millham<\/a>/);
    assert.match(es, /28 de octubre de 2026/);
    assert.match(es, /<article class="article-body"><p>MSC movió un barco/);
    assert.match(es, /<span class="tag">Planificación de cruceros<\/span>/);
    assert.doesNotMatch(es, /<span class="tag">Cruise Planning<\/span>/, "no English tag on the Spanish page");
    assert.match(es, /href="\/es\/commentary\.html"/);
    assert.match(en, /<span class="tag">Cruise Planning<\/span>/);
  });

  it("each page names itself as the address and points at the same piece in the other language", () => {
    assert.match(en, new RegExp(`<link rel="canonical" href="https://stillafloatcruising.com/commentary/${slug}.html">`));
    assert.match(es, new RegExp(`<link rel="canonical" href="https://stillafloatcruising.com/es/commentary/${slug}.html">`));
    for (const page of [en, es]) {
      assert.match(page, new RegExp(`hreflang="en" href="https://stillafloatcruising.com/commentary/${slug}.html"`));
      assert.match(page, new RegExp(`hreflang="es-419" href="https://stillafloatcruising.com/es/commentary/${slug}.html"`));
      assert.match(page, new RegExp(`hreflang="x-default" href="https://stillafloatcruising.com/commentary/${slug}.html"`));
    }
    assert.match(en, new RegExp(`<a class="post-lang" href="/es/commentary/${slug}.html" hreflang="es" lang="es">Leer en español →</a>`));
    assert.match(es, new RegExp(`<a class="post-lang" href="/commentary/${slug}.html" hreflang="en" lang="en">Read in English →</a>`));
  });

  it("tells search engines who wrote it and when (Article data: Mark as author, Still Afloat as publisher)", () => {
    const data = JSON.parse(pieceJsonLd(farOut, slug, "en"));
    assert.equal(data["@type"], "Article");
    assert.equal(data.headline, farOut.title);
    assert.equal(data.author[0].name, "Mark Millham");
    assert.equal(data.publisher.name, "Still Afloat Cruising");
    assert.equal(data.datePublished, "2026-10-28T23:41:05.000Z");
    assert.equal(data.dateModified, "2026-12-26T20:41:00.000Z");
    assert.equal(data.mainEntityOfPage, `https://stillafloatcruising.com/commentary/${slug}.html`);
    assert.equal(JSON.parse(pieceJsonLd(farOut, slug, "es")).inLanguage, "es-419");
    assert.ok(en.includes(`<script type="application/ld+json">${pieceJsonLd(farOut, slug, "en")}</script>`));
  });

  it("a piece with no Spanish yet has an English page that promises no Spanish one", () => {
    const only = piecePageHtml(princess, "p", "en");
    assert.equal(hasSpanish(princess), false);
    assert.doesNotMatch(only, /hreflang=/);
    assert.doesNotMatch(only, /class="post-lang"/);
    assert.match(only, /<title>Princess Calls It &quot;Consistency\.&quot; Call It What It Is: More of Your Money, Held Longer\. \| Still Afloat<\/title>/);
  });

  it("a piece with a video embeds it and uses its picture when the page is shared", () => {
    const vlog = piecePageHtml({ ...farOut, videoUrl: "https://youtu.be/O15Xr7vI56o" }, slug, "en");
    assert.match(vlog, /<iframe src="https:\/\/www\.youtube\.com\/embed\/O15Xr7vI56o\?rel=0&amp;modestbranding=1"/);
    assert.match(vlog, /<meta property="og:image" content="https:\/\/img\.youtube\.com\/vi\/O15Xr7vI56o\/hqdefault\.jpg">/);
    assert.match(vlog, /transcript-divider">Transcript</);
    assert.doesNotMatch(en, /<iframe/);
  });

  it("a title cannot break the page", () => {
    const odd = piecePageHtml({ ...farOut, title: 'A <script>alert(1)</script> & "B"' }, "a-b", "en");
    assert.doesNotMatch(odd, /<script>alert/);
    assert.match(odd, /A &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;B&quot;/);
  });

  it("loads the same menu every other page loads", () => {
    assert.match(en, /<div id="navbar-container"><\/div>/);
    assert.match(en, /<script src="\/components\/navbar\.js\?v=[0-9a-z-]+"><\/script>/);
  });
});

describe("description, body and date", () => {
  it("the description is the opening of the piece, cut at a word", () => {
    const d = descriptionOf(farOut.body_en);
    assert.ok(d.length <= 156, `${d.length} characters`);
    assert.ok(d.startsWith("MSC moved a ship and three thousand people found out by email."));
    assert.ok(d.endsWith("…"));
    assert.equal(descriptionOf("<p>Short &amp; sweet.</p>"), "Short & sweet.");
  });
  it("a piece that opens with Mark's credentials is described by its first real sentence, not by the credentials", () => {
    const ladder = '<p style="font-weight:700">Mark Millham, Still Afloat Cruising</p><p style="text-transform:uppercase">MBA &middot; M.S. Organizational Management &middot; Royal Caribbean Platinum &middot; decades at sea</p><p><em>Carnival kills lifetime loyalty status on Monday. Everyone\'s angry. I\'m not.</em></p><p>On September 1st the program ends.</p>';
    assert.ok(descriptionOf(ladder).startsWith("Carnival kills lifetime loyalty status on Monday."), descriptionOf(ladder));
    assert.ok(descriptionOf(farOut.body_en).startsWith("MSC moved a ship"), "a piece that starts with its text is unchanged");
  });
  it("plain text becomes paragraphs; authored HTML is used as written", () => {
    assert.equal(bodyToHtml("One.\n\nTwo <3"), "<p>One.</p><p>Two &lt;3</p>");
    assert.equal(bodyToHtml("<p>As written.</p>"), "<p>As written.</p>");
  });
  it("a piece published late in the evening in the US is dated that day, not the next", () => {
    assert.equal(dateLabel("2026-10-29T02:30:00.000Z", "en"), "October 28, 2026");
    assert.equal(dateLabel("not a date", "en"), "");
  });
});

describe("the page list for search engines", () => {
  it("lists every published piece in each language it is written in, and nothing that was taken down", () => {
    const down: CommentaryPiece = { ...farOut, id: "down", title: "Taken Down", status: "unpublished" };
    const pages = expectedPages([princess, down, farOut]);
    assert.deepEqual(pages.map((p) => p.id), [farOut.id, princess.id], "newest first");
    assert.equal(pages[1]!.es, null, "no Spanish page for a piece with no Spanish text");
    const xml = commentarySitemapXml([princess, down, farOut]);
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, [
      "https://stillafloatcruising.com/commentary/book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket.html",
      "https://stillafloatcruising.com/es/commentary/book-a-cruise-far-out-and-keep-a-spare-plan-in-your-pocket.html",
      "https://stillafloatcruising.com/commentary/princess-calls-it-consistency-call-it-what-it-is-more-of-your-money-held-longer.html",
    ]);
    assert.match(xml, /<lastmod>2026-12-26<\/lastmod>/);
    assert.doesNotMatch(xml, /taken-down/);
  });
});
