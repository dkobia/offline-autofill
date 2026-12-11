import { describe, expect, it } from "vitest";
import { normalizeProfile } from "../profile/schema";
import { MAX_IMPORTED_PROSE, MAX_IMPORTED_TEXT, capImported } from "./limits";

describe("capImported", () => {
  it("keeps values up to their cap: 1,000 characters on one line, 10,000 for prose and answers", () => {
    const profile = normalizeProfile({
      identity: { firstName: "a".repeat(MAX_IMPORTED_TEXT) },
      employment: [{ employer: "Halden", description: "d".repeat(MAX_IMPORTED_PROSE) }],
      answers: [{ id: "q1", question: "Why?", answer: "w".repeat(MAX_IMPORTED_PROSE) }],
    });
    expect(capImported(profile)).toEqual({ profile, tooLong: [] });
  });

  it("leaves out a value over its cap whole, never cut short, and names it", () => {
    const { profile, tooLong } = capImported(
      normalizeProfile({
        identity: { firstName: "Rowan", lastName: "a".repeat(MAX_IMPORTED_TEXT + 1) },
        address: [{ line1: "l".repeat(MAX_IMPORTED_TEXT + 1) }, { line1: "27 Quillon Lane", city: "London" }],
        employment: [{ employer: "Halden", description: "d".repeat(MAX_IMPORTED_PROSE + 1) }],
        answers: [
          { id: "q1", question: "Why do you want to work here, in a few words?", answer: "w".repeat(MAX_IMPORTED_PROSE + 1) },
          { id: "q2", question: "Notice period", answer: "One month" },
        ],
      }),
    );
    expect(profile.identity).toEqual({ firstName: "Rowan" });
    // An entry left with nothing goes.
    expect(profile.address).toEqual([{ line1: "27 Quillon Lane", city: "London" }]);
    expect(profile.employment).toEqual([{ employer: "Halden" }]);
    expect(profile.answers.map((saved) => saved.id)).toEqual(["q2"]);
    expect(tooLong).toEqual(["Last name", "Address: Street address", "Employment: Description", "Saved answer “Why do you want to work here, in a few words?”"]);
  });

  it("does not change the profile it is given", () => {
    const given = normalizeProfile({ identity: { firstName: "a".repeat(MAX_IMPORTED_TEXT + 1) } });
    capImported(given);
    expect(given.identity.firstName).toHaveLength(MAX_IMPORTED_TEXT + 1);
  });
});
