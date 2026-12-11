import { describe, expect, it } from "vitest";
import { forgottenText, shortHost, siteRows } from "./sites-view";

describe("sites view", () => {
  it("lists each site with its field count and a named forget action", () => {
    expect(
      siteRows([
        { host: "jobs.example.com", fields: 3, updated: 2 },
        { host: "ats.example", fields: 1, updated: 1 },
      ]),
    ).toEqual([
      { host: "jobs.example.com", display: "jobs.example.com", detail: "3 fields", forgetLabel: "Forget jobs.example.com" },
      { host: "ats.example", display: "ats.example", detail: "1 field", forgetLabel: "Forget ats.example" },
    ]);
  });

  it("shortens a long host in the middle, keeping its domain", () => {
    expect(shortHost("careers-portal-with-a-long-name.example.com")).toBe("careers-portal-wit…example.com");
    expect(shortHost("a.b")).toBe("a.b");
    const long = `${"a".repeat(20)}-${"b".repeat(20)}`;
    expect(shortHost(long)).toBe(`${"a".repeat(15)}…${"b".repeat(14)}`);
    expect(shortHost(long)).toHaveLength(30);
  });

  it("says what was forgotten", () => {
    expect(forgottenText("ats.example")).toBe("Forgot ats.example.");
    expect(forgottenText(undefined)).toBe("Forgot every site.");
  });
});
