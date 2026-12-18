// wms-display.test.ts — what the public tracker page may say. Every fixture is the
// Star of the Seas as prod reported her on 2026-12-18 (see wms-display.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { destinationOnPlan, shownDestination } from "./wms-display";

// Her planned sailing, 2026-12-13 → 2026-12-20: out of Port Canaveral, round the Eastern Caribbean, home again.
const PLAN = { ports: [{ slug: "port-canaveral" }, { slug: "cococay" }, { slug: "st-thomas" }, { slug: "st-maarten" }, { slug: "port-canaveral" }] };

describe("destinationOnPlan: the declared port against the planned itinerary", () => {
  it("a port on the plan is trusted", () => {
    assert.equal(destinationOnPlan("port-canaveral", PLAN), true);
    assert.equal(destinationOnPlan("st-maarten", PLAN), true);
  });
  it("a port that is not on a fully readable plan is not", () => {
    assert.equal(destinationOnPlan("nassau", PLAN), false);
  });
  it("nothing to contradict it: no destination, no plan, an empty plan", () => {
    assert.equal(destinationOnPlan(null, PLAN), true);
    assert.equal(destinationOnPlan("nassau", null), true);
    assert.equal(destinationOnPlan("nassau", undefined), true);
    assert.equal(destinationOnPlan("nassau", { ports: [] }), true);
  });
  it("a plan with a port we could not resolve rules nothing out (it might be the one she typed)", () => {
    assert.equal(destinationOnPlan("nassau", { ports: [{ slug: "port-canaveral" }, { slug: null }, { slug: "" }] }), true);
    assert.equal(destinationOnPlan("nassau", { ports: [{ slug: "port-canaveral" }, {}] }), true);
  });
});

describe("shownDestination", () => {
  it("the Star of the Seas string: Port Canaveral, the port she is headed for", () => {
    const d = shownDestination("SX PHI >>>US PCN", "port-canaveral", PLAN);
    assert.deepEqual(d, { slug: "port-canaveral", raw: "US PCN", contradicted: false });
  });
  it("a declared port the plan does not contain shows nothing — no port, no text", () => {
    const d = shownDestination("US MIA > BS NAS", "nassau", PLAN);
    assert.deepEqual(d, { slug: null, raw: null, contradicted: true });
  });
  it("no plan on file: the declared port is shown", () => {
    assert.equal(shownDestination("US MIA > BS NAS", "nassau", null).slug, "nassau");
  });
  it("text we cannot read is shown as the crew typed it — the leg she is headed on, not the chain", () => {
    assert.deepEqual(shownDestination("SX PHI >>>XYZ", null, PLAN), { slug: null, raw: "XYZ", contradicted: false });
    assert.deepEqual(shownDestination("US ENC", null, null), { slug: null, raw: "US ENC", contradicted: false });
  });
  it("no destination at all", () => {
    assert.deepEqual(shownDestination(null, null, PLAN), { slug: null, raw: null, contradicted: false });
  });
});
