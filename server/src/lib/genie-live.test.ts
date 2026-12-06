// genie-live.test.ts — the Vacation Genie's ship search on the fare service's destination search.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { SOLO_REFUSED_LINES, shipSearchBody, shipLiveSailings, pairOfRoom, liveSearchBody, liveSailingsFromRows, indexByShip, liveSailings, liveSailingsOf, shownPrice, DESTINATION_CODES, LIVE_MAX_PAGES, ROOM_CODE_PAIRS } from "./genie-live";
import type { CruiseApiItem } from "./cruise-api-core";

const trip = { earliest: "2027-05-01", latest: "2027-05-30", nightsMin: 6, nightsMax: 8, destination: "s_caribbean" };

const item = (o: Partial<CruiseApiItem> & { ship: string }): CruiseApiItem => ({
  cruiseId: "c1", cruiseName: "7-Day Southern Caribbean", cruiseType: "OCEAN", cruiseLineCode: "CA", departureDate: "2027-05-09", duration: 7,
  itineraryPorts: ["PRSJU", "XZAS1", "AWAUA", "CWWIL", "PRSJU"],
  itineraryPortsHydrated: [{ portCode: "PRSJU", portName: "San Juan" }, { portCode: "AWAUA", portName: "Oranjestad" }, { portCode: "CWWIL", portName: "Willemstad" }],
  itineraryDestinationsHydrated: [{ code: "CS", name: "Caribbean (Southern)" }],
  shipHydrated: { fullName: o.ship, cruiseLineCode: o.cruiseLineCode ?? "CA" },
  roomTypeCategoryCode: "I", roomPriceWithTaxesFees: 798.4, availabilityStatus: "available", numberOfGuests: 2, ...o,
});

test("the search asks by destination first: the traveler's dates, length and where they want to go", () => {
  const b = liveSearchBody(trip, "2026-11-27", 1)!;
  assert.deepEqual(b.destinations, ["CS"]);
  assert.equal(b.earliestStartDate, "2027-05-01"); assert.equal(b.latestStartDate, "2027-05-30");
  assert.equal(b.durationMin, 6); assert.equal(b.durationMax, 8);
  assert.deepEqual(b.roomTypeCategoryCodes, ["I", "O"]); assert.equal(b.page, 1);
  assert.deepEqual(liveSearchBody(trip, "2026-11-27", 1, ROOM_CODE_PAIRS[1])!.roomTypeCategoryCodes, ["B", "S"]);
  assert.ok(ROOM_CODE_PAIRS.every((p) => p.length <= 2), "the service refuses more than two room types in one search");
  assert.equal(DESTINATION_CODES["alaska"], "AK"); assert.equal(DESTINATION_CODES["bahamas"], "BH");
});

test("a start date in the past is pulled up to today, and a question the service cannot be asked is null", () => {
  assert.equal(liveSearchBody({ ...trip, earliest: "2026-11-01", latest: "2026-12-20" }, "2026-11-27", 1)!.earliestStartDate, "2026-11-27");
  assert.equal(liveSearchBody({ ...trip, earliest: "2026-10-01", latest: "2026-11-20" }, "2026-11-27", 1), null, "the window is over");
  assert.equal(liveSearchBody({ ...trip, destination: "surprise" }, "2026-11-27", 1), null, "no destination named");
});

test("rows become sailings: ports in order with sea days dropped, the interior fare and what it covers", () => {
  const out = liveSailingsFromRows([
    item({ ship: "Carnival Magic" }),
    item({ ship: "Carnival Magic" }),                                                       // the same departure twice
    item({ ship: "Virgin Scarlet Lady", cruiseLineCode: "VI", departureDate: "2027-05-02", duration: 6, roomPriceWithTaxesFees: 1490 }),
    item({ ship: "MSC Opera", cruiseLineCode: "MS", departureDate: "2027-05-20", availabilityStatus: "sold_out", roomPriceWithTaxesFees: null }),
    item({ ship: "Land Tour", cruiseType: "OCEAN_TOUR" }),
  ]);
  assert.deepEqual(out.map((s) => s.ship), ["Virgin Scarlet Lady", "Carnival Magic", "MSC Opera"]);
  const magic = out[1]!;
  assert.deepEqual(magic.ports, ["San Juan", "Oranjestad", "Willemstad"]);
  assert.equal(magic.from, "San Juan"); assert.equal(magic.end, "2027-05-16"); assert.equal(magic.nights, 7);
  assert.deepEqual(magic.prices, { inside: 798 }); assert.equal(magic.basis, "per-person");
  assert.deepEqual(magic.destinations, ["Caribbean (Southern)"]);
  assert.equal(out[0]!.basis, "room", "Virgin advertises the total for two");
  assert.deepEqual(out[2]!.prices, {}, "sold out: no figure");
});

test("a ship is found under any spelling of her name", () => {
  const idx = indexByShip(liveSailingsFromRows([item({ ship: "Carnival Magic" })]));
  const answer = { complete: true, byShip: idx, sailings: 1 };
  assert.equal(liveSailingsOf(answer, "Carnival Magic")!.length, 1);
  assert.equal(liveSailingsOf(answer, "Magic")!.length, 1);
  assert.equal(liveSailingsOf(answer, "Coral Princess"), null);
});

test("pages are read until the list ends, and a list longer than the cap is not read: it is asked ship by ship", async () => {
  const pages: number[] = [];
  const two = await liveSailings({ ...trip, earliest: "2027-06-01", latest: "2027-06-30" }, async (b) => {
    pages.push(b.page!);
    return { rows: [item({ ship: `Ship ${b.page}`, cruiseId: `c${b.page}` })], totalResults: 20, totalPages: 2 };
  }, new Date("2026-11-27T12:00:00Z"));
  assert.deepEqual(pages, [1, 2, 1, 2], "two pages for each pair of room types"); assert.equal(two!.complete, true); assert.equal(two!.sailings, 2);

  let calls = 0;
  const wide = await liveSailings({ ...trip, earliest: "2027-07-01", latest: "2027-12-30" }, async (b) => {
    calls++; return { rows: [item({ ship: `Ship ${b.page}`, cruiseId: `c${b.page}` })], totalResults: 400, totalPages: 40 };
  }, new Date("2026-11-27T12:00:00Z"));
  assert.equal(calls, 1, "the first page says how long the list is"); assert.equal(wide!.complete, false); assert.equal(wide!.tooWide, true); assert.equal(wide!.sailings, 0);
  assert.ok(LIVE_MAX_PAGES < 40 && ROOM_CODE_PAIRS.length === 2);

  const again = await liveSailings({ ...trip, earliest: "2027-07-01", latest: "2027-12-30" }, async () => { calls++; return null; }, new Date("2026-11-27T13:00:00Z"));
  assert.equal(calls, 1, "the same question an hour later is answered from memory"); assert.equal(again!.tooWide, true);
  // her own sailings to that destination: the ship question carries the destination
  assert.deepEqual(shipSearchBody({ ...trip, earliest: "2027-07-01", latest: "2027-12-30" }, "2026-11-27", 1, ["B", "S"], { code: "GW", line: "NO" })?.destinations, [DESTINATION_CODES[trip.destination]]);
});

test("when the service cannot answer the first page, the caller is told to use the table", async () => {
  assert.equal(await liveSailings({ ...trip, earliest: "2027-08-01", latest: "2027-08-20" }, async () => null, new Date("2026-11-27T12:00:00Z")), null);
  assert.equal(await liveSailings({ ...trip, destination: "surprise" }, async () => { throw new Error("must not be asked"); }), null);
});

test("every room type's fare is kept on the sailing, the lower of two rows for one type", () => {
  const [s] = liveSailingsFromRows([
    item({ ship: "Carnival Magic" }),
    item({ ship: "Carnival Magic", roomTypeCategoryCode: "O", roomPriceWithTaxesFees: 928 }),
    item({ ship: "Carnival Magic", roomTypeCategoryCode: "B", roomPriceWithTaxesFees: 1153 }),
    item({ ship: "Carnival Magic", roomTypeCategoryCode: "B", roomPriceWithTaxesFees: 1100 }),
    item({ ship: "Carnival Magic", roomTypeCategoryCode: "S", availabilityStatus: "sold_out", roomPriceWithTaxesFees: null }),
  ]);
  assert.deepEqual(s!.prices, { inside: 798, oceanview: 928, balcony: 1100 });
});

test("a sailing with no interior fare is still a sailing (three of Mark's 22 had none)", () => {
  const out = liveSailingsFromRows([item({ ship: "MSC Opera", cruiseLineCode: "MS", roomTypeCategoryCode: "O", roomPriceWithTaxesFees: 1007 })]);
  assert.equal(out.length, 1); assert.deepEqual(out[0]!.prices, { oceanview: 1007 });
});

test("the price shown is the suggested room's; when the line lists none, the nearest type and it says so", () => {
  assert.deepEqual(shownPrice({ inside: 533, oceanview: 928, balcony: 1153 }, "balcony"), { fromPrice: 1153, priceType: "balcony", wantedMissing: null, wantedSaid: null });
  assert.deepEqual(shownPrice({ inside: 950, oceanview: 1180, suite: 2200 }, "balcony"), { fromPrice: 1180, priceType: "oceanview", wantedMissing: "balcony", wantedSaid: "This price is currently unavailable." });
  assert.deepEqual(shownPrice({ suite: 2200 }, "balcony"), { fromPrice: 2200, priceType: "suite", wantedMissing: "balcony", wantedSaid: "This price is currently unavailable." });
  assert.deepEqual(shownPrice({ inside: 533 }, "inside"), { fromPrice: 533, priceType: "inside", wantedMissing: null, wantedSaid: null });
  assert.deepEqual(shownPrice({}, "balcony"), { fromPrice: null, priceType: null, wantedMissing: "balcony", wantedSaid: "This price is currently unavailable." });
});

test("one fare reader for every card: the ship card, the sailing list and the price card say the same thing about a missing fare", async () => {
  const { liveSailingsFromRows, shownPrice } = await import("./genie-live");
  const { faresFromRows, fareAcross, fareSaid, fareLine } = await import("./genie-pricing");
  const row = (code: string, status: string, price: number | null, date = "2027-01-24") => ({
    shipHydrated: { fullName: "Celebrity Beyond", cruiseLineCode: "CE" }, cruiseLineCode: "CE", departureDate: date, duration: 7,
    roomTypeCategoryCode: code, availabilityStatus: status, roomPriceWithTaxesFees: price ?? undefined,
  });
  // As the fare service answered on 2026-12-03 for Celebrity Beyond, 24 Jan 2027.
  const rows = [row("B", "unavailable", null), row("I", "available", 1160.82), row("O", "unavailable", null), row("S", "available", 2499.32)] as never;
  const [live] = liveSailingsFromRows(rows);
  const card = faresFromRows(rows, { shipName: "Celebrity Beyond", lineCode: "CE", start: "2027-01-24", nights: 7, guests: 2 }, new Date("2026-12-03T00:00:00Z"));
  // The sailing the ship card reads and the price card's fares are the same fares.
  assert.deepEqual(live!.fares, card.fares);
  assert.deepEqual(live!.prices, { inside: 1161, suite: 2499 });
  const shipCard = fareAcross([live!.fares.find((f) => f.type === "balcony")], "balcony");
  const priceCard = card.fares.find((f) => f.type === "balcony")!;
  assert.equal(shipCard.said, "This price is currently unavailable.");
  assert.equal(priceCard.said, shipCard.said);
  assert.equal(shownPrice(live!.prices, "balcony", live!.fares).wantedSaid, shipCard.said);
  assert.ok(fareLine(priceCard, 2).includes("This price is currently unavailable."));
  // Sold out is said as sold out, and only when every sailing that lists the room says so.
  const so = liveSailingsFromRows([row("B", "sold_out", null), row("B", "sold_out", null, "2027-01-31")] as never);
  assert.equal(fareAcross(so.map((x) => x.fares[0]), "balcony").said, "Sold Out.");
  const mixed = liveSailingsFromRows([row("B", "sold_out", null), row("B", "unavailable", null, "2027-01-31")] as never);
  assert.equal(fareAcross(mixed.map((x) => x.fares[0]), "balcony").said, "This price is currently unavailable.");
  // A ship the service does not list at all, and a priced fare.
  assert.equal(fareAcross([], "balcony").said, "This price is currently unavailable.");
  assert.equal(fareSaid({ price: 900, status: "available" }), null);
  assert.equal(fareAcross([live!.fares.find((f) => f.type === "suite")], "suite").price, 2499);
});

test("a trip with no destination is asked ship by ship (Mark 2026-12-05: surprise me showed no prices)", async () => {
  const trip = { earliest: "2027-01-01", latest: "2027-01-31", nightsMin: 3, nightsMax: 5, destination: "surprise" };
  assert.equal(liveSearchBody(trip, "2026-12-05", 1), null);
  assert.deepEqual(pairOfRoom("balcony"), ["B", "S"]);
  assert.deepEqual(pairOfRoom("inside"), ["I", "O"]);
  assert.deepEqual(shipSearchBody(trip, "2026-12-05", 1, ["B", "S"], { code: "RE", line: "CE" }), {
    cruiseLineCodes: ["CE"], shipCodes: ["RE"], earliestStartDate: "2027-01-01", latestStartDate: "2027-01-31", durationMin: 3, durationMax: 5,
    roomTypeCategoryCodes: ["B", "S"], numberOfGuests: [2], cruiseTypes: ["OCEAN"], page: 1, pageSize: 10,
  });
  const row = (date: string, code: string, price: number | null) => ({
    shipHydrated: { fullName: "Celebrity Reflection", cruiseLineCode: "CE" }, cruiseLineCode: "CE", departureDate: date, duration: 4, cruiseType: "OCEAN",
    roomTypeCategoryCode: code, availabilityStatus: price === null ? "sold_out" : "available", roomPriceWithTaxesFees: price,
  });
  let calls = 0;
  const search = async (b: { roomTypeCategoryCodes?: string[] }) => {
    calls++;
    return { rows: (b.roomTypeCategoryCodes ?? []).map((c) => row("2027-01-04", c, c === "O" ? null : 300 + calls)), totalResults: 2, totalPages: 1 } as never;
  };
  const now = new Date("2026-12-05T12:00:00Z");
  const card = await shipLiveSailings(trip, { code: "RE", line: "CE" }, [pairOfRoom("balcony")], search, now);
  assert.equal(calls, 1);
  assert.equal(card?.length, 1);
  assert.equal(card?.[0]?.prices.balcony, 301);
  // her sailing list asks the other pair only: the balcony pair is remembered
  const list = await shipLiveSailings(trip, { code: "RE", line: "CE" }, undefined, search, now);
  assert.equal(calls, 2);
  assert.deepEqual(Object.keys(list?.[0]?.prices ?? {}).sort(), ["balcony", "inside", "suite"]);
  // the service gives no answer: null, and the table decides
  assert.equal(await shipLiveSailings({ ...trip, latest: "2027-01-30" }, { code: "RE", line: "CE" }, undefined, async () => null, now), null);
});

test("one guest alone: ship cards and sailing list carry the one-guest fare (Mark 2026-12-05: the cards showed the per-person fare)", async () => {
  const trip = { earliest: "2027-01-07", latest: "2027-01-31", nightsMin: 3, nightsMax: 5, destination: "bahamas", solo: true };
  assert.deepEqual(liveSearchBody(trip, "2026-12-05", 1, ["B", "S"])?.numberOfGuests, [1]);
  const extra = liveSearchBody(trip, "2026-12-05", 1, ["B", "S"], SOLO_REFUSED_LINES);
  assert.deepEqual([extra?.numberOfGuests, extra?.cruiseLineCodes], [[2], ["CO", "HA"]]);
  assert.deepEqual(shipSearchBody(trip, "2026-12-05", 1, ["B", "S"], { code: "GW", line: "NO" })?.numberOfGuests, [1]);
  assert.deepEqual(shipSearchBody(trip, "2026-12-05", 1, ["B", "S"], { code: "SE", line: "MS" })?.numberOfGuests, [2]);
  const row = (ship: string, line: string, price: number) => ({
    shipHydrated: { fullName: ship, cruiseLineCode: line }, cruiseLineCode: line, departureDate: "2027-01-25", duration: 4, cruiseType: "OCEAN",
    roomTypeCategoryCode: "B", availabilityStatus: "available", roomPriceWithTaxesFees: price,
  });
  // Norwegian's one-guest fare stands; MSC's fare for two is doubled; Holland America comes from the separate question
  const asks: unknown[] = [];
  const live = await liveSailings(trip, async (b) => {
    asks.push([b.numberOfGuests, b.cruiseLineCodes ?? null]);
    const rows = b.cruiseLineCodes ? [row("Rotterdam", "HA", 500)] : [row("Norwegian Getaway", "NO", 468), row("MSC Seaside", "MS", 300)];
    return { rows: (b.roomTypeCategoryCodes ?? []).includes("B") ? rows : [], totalResults: 2, totalPages: 1 } as never;
  }, new Date("2026-12-05T12:00:00Z"));
  assert.deepEqual(asks, [[[1], null], [[1], null], [[2], ["CO", "HA"]], [[2], ["CO", "HA"]]]);
  const fare = (ship: string) => liveSailingsOf(live!, ship)?.[0]?.fares[0];
  assert.deepEqual([fare("Norwegian Getaway")?.price, fare("Norwegian Getaway")?.forOne, fare("Norwegian Getaway")?.calculated], [468, true, undefined]);
  assert.deepEqual([fare("MSC Seaside")?.price, fare("MSC Seaside")?.calculated], [600, true]);
  assert.deepEqual([fare("Rotterdam")?.price, fare("Rotterdam")?.calculated], [1000, true]);
  assert.equal(liveSailingsOf(live!, "MSC Seaside")?.[0]?.forOne, true);
  // two guests: nothing changes
  assert.deepEqual(liveSearchBody({ ...trip, solo: false }, "2026-12-05", 1)?.numberOfGuests, [2]);
  assert.equal(liveSailingsFromRows([row("MSC Seaside", "MS", 300)] as never)[0]?.fares[0]?.forOne, undefined);
});
