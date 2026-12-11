import { describe, expect, it } from "vitest";
import { emptyProfile } from "../profile/schema";
import { transferFixture } from "../fixtures.test-util";
import { fromJsonResume, isJsonResume } from "./json-resume";

describe("JSON Resume", () => {
  const resume = JSON.parse(transferFixture("resume.json")) as unknown;

  it("is recognized by its sections, and a backup or a list is not", () => {
    expect(isJsonResume(resume)).toBe(true);
    expect(isJsonResume({ basics: {} })).toBe(true);
    expect(isJsonResume({ work: [] })).toBe(true);
    expect(isJsonResume({ format: "offline-autofill-backup", basics: {} })).toBe(false);
    expect(isJsonResume([])).toBe(false);
    expect(isJsonResume({ name: "x" })).toBe(false);
  });

  it("reads the basics into identity, contact, and one address", () => {
    const profile = fromJsonResume(resume);
    expect(profile.identity).toEqual({ firstName: "Rowan", middleName: "Ellery", lastName: "Ashby" });
    expect(profile.contact).toEqual({
      email: "rowan.ashby@example.com",
      phone: "+44 20 7946 0321",
      website: "https://rowanashby.example",
      linkedin: "https://www.linkedin.com/in/rowan-ashby",
      // By username alone.
      github: "https://github.com/rowanashby",
    });
    expect(profile.address).toEqual([
      { line1: "27 Quillon Lane", line2: "Flat 2", city: "London", region: "Greater London", postalCode: "N1 9GU", country: "United Kingdom" },
    ]);
  });

  it("reads work and education with dates as profile months, and drops a year with no month", () => {
    const profile = fromJsonResume(resume);
    expect(profile.employment).toEqual([
      {
        employer: "Halden Cartography",
        title: "Senior Data Engineer",
        location: "London",
        startDate: "2021-04",
        description: "Owns the map data pipeline.\n- Cut nightly build time from six hours to forty minutes\n- Mentors two engineers",
      },
      { employer: "Brightwater Analytics", title: "Data Engineer", startDate: "2017-09", endDate: "2021-03" },
      { employer: "Corner Bookshop", title: "Weekend assistant" },
    ]);
    expect(profile.education).toEqual([
      { institution: "Westmere College", degree: "Bachelor of Science", fieldOfStudy: "Mathematics", startDate: "2013-09", endDate: "2017-06", gpa: "3.7" },
    ]);
  });

  it("keeps only the profile's vocabulary: no saved answers, nothing from other sections", () => {
    const profile = fromJsonResume(resume);
    expect(profile.answers).toEqual([]);
    expect(JSON.stringify(profile)).not.toContain("Riverside Library");
    expect(JSON.stringify(profile)).not.toContain("Python");
    expect(JSON.stringify(profile)).not.toContain("social.example");
  });

  it("builds a profile link from a user name as a vCard's is built: an @ dropped, a name that cannot be one refused", () => {
    const link = (network: string, entry: object) => fromJsonResume({ basics: { name: "Rowan Ashby", profiles: [{ network, ...entry }] } }).contact;
    expect(link("GitHub", { username: "@rowanashby" })).toEqual({ github: "https://github.com/rowanashby" });
    expect(link("LinkedIn", { username: "  @rowan-ashby " })).toEqual({ linkedin: "https://www.linkedin.com/in/rowan-ashby" });
    expect(link("GitHub", { username: "rowan ashby/../x" })).toEqual({});
    // A url that is no web address gives way to the user name.
    expect(link("GitHub", { url: "x-apple:rowanashby", username: "rowanashby" })).toEqual({ github: "https://github.com/rowanashby" });
  });

  it("drops a country code that names no country, and an address it leaves empty", () => {
    expect(fromJsonResume({ basics: { name: "Rowan Ashby", location: { countryCode: "ZZ" } } }).address).toEqual([]);
    expect(fromJsonResume({ basics: { location: { city: "London", countryCode: "QQ" } } }).address).toEqual([{ city: "London" }]);
    // A written name stands in for a code that names nothing.
    expect(fromJsonResume({ basics: { location: { city: "London", countryCode: "ZZ", country: "United Kingdom" } } }).address).toEqual([{ city: "London", country: "United Kingdom" }]);
  });

  it("gives an empty profile for a resume with nothing the profile keeps, and survives wrong shapes", () => {
    expect(fromJsonResume({ basics: {} })).toEqual(emptyProfile());
    expect(fromJsonResume({ basics: "x", work: "y", education: [null, 3, { institution: 4 }] })).toMatchObject({ education: [{ institution: "4" }] });
    expect(fromJsonResume(null)).toEqual(emptyProfile());
  });
});
