// prerender-guides.test.ts — the links a guide page carries beyond its own body
// (approved search batches 2026-12-01 and 2026-12-04, built 2026-12-14).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { guidePageHtml, sitemapXml, type Guide } from "./prerender-guides";

const both: Guide = {
  slug: "do-i-need-a-travel-agent-to-book-a-cruise",
  title: "Do I Need a Travel Agent to Book a Cruise?",
  title_es: "¿Necesito un agente de viajes para reservar un crucero?",
  bodyHtml: "<p>No.</p>",
  bodyHtml_es: "<p>No.</p>",
  updatedAt: "2026-09-30T01:49:14Z",
};
const enOnly: Guide = { slug: "vancouver-cruise-embarkation-2026", title: "Vancouver", bodyHtml: "<p>x</p>", updatedAt: "2026-07-26" };

describe("a guide links to itself in the other language", () => {
  it("English to Spanish and back, as a link a reader can see", () => {
    assert.match(guidePageHtml(both, both.slug!, "en"), /<a class="g-lang" href="\/es\/guides\/do-i-need-a-travel-agent-to-book-a-cruise.html" hreflang="es" lang="es">Leer en español →<\/a>/);
    assert.match(guidePageHtml(both, both.slug!, "es"), /<a class="g-lang" href="\/guides\/do-i-need-a-travel-agent-to-book-a-cruise.html" hreflang="en" lang="en">Read in English →<\/a>/);
  });
  it("a guide written in one language links to no twin", () => {
    assert.doesNotMatch(guidePageHtml(enOnly, enOnly.slug!, "en"), /class="g-lang"/);
  });
  it("announces the news-and-guides feed in its own language", () => {
    assert.match(guidePageHtml(both, both.slug!, "en"), /type="application\/rss\+xml"[^>]*href="https:\/\/stillafloatcruising.com\/feed.xml"/);
    assert.match(guidePageHtml(both, both.slug!, "es"), /href="https:\/\/stillafloatcruising.com\/es\/feed.xml"/);
  });
});

describe("guides sitemap", () => {
  it("dates each index page from the newest guide in that language", () => {
    const xml = sitemapXml([both, enOnly]);
    assert.match(xml, /<loc>https:\/\/stillafloatcruising.com\/guides.html<\/loc><lastmod>2026-09-30<\/lastmod>/);
    assert.match(xml, /<loc>https:\/\/stillafloatcruising.com\/es\/guides.html<\/loc><lastmod>2026-09-30<\/lastmod>/);
    assert.match(sitemapXml([enOnly]), /<loc>https:\/\/stillafloatcruising.com\/guides.html<\/loc><lastmod>2026-07-26<\/lastmod>/);
  });
  it("leaves an index undated when no guide has a date, never dated today", () => {
    const xml = sitemapXml([{ ...enOnly, updatedAt: undefined }]);
    assert.match(xml, /<loc>https:\/\/stillafloatcruising.com\/guides.html<\/loc><changefreq>/);
  });
});
