import { describe, expect, it } from "vitest";
import { emptyProfile } from "../profile/schema";
import { transferFixture } from "../fixtures.test-util";
import { fromVCard, isVCard } from "./vcard";

describe("vCard", () => {
  it("is recognized by its first line", () => {
    expect(isVCard(transferFixture("card-3.vcf"))).toBe(true);
    expect(isVCard("﻿\n  begin:vcard\nEND:VCARD")).toBe(true);
    expect(isVCard('{"basics":{}}')).toBe(false);
    expect(isVCard("NOTE:x\nBEGIN:VCARD")).toBe(false);
  });

  it("reads a 3.0 card: unfolded, unescaped, the preferred email first", () => {
    const profile = fromVCard(transferFixture("card-3.vcf"));
    expect(profile.identity).toEqual({ firstName: "Rowan", middleName: "Ellery", lastName: "Ashby", dateOfBirth: "1987-02-14" });
    expect(profile.contact).toEqual({
      email: "rowan.ashby@example.com",
      phone: "+44 20 7946 0321",
      linkedin: "https://www.linkedin.com/in/rowan-ashby",
      website: "https://rowanashby.example",
    });
    expect(profile.address).toEqual([{ line1: "27 Quillon Lane", line2: "Flat 2", city: "London", region: "Greater London", postalCode: "N1 9GU", country: "United Kingdom" }]);
    expect(profile.employment).toEqual([{ employer: "Halden Cartography", title: "Senior Data Engineer, Maps" }]);
    expect(JSON.stringify(profile)).not.toContain("meetup");
  });

  it("reads a 4.0 card: PREF, tel: URIs, quoted parameters, groups, social profiles; the first card only", () => {
    const profile = fromVCard(transferFixture("card-4.vcf"));
    // A birthday without a year is no date of birth.
    expect(profile.identity).toEqual({ firstName: "Rowan", lastName: "Ashby" });
    expect(profile.contact).toEqual({
      email: "rowan.ashby@example.com",
      phone: "+44-20-7946-0321",
      website: "https://rowanashby.example",
      github: "https://github.com/rowanashby",
    });
    expect(profile.address).toEqual([{ line1: "27 Quillon Lane", line2: "Flat 2", city: "London", postalCode: "N1 9GU", country: "United Kingdom" }]);
    expect(profile.employment).toEqual([]);
    expect(JSON.stringify(profile)).not.toContain("second@example.com");
  });

  it("splits FN when there is no N, keeps every address, and ignores lines outside the card", () => {
    const text = [
      "NOTE:before",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Ada King Lovelace",
      "ADR;TYPE=work:;;1 Work Way;Leeds;;LS1 1AA;UK",
      "ADR;TYPE=home,pref:;;2 Home Road\\nRear door;York;;YO1 1AA;UK",
      "ORG:Analytical Engines",
      "END:VCARD",
    ].join("\n");
    const profile = fromVCard(text);
    expect(profile.identity).toEqual({ firstName: "Ada", middleName: "King", lastName: "Lovelace" });
    expect(profile.address).toEqual([
      { line1: "2 Home Road", line2: "Rear door", city: "York", postalCode: "YO1 1AA", country: "UK" },
      { line1: "1 Work Way", city: "Leeds", postalCode: "LS1 1AA", country: "UK" },
    ]);
    expect(profile.employment).toEqual([{ employer: "Analytical Engines" }]);
  });

  it("takes only web addresses as links, and from X-SOCIALPROFILE only LinkedIn and GitHub", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:Ashby;Rowan;;;",
      "X-SOCIALPROFILE;type=twitter:https://twitter.com/rowanashby",
      "X-SOCIALPROFILE;type=facebook:https://facebook.com/rowan.ashby",
      "X-SOCIALPROFILE;type=twitter:x-apple:rowanashby",
      "X-SOCIALPROFILE;type=github;x-user=rowanashby:x-apple:rowanashby",
      "X-SOCIALPROFILE;type=linkedin:https://www.linkedin.com/in/rowan-ashby",
      "URL:x-apple:rowanashby",
      "URL:tel:+442079460321",
      "URL:rowanashby.example",
      "END:VCARD",
    ].join("\n");
    expect(fromVCard(text).contact).toEqual({
      github: "https://github.com/rowanashby",
      linkedin: "https://www.linkedin.com/in/rowan-ashby",
    });
    // A Twitter or Facebook page is not the person's website either.
    const social = fromVCard("BEGIN:VCARD\nVERSION:3.0\nX-SOCIALPROFILE:https://twitter.com/rowanashby\nURL:https://rowanashby.example\nEND:VCARD");
    expect(social.contact).toEqual({ website: "https://rowanashby.example" });
  });

  it("keeps an escaped comma inside a name, a street line, or an employer", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:Ashby\\, Jr.;Rowan;Ellery,Jane;;",
      "ADR:;;27 Quillon Lane\\, Unit 4,Rear entrance;London;;N1 9GU;UK",
      "ORG:Halden\\, Brook & Co;Maps",
      "END:VCARD",
    ].join("\n");
    const profile = fromVCard(text);
    expect(profile.identity).toEqual({ firstName: "Rowan", middleName: "Ellery Jane", lastName: "Ashby, Jr." });
    expect(profile.address).toEqual([{ line1: "27 Quillon Lane, Unit 4", line2: "Rear entrance", city: "London", postalCode: "N1 9GU", country: "UK" }]);
    expect(profile.employment).toEqual([{ employer: "Halden, Brook & Co" }]);
  });

  it("gives an empty profile for a card with nothing the profile keeps, or no card at all", () => {
    expect(fromVCard("BEGIN:VCARD\nVERSION:4.0\nNOTE:hello\nEND:VCARD")).toEqual(emptyProfile());
    expect(fromVCard("not a card")).toEqual(emptyProfile());
  });
});
