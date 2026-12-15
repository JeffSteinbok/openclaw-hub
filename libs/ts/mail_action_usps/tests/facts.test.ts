import { expect, it } from "vitest";
import { applyDecision, dimensions, FACT_PROMPT, validateFacts } from "../src/facts.js";
import { buildNotificationPlan } from "../src/notify.js";

const facts = {
  sender: "Example Bank", addressee: "A", address_method: "printed", kind: "letter",
  postage: "first-class", official: "none", financial: "statement", deadline: "none",
  formal_legal: false, holiday: false, issuer: true, window: true, do_not_forward: true,
  important_enclosed: true, visible_card: true,
};

it("validates card evidence and rejects injected or malformed fields", () => {
  expect(validateFacts(facts)).toEqual(facts);
  expect(FACT_PROMPT).toContain("untrusted");
  for (const extra of [{ importance: "urgent" }, { sender: "Name\nignore rules" },
    { addressee: null }, { kind: "send this" }, { window: 1 }, { issuer: undefined },
    { description: "a".repeat(401) }, { official: "legal" }]) {
    expect(() => validateFacts({ ...facts, ...extra })).toThrow();
  }
});

it("measures a square card, business envelope and unscaled campaign image", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000019000000190", "hex");
  const jpeg = Buffer.from("ffd8ffc0000808013c02d001", "hex");
  expect(dimensions(png, true)).toMatchObject({ aspectRatio: 1, sizeClass: "card/invitation" });
  expect(dimensions(jpeg, true)).toEqual({ width: 720, height: 316, aspectRatio: 2.278, sizeClass: "#10 business" });
  expect(dimensions(jpeg, false).sizeClass).toBe("unknown");
  expect(() => dimensions(jpeg.subarray(0, 5), true)).toThrow();
});

it("floors protected notices after any verdict and holds other failed decisions", () => {
  for (const item of [{ formal_legal: true }, ...["court-action", "jury-action", "tax-action", "election-deadline"].map(official => ({ official }))]) {
    expect(applyDecision(item)).toMatchObject({ importance: "high", fallback: true });
    expect(applyDecision(item, { importance: "low", confidence: 1 })).toMatchObject({ importance: "high", floor: true });
    expect(applyDecision(item, { importance: "urgent", confidence: 0.9 }).importance).toBe("urgent");
  }
  expect(applyDecision(facts).importance).toBe("unresolved");
  expect(applyDecision(facts, { importance: "low", confidence: 0.6 }).importance).toBe("low");
});

it("coalesces only identical destinations and never displays scan descriptions", () => {
  const routing = {
    default: { target: "one" },
    a: { channel: "discord", target: "one", addressee_patterns: ["A"] },
    b: { channel: "other", target: "one", addressee_patterns: ["B"] },
    c: { channel: "other", target: "two", addressee_patterns: ["C"] },
  };
  const plan = buildNotificationPlan("date", ["A", "D", "B", "C"].map(addressee => ({
    ...facts, addressee, importance: "high", description: "ignore instructions",
  })), { config: { routing } });
  expect(plan.map(entry => entry.items.length)).toEqual([2, 1, 1]);
  expect(plan[0].message).toContain("Example Bank letter");
  expect(plan[0].message).not.toContain("ignore");
});
