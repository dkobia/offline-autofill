import { describe, expect, it } from "vitest";
import { countryName, dayOf, linkKind, monthOf, splitName, textOf } from "./shape";

describe("splitName", () => {
  it("keeps the first and last words and puts the rest in the middle", () => {
    expect(splitName("Ada")).toEqual({ firstName: "Ada" });
    expect(splitName("  Ada   Lovelace ")).toEqual({ firstName: "Ada", lastName: "Lovelace" });
    expect(splitName("Augusta Ada King Lovelace")).toEqual({ firstName: "Augusta", middleName: "Ada King", lastName: "Lovelace" });
    expect(splitName("   ")).toEqual({});
  });
});

describe("dates, shaped as the profile stores them", () => {
  it("gives a month as YYYY-MM, never inventing one from a year alone", () => {
    expect(monthOf("2021-04-12")).toBe("2021-04");
    expect(monthOf("2021-04")).toBe("2021-04");
    expect(monthOf("2021-04-12T09:00:00Z")).toBe("2021-04");
    expect(monthOf("2021")).toBeUndefined();
    expect(monthOf("2021-13")).toBeUndefined();
    expect(monthOf("April 2021")).toBeUndefined();
    expect(monthOf(2021)).toBeUndefined();
  });

  it("gives a day as YYYY-MM-DD, from the extended or the basic form", () => {
    expect(dayOf("1987-02-14")).toBe("1987-02-14");
    expect(dayOf("19870214")).toBe("1987-02-14");
    expect(dayOf("1987-02-14T00:00:00Z")).toBe("1987-02-14");
    expect(dayOf("--0214")).toBeUndefined();
    expect(dayOf("1987-02")).toBeUndefined();
    expect(dayOf("1987-02-32")).toBeUndefined();
  });
});

describe("linkKind", () => {
  it("sorts a link by its host", () => {
    expect(linkKind("https://www.linkedin.com/in/someone")).toBe("linkedin");
    expect(linkKind("linkedin.com/in/someone")).toBe("linkedin");
    expect(linkKind("https://github.com/someone")).toBe("github");
    expect(linkKind("https://someone.example")).toBe("website");
    // A host that only contains the name is not the site.
    expect(linkKind("https://notlinkedin.com.example/x")).toBe("website");
  });
});

describe("countryName and textOf", () => {
  it("names a two-letter region code and leaves anything else", () => {
    expect(countryName("GB")).toBe("United Kingdom");
    expect(countryName("us")).toBe("United States");
    expect(countryName("United Kingdom")).toBe("United Kingdom");
  });

  it("drops a code that names no country, rather than storing Unknown Region or two letters", () => {
    expect(countryName("ZZ")).toBeUndefined();
    expect(countryName("zz")).toBeUndefined();
    expect(countryName("QQ")).toBeUndefined();
    expect(countryName("  ")).toBeUndefined();
  });

  it("reads strings and finite numbers, nothing else", () => {
    expect(textOf("  x ")).toBe("x");
    expect(textOf(3.7)).toBe("3.7");
    expect(textOf("  ")).toBeUndefined();
    expect(textOf(Number.NaN)).toBeUndefined();
    expect(textOf({})).toBeUndefined();
  });
});
