import crypto from "node:crypto";
import { anthropicConfigured, llmJson } from "./llm";
import { KEEP_NAMES_RULE } from "./spanish-names";
import { logger } from "./logger";
import { blurbProblems, scrubBlurb } from "./affiliate-blurb-rules";
import { readJson, writeJson, PATHS } from "./persistence";

// Amazon → gear ingestion. Products come from Mark's "Still Afloat Gear" wishlist
// (read via Chrome by the skill, POSTed as raw items). Here we build the AFFILIATE
// link (his tag — required for payment), dedupe against what's already published,
// synthesize a brand-voice description, assign a category, and queue for review.
// Approval publishes to the same affiliate-items store the gear pages render.

const TAG = "stillafloatcr-20";
const PENDING_KEY = "affiliate-pending";
export const CATEGORIES = ["air-travel", "cabin-essentials", "clothing", "cruise-fun", "great-ideas"] as const;
export type Category = (typeof CATEGORIES)[number];

export function buildAffiliateLink(asin: string): string {
  return `https://www.amazon.com/dp/${encodeURIComponent(asin)}?tag=${TAG}`;
}

// Guarantee the payable tag is present (the safeguard — nothing publishes without it).
export function hasTag(url: string): boolean {
  return new RegExp(`[?&]tag=${TAG}(?:&|$)`).test(url);
}

export interface RawProduct {
  asin: string;
  title: string;
  imageUrl?: string;
}

export interface PendingItem {
  id: string;
  asin: string;
  title: string;
  description: string;
  /** Spanish blurb for the /es/ gear pages (2026-10-08; English-only blurbs were a release-gate defect). */
  descriptionEs?: string;
  category: Category;
  imageUrl: string;
  affiliateLink: string;
  status: "pending";
  createdAt: string;
}

interface PendingStore {
  items: PendingItem[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
interface AffiliateItem extends Record<string, any> {
  id: string;
  title: string;
  description: string;
  category: string;
  smartStrip: string;
  affiliateLink: string;
  imageUrl: string;
  featured: boolean;
  createdAt: string;
  sortOrder: number;
}

export async function loadPending(): Promise<PendingStore> {
  return readJson<PendingStore>(PENDING_KEY, { items: [] });
}

async function loadAffiliateStore(): Promise<{ items: AffiliateItem[] }> {
  return readJson<{ items: AffiliateItem[] }>(PATHS.affiliateItems, { items: [] });
}

function asinOf(url: string): string {
  const m = String(url || "").match(/\/dp\/([A-Z0-9]{10})/) || String(url || "").match(/[?&]asin=([A-Z0-9]{10})/i);
  return m ? m[1]! : "";
}

const SYSTEM_PROMPT = `You write the gear-page blurbs for "Still Afloat," in Mark's voice: the way he'd recommend the thing to a friend at a bar — warm, plain-spoken, specific, a little wry. Write about the product and the cruiser, NOT about Mark: no first person ("I", "my", "me") — you do not know what he packs or uses, and an invented habit in his name is a lie with his face on it. Lead with the honest, concrete reason a cruiser wants it — the real use on the ship or on a travel day — and you can land a small laugh. "Cruise smarter, laugh more."

HARD RULES — do NOT write like a product listing or an ad:
- BANNED words/phrases (and anything like them): "perfect for", "must-have", "game changer", "elevate", "effortless", "make a splash", "stay charged/fresh/protected", "for your adventures", "wherever you roam", "across the globe", "featuring", "ultimate", "amazing", "sleek", "level up", "say goodbye to", any empty superlative, and any fake urgency.
- Do NOT echo the Amazon title or spec-sheet phrasing. Rewrite it as a real human recommendation.
- No "40 years" or invented backstory. Be specific instead of salesy.
- Mark's absolute bans: never "actually" or "genuinely"; never "cheap"/"cheaper" (say "less expensive"). In the Spanish blurb never "realmente" or "barato" (say "económico"), and no first person there either.
- Honest: if it's a low-cost, simple pick, say so plainly.

For each product, return: a 1–2 sentence description (specific + useful, ~20–40 words) and a category from EXACTLY this list:
- "clothing" = anything you wear: swimwear, rash guards, cover-ups, linen shirts/pants, dresses, footwear, hats, sunglasses
- "air-travel" = flight/airport/travel-day gear (packing organizers, toiletry kits, neck pillows, adapters, comfort)
- "cabin-essentials" = stateroom comfort/organization items
- "cruise-fun" = poolside fun, games, drinkware, and excursion extras that are NOT clothing
- "great-ideas" = genuinely cool/fun things, not necessarily cruise-specific

Pick "clothing" for ANY wearable item (especially swimwear) — do not put apparel in "cruise-fun".

Respond ONLY with JSON: { "items": [ { "idx": <int>, "description": "<string>", "category": "<one of the categories above>" } ] }.`;

interface LlmItem {
  idx: number;
  description?: string;
  descriptionEs?: string;
  category?: string;
}

const ITEMS_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          idx: { type: "integer" },
          description: { type: "string" },
          descriptionEs: { type: "string", description: "the same blurb in Latin American Spanish (es-419), same facts" },
          category: { type: "string", enum: [...CATEGORIES] },
        },
        required: ["idx", "description", "descriptionEs", "category"],
      },
    },
  },
  required: ["items"],
} as const;

export async function describeAndCategorize(products: RawProduct[]): Promise<Map<number, { description: string; descriptionEs: string; category: Category }>> {
  const out = new Map<number, { description: string; descriptionEs: string; category: Category }>();
  if (!products.length || !anthropicConfigured()) return out;

  const userContent = JSON.stringify(products.map((p, idx) => ({ idx, title: p.title })), null, 2);
  // A blurb plus a bucket from a product title — high volume, thin judgement.
  const parsed = await llmJson<{ items?: LlmItem[] }>({
    job: "affiliate.describe",
    system: SYSTEM_PROMPT,
    user: `Write a blurb + category for each product, and the same blurb in Latin American Spanish (descriptionEs — the Spanish gear pages show it; English only is a bug). In the Spanish: ${KEEP_NAMES_RULE}\n\n${userContent}`,
    schema: ITEMS_SCHEMA as unknown as Record<string, unknown>,
    cheap: true,
    maxTokens: 4000,
  });
  for (const it of parsed.items ?? []) {
    if (typeof it.idx !== "number") continue;
    const category = (CATEGORIES as readonly string[]).includes(it.category ?? "")
      ? (it.category as Category)
      : "great-ideas";
    out.set(it.idx, { description: (it.description ?? "").trim(), descriptionEs: (it.descriptionEs ?? "").trim(), category });
  }

  // The prompt states the bans; this enforces them. One rewrite for any blurb that broke a
  // rule, then a deterministic scrub so nothing banned can reach Mark's review queue.
  const bad = [...out.entries()].filter(([, v]) => blurbProblems(v.description, v.descriptionEs).length > 0);
  if (bad.length > 0) {
    const redo = bad.map(([idx, v]) => ({
      idx,
      title: products[idx]?.title ?? "",
      previous: { description: v.description, descriptionEs: v.descriptionEs },
      problems: blurbProblems(v.description, v.descriptionEs),
    }));
    try {
      const again = await llmJson<{ items?: LlmItem[] }>({
        job: "affiliate.describe",
        system: SYSTEM_PROMPT,
        user: `These blurbs broke the rules listed in "problems". Rewrite each one (English + Spanish) so it breaks none of them, same facts, same category:\n\n${JSON.stringify(redo, null, 2)}`,
        schema: ITEMS_SCHEMA as unknown as Record<string, unknown>,
        cheap: true,
        maxTokens: 3000,
      });
      for (const it of again.items ?? []) {
        const prev = typeof it.idx === "number" ? out.get(it.idx) : undefined;
        if (!prev) continue;
        out.set(it.idx, { ...prev, description: (it.description ?? "").trim(), descriptionEs: (it.descriptionEs ?? "").trim() });
      }
    } catch (err) {
      logger.warn({ err }, "affiliate blurb rewrite failed — scrubbing instead");
    }
    for (const [idx, v] of out) {
      const left = blurbProblems(v.description, v.descriptionEs);
      if (left.length === 0) continue;
      logger.info({ idx, left }, "affiliate blurb still broke a rule after rewrite — scrubbed");
      out.set(idx, { ...v, description: scrubBlurb(v.description, "en"), descriptionEs: scrubBlurb(v.descriptionEs, "es") });
    }
  }
  return out;
}


// Ingest raw wishlist products → dedupe vs published + already-pending → describe →
// queue. Returns { added, skipped }.
export async function ingestProducts(
  raw: RawProduct[],
): Promise<{ added: PendingItem[]; skipped: { asin: string; reason: string }[] }> {
  const [published, pending] = await Promise.all([loadAffiliateStore(), loadPending()]);

  // Existing items may store the ASIN in either field (older items put the
  // category page in affiliateLink and the Amazon link only in smartStrip).
  const publishedAsins = new Set(
    published.items.map((i) => asinOf(i.smartStrip) || asinOf(i.affiliateLink)).filter(Boolean),
  );
  const pendingAsins = new Set(pending.items.map((i) => i.asin));

  const fresh: RawProduct[] = [];
  const skipped: { asin: string; reason: string }[] = [];
  for (const p of raw) {
    if (!p.asin || !/^[A-Z0-9]{10}$/.test(p.asin)) { skipped.push({ asin: p.asin || "?", reason: "no valid ASIN" }); continue; }
    if (publishedAsins.has(p.asin)) { skipped.push({ asin: p.asin, reason: "already on gear page" }); continue; }
    if (pendingAsins.has(p.asin)) { skipped.push({ asin: p.asin, reason: "already in review queue" }); continue; }
    fresh.push(p);
  }

  const meta = await describeAndCategorize(fresh);
  const added: PendingItem[] = fresh.map((p, idx) => {
    const m = meta.get(idx);
    return {
      id: crypto.randomUUID(),
      asin: p.asin,
      title: p.title,
      description: m?.description ?? "",
      descriptionEs: m?.descriptionEs ?? "",
      category: m?.category ?? "great-ideas",
      imageUrl: p.imageUrl ?? "",
      affiliateLink: buildAffiliateLink(p.asin),
      status: "pending" as const,
      createdAt: new Date().toISOString(),
    };
  });

  pending.items.unshift(...added);
  await writeJson(PENDING_KEY, pending);
  logger.info({ added: added.length, skipped: skipped.length }, "affiliate ingest");
  return { added, skipped };
}

// Approve a pending item → publish to the affiliate-items store the gear pages read.
// feature=true sets it as THE featured item (clears featured on all others).
export async function approvePending(id: string, feature: boolean): Promise<AffiliateItem | null> {
  const pending = await loadPending();
  const item = pending.items.find((i) => i.id === id);
  if (!item) return null;
  if (!hasTag(item.affiliateLink)) return null; // safeguard: never publish an untagged (non-earning) link

  const store = await loadAffiliateStore();
  if (feature) store.items.forEach((i) => { i.featured = false; });

  const published: AffiliateItem = {
    id: crypto.randomUUID(),
    title: item.title,
    description: item.description,
    descriptionEs: item.descriptionEs ?? "",
    category: item.category,
    smartStrip: item.affiliateLink, // plain affiliate URL → renders the "Buy on Amazon" button
    affiliateLink: item.affiliateLink,
    imageUrl: item.imageUrl,
    featured: feature,
    createdAt: new Date().toISOString(),
    sortOrder: store.items.length,
  };
  store.items.push(published);
  await writeJson(PATHS.affiliateItems, store);

  pending.items = pending.items.filter((i) => i.id !== id);
  await writeJson(PENDING_KEY, pending);
  logger.info({ id, asin: item.asin, category: item.category, feature }, "affiliate approved → published");
  return published;
}

export async function rejectPending(id: string): Promise<boolean> {
  const pending = await loadPending();
  const before = pending.items.length;
  pending.items = pending.items.filter((i) => i.id !== id);
  if (pending.items.length === before) return false;
  await writeJson(PENDING_KEY, pending);
  return true;
}

// ── Spanish blurbs for products that have none ───────────────────────────────
// Before 2026-10-08 the describe step wrote English only; 11 of 33 published products had no
// Spanish blurb, so /es/affiliate pages showed English. This fills the gap from the English
// blurb (a translation, not a rewrite) — run from POST /api/affiliate/translate-missing.
const ES_SCHEMA = {
  type: "object",
  properties: { items: { type: "array", items: { type: "object", properties: { idx: { type: "integer" }, descriptionEs: { type: "string" } }, required: ["idx", "descriptionEs"] } } },
  required: ["items"],
} as const;

export async function spanishBlurbs(items: Array<{ title: string; description: string }>): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!items.length || !anthropicConfigured()) return out;
  const parsed = await llmJson<{ items?: Array<{ idx?: number; descriptionEs?: string }> }>({
    job: "affiliate.describe",
    system: "You translate short product blurbs for a cruise-travel gear page into Latin American Spanish (es-419). Keep the facts and the friendly tone; no new claims; keep brand and product names. " + KEEP_NAMES_RULE + " Return JSON {\"items\":[{\"idx\":n,\"descriptionEs\":\"...\"}]}.",
    user: JSON.stringify(items.map((p, idx) => ({ idx, title: p.title, description: p.description })), null, 2),
    schema: ES_SCHEMA as unknown as Record<string, unknown>,
    cheap: true,
    maxTokens: 4000,
  });
  for (const it of parsed.items ?? []) {
    if (typeof it.idx !== "number") continue;
    const es = (it.descriptionEs ?? "").trim();
    if (es) out.set(it.idx, es);
  }
  return out;
}

/** Fill descriptionEs on every published product missing one. Returns how many were filled. */
export async function fillMissingSpanishBlurbs(): Promise<{ missing: number; filled: number }> {
  const store = await readJson<{ items?: Array<Record<string, unknown>> }>(PATHS.affiliateItems, { items: [] });
  const items = store.items ?? [];
  const todo = items.filter((i) => !String(i["descriptionEs"] ?? "").trim() && String(i["description"] ?? "").trim());
  if (!todo.length) return { missing: 0, filled: 0 };
  const es = await spanishBlurbs(todo.map((i) => ({ title: String(i["title"] ?? ""), description: String(i["description"] ?? "") })));
  let filled = 0;
  todo.forEach((i, idx) => { const v = es.get(idx); if (v) { i["descriptionEs"] = v; filled++; } });
  if (filled) await writeJson(PATHS.affiliateItems, store);
  logger.info({ missing: todo.length, filled }, "affiliate: Spanish blurbs filled");
  return { missing: todo.length, filled };
}
