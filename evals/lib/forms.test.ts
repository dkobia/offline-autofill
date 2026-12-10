import { describe, expect, it } from "vitest";
import { acceptable, expectsNothing, fieldName, misses, observe, outcomes } from "./forms";
import type { CollectedField, FieldMapping } from "../../packages/core/src/index";

function field(ref: string, name?: string, id?: string): CollectedField {
  return { ref, tag: "input", type: "text", visible: true, editable: true, hasValue: false, ...(name ? { name } : {}), ...(id ? { id } : {}) };
}

function mapping(ref: string, key: string, entry = 0, source: FieldMapping["source"] = "heuristic"): FieldMapping {
  return { ref, key: key as FieldMapping["key"], entry, source, confidence: 1 };
}

describe("expectations", () => {
  it("reads a key as entry 0, keeps explicit entries, and accepts lists", () => {
    expect(acceptable("contact.email")).toEqual(new Set(["contact.email@0"]));
    expect(acceptable("employment.title@1")).toEqual(new Set(["employment.title@1"]));
    expect(acceptable(["identity.firstName", null])).toEqual(new Set(["identity.firstName@0", null]));
    expect(expectsNothing(null)).toBe(true);
    expect(expectsNothing(["identity.firstName", null])).toBe(false);
  });

  it("names a field by name, then #id", () => {
    expect(fieldName(field("r1", "email"))).toBe("email");
    expect(fieldName(field("r2", undefined, "email"))).toBe("#email");
    expect(fieldName(field("r3"))).toBe("r3");
  });
});

describe("observe and outcomes", () => {
  const eligible = [field("r1", "email"), field("r2", "city"), field("r3", "promo")];
  const observed = observe(eligible, [mapping("r1", "contact.email"), mapping("r2", "address.city", 1, "model")], new Set(["r2", "r3"]));

  it("records each field's final mapping, its source, and whether the rules left it", () => {
    expect(observed).toEqual([
      { name: "email", actual: "contact.email@0", source: "heuristic", leftByRules: false },
      { name: "city", actual: "address.city@1", source: "model", leftByRules: true },
      { name: "promo", actual: null, source: "none", leftByRules: true },
    ]);
  });

  it("grades key and entry together", () => {
    const graded = outcomes(observed, { email: "contact.email", city: "address.city", promo: null });
    expect(graded.map((outcome) => outcome.correct)).toEqual([true, false, true]);
    expect(misses(graded)).toBe("city: got address.city@1, wanted address.city@0");
  });

  it("fails loudly when labels and fields drift apart", () => {
    expect(() => outcomes(observed, { email: "contact.email", city: "address.city" })).toThrow(/no expectation: promo/);
    expect(() => outcomes(observed, { email: null, city: null, promo: null, gone: null })).toThrow(/name no eligible field: gone/);
    expect(() => observe([field("a", "x"), field("b", "x")], [], new Set())).toThrow(/two eligible fields are named "x"/);
  });
});
