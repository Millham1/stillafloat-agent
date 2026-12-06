import { test } from "node:test";
import assert from "node:assert/strict";
import { conciergeRef, conciergeRows, contactRows, genieStatusOf, isLeadStatus, leadAsk, leadSource, leadStatusOfGenie } from "./leads";

test("a lead's step and the Genie file's step are the same step under two names", () => {
  assert.equal(leadStatusOfGenie("finished"), "new");
  assert.equal(leadStatusOfGenie("quoted"), "quoted");
  assert.equal(leadStatusOfGenie("started"), null);          // still answering: not a lead yet
  assert.equal(genieStatusOf("new"), "finished");
  assert.equal(genieStatusOf("booked"), "booked");
  assert.ok(isLeadStatus("closed"));
  assert.ok(!isLeadStatus("finished"));
});

test("an unknown front door is read as the contact form, never dropped", () => {
  assert.equal(leadSource("genie"), "genie");
  assert.equal(leadSource(null), "contact-form");
  assert.equal(leadSource("something-new"), "contact-form");
});

test("the lead form's answers: blanks are left out", () => {
  assert.deepEqual(contactRows({ num_travelers: 2, travel_dates: "March 2027", destination: "", budget_range: null, first_time: true, preferred_lang: "es", notes: "Balcony please" }),
    [["Travelers", "2"], ["Dates", "March 2027"], ["First cruise", "Yes"], ["Language", "Spanish"], ["Their note", "Balcony please"]]);
});

test("a Room Concierge visit reads as what they said, what they were shown and what they picked", () => {
  const rows = conciergeRows({
    path: "discover", answers: { party: "couple", roomType: "balcony", motion: true, personality: { quiet: 0.8 }, traits: { x: 1 } },
    suggested_ships: ["norwegian-aqua", "celebrity-apex"], ship_slug: "norwegian-aqua",
    shown: [{ cabin: "14701", deck: 14, category: "Balcony", rank: 1 }, { cabin: "9120", deck: null, category: null, rank: 2 }],
    picked: ["14701"], more_opened: true,
  }, (s) => (s === "norwegian-aqua" ? "Norwegian Aqua" : s));
  const get = (k: string) => rows.find(([a]) => a === k)?.[1];
  assert.equal(get("How they started"), "Asked for a ship to be picked for them");
  assert.equal(get("Party"), "couple");
  assert.equal(get("Room type"), "balcony");
  assert.equal(get("Motion"), "Yes");
  assert.equal(get("How they lean"), "quiet: 0.8");
  assert.equal(get("Ships suggested"), "Norwegian Aqua, celebrity-apex");
  assert.equal(get("Ship they chose"), "Norwegian Aqua");
  assert.equal(get("Rooms shown"), "14701 Balcony deck 14; 9120");
  assert.equal(get("Rooms they picked"), "14701");
  assert.ok(!rows.some(([a]) => a === "Traits"));
});

test("only a real visit id is kept as the Room Concierge link", () => {
  assert.equal(conciergeRef("3F2504E0-4F89-41D3-9A0C-0305E82C3301"), "3f2504e0-4f89-41d3-9a0c-0305e82c3301");
  assert.equal(conciergeRef("x' or 1=1"), null);
  assert.equal(conciergeRef(""), null);
  assert.equal(conciergeRef(undefined), null);
});

test("the list line says what they are asking about", () => {
  assert.equal(leadAsk({}, { ship_name: "Norwegian Escape", sailing: { start: "2027-03-07" } }), "Norwegian Escape · sails 2027-03-07");
  assert.equal(leadAsk({ destination: "Alaska", travel_dates: "July" }, null), "Alaska · July");
  assert.equal(leadAsk({}, null), "Nothing stated");
});
