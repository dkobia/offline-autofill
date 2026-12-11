import { describe, expect, it } from "vitest";
import { transferFixture } from "../fixtures.test-util";
import { normalizeProfile, type Profile } from "../profile/schema";
import type { BackupDocument } from "./backup";
import { fromJsonResume } from "./json-resume";
import { applyImport, importItemSection, matchStored, proposeImport, sameDocument, sharedIdentity, type ImportItem } from "./merge";

const current: Profile = normalizeProfile({
  identity: { firstName: "Ada", lastName: "Lovelace" },
  contact: { email: "ada@example.com", phone: "+44 20 7946 0000" },
  employment: [{ employer: "Analytical Engines", title: "Analyst", startDate: "2019-01", description: "Notes." }],
  answers: [
    { id: "q1", question: "Desired salary", answer: "£80,000" },
    { id: "q2", question: "Notice period", answer: "One month" },
  ],
});

const incoming: Profile = normalizeProfile({
  // firstName equal, lastName different, middleName new.
  identity: { firstName: "ADA", middleName: "King", lastName: "King" },
  // email equal once folded, phone the same digits punctuated otherwise, website new.
  contact: { email: "Ada@Example.com", phone: "+44 (20) 7946-0000", website: "https://ada.example" },
  address: [{ line1: "12 St James's Square", city: "London" }],
  employment: [
    // Already held, in fewer words: nothing new.
    { employer: "analytical engines", title: "Analyst" },
    // Says more than the stored one: a new entry, never an overwrite.
    { employer: "Analytical Engines", title: "Analyst", location: "London" },
    { employer: "Difference Works", title: "Engineer" },
    // The same as the one before it in the file.
    { employer: "Difference Works", title: "engineer" },
  ],
  answers: [
    { id: "x1", question: "Desired salary:", answer: "£90,000" },
    { id: "x2", question: "Notice period", answer: "one month" },
    { id: "x3", question: "Why do you want this job?", answer: "Engines.\nAnd poetry.", multiline: true },
  ],
});

const doc = (id: string, fileName: string, text: string): BackupDocument => ({
  id,
  kind: "resume",
  description: "",
  fileName,
  mimeType: "application/pdf",
  size: text.length,
  addedAt: "2026-01-01T00:00:00.000Z",
  data: btoa(text),
});

describe("proposeImport", () => {
  it("proposes additions and changes only, in the editor's order, never what is already equal", () => {
    const items = proposeImport(current, { profile: incoming, documents: [] });
    expect(items).toEqual([
      { id: "field:identity.middleName", kind: "field", key: "identity.middleName", value: "King" },
      { id: "field:identity.lastName", kind: "field", key: "identity.lastName", value: "King", current: "Lovelace" },
      { id: "field:contact.website", kind: "field", key: "contact.website", value: "https://ada.example" },
      { id: "entry:address:0", kind: "entry", section: "address", values: { line1: "12 St James's Square", city: "London" } },
      { id: "entry:employment:1", kind: "entry", section: "employment", values: { employer: "Analytical Engines", title: "Analyst", location: "London" } },
      { id: "entry:employment:2", kind: "entry", section: "employment", values: { employer: "Difference Works", title: "Engineer" } },
      { id: "answer:0", kind: "answer", question: "Desired salary", answer: "£90,000", current: "£80,000" },
      { id: "answer:2", kind: "answer", question: "Why do you want this job?", answer: "Engines.\nAnd poetry.", multiline: true },
    ]);
    expect(items.map(importItemSection)).toEqual(["identity", "identity", "contact", "address", "employment", "employment", "answers", "answers"]);
  });

  it("proposes everything into an empty profile as additions", () => {
    const items = proposeImport(normalizeProfile(undefined), { profile: incoming, documents: [] });
    expect(items.every((item) => !("current" in item))).toBe(true);
    // The same job twice in the file (employer and title, neither with a start) is one entry, with what each says.
    expect(items.filter((item) => item.kind === "entry").map((item) => item.kind === "entry" && item.values)).toEqual([
      { line1: "12 St James's Square", city: "London" },
      { employer: "analytical engines", title: "Analyst", location: "London" },
      { employer: "Difference Works", title: "Engineer" },
    ]);
  });

  it("adds a document unless the same file, by name, size, and bytes, is stored or came earlier in the file", () => {
    const stored = doc("s1", "cv.pdf", "%PDF same");
    const items = proposeImport(current, {
      profile: current,
      documents: [doc("d1", "cv.pdf", "%PDF same"), doc("d2", "cv.pdf", "%PDF diff"), doc("d3", "letter.pdf", "%PDF same"), doc("d4", "letter.pdf", "%PDF same")],
    }, [stored]);
    expect(items.map((item) => item.id)).toEqual(["document:1", "document:2"]);
    expect(sameDocument(stored, doc("other", "cv.pdf", "%PDF same"))).toBe(true);
    expect(sameDocument(stored, doc("other", "cv.pdf", "%PDF sane"))).toBe(false);
  });

  it("proposes nothing for a file that holds only what is stored", () => {
    expect(proposeImport(current, { profile: current, documents: [] })).toEqual([]);
  });
});

describe("the same entry, told by its identity", () => {
  const stored = normalizeProfile(JSON.parse(transferFixture("backup.json")).profile);
  const resume = fromJsonResume(JSON.parse(transferFixture("resume.json")));

  it("matches an address by street and postal code, else street and city, and lets the first set both hold decide", () => {
    const street = { line1: "27 Quillon Lane", city: "London" };
    expect(sharedIdentity("address", street, { ...street, postalCode: "N1 9GU" })).toEqual({ line1: "27 Quillon Lane", city: "London" });
    expect(sharedIdentity("address", { ...street, postalCode: "N1 9GU" }, { line1: "27 quillon lane", postalCode: "n1 9gu" })).toEqual({ line1: "27 Quillon Lane", postalCode: "N1 9GU" });
    // Both have a postal code and they differ: not the same address, whatever the city says.
    expect(sharedIdentity("address", { ...street, postalCode: "N1 9GU" }, { ...street, postalCode: "E2 7DD" })).toBeUndefined();
    expect(sharedIdentity("address", { line1: "27 Quillon Lane" }, street)).toBeUndefined();
  });

  it("matches a school by institution, degree, and start, else institution and degree, else institution and field", () => {
    const school = { institution: "Westmere College", degree: "Bachelor of Science" };
    expect(sharedIdentity("education", school, { ...school, startDate: "2013-09" })).toEqual(school);
    expect(sharedIdentity("education", { ...school, startDate: "2013-09" }, { ...school, startDate: "2019-09" })).toBeUndefined();
    expect(sharedIdentity("education", { institution: "Westmere College", fieldOfStudy: "Mathematics" }, { ...school, startDate: "2013-09", fieldOfStudy: "Mathematics" })).toEqual({
      institution: "Westmere College",
      fieldOfStudy: "Mathematics",
    });
    // Nothing but the institution in common is not enough: one place, two courses.
    expect(sharedIdentity("education", { institution: "Westmere College", fieldOfStudy: "Mathematics" }, { ...school, startDate: "2013-09" })).toBeUndefined();
  });

  it("matches a job by employer, title, and start, and by employer and title only when neither has a start", () => {
    const job = { employer: "Halden Cartography", title: "Engineer" };
    expect(sharedIdentity("employment", { ...job, startDate: "2021-04" }, { ...job, startDate: "2021-04", location: "London" })).toEqual({ ...job, startDate: "2021-04" });
    expect(sharedIdentity("employment", job, { ...job, location: "London" })).toEqual(job);
    // Two stints in one role stay two, and a stint with a start is not assumed to be one without.
    expect(sharedIdentity("employment", { ...job, startDate: "2016-01" }, { ...job, startDate: "2021-04" })).toBeUndefined();
    expect(sharedIdentity("employment", job, { ...job, startDate: "2021-04" })).toBeUndefined();
  });

  it("fills in a stored address that lacked a postal code, and finds it again by the fields that matched", () => {
    const stored = normalizeProfile({ address: [{ line1: "27 Quillon Lane", city: "London" }] });
    const items = proposeImport(stored, { profile: normalizeProfile({ address: [{ line1: "27 Quillon Lane", city: "London", postalCode: "N1 9GU" }] }), documents: [] });
    expect(items).toEqual([{ id: "fill:address:0", kind: "fill", section: "address", match: { line1: "27 Quillon Lane", city: "London" }, values: { postalCode: "N1 9GU" } }]);
    const moved = normalizeProfile({ address: [{ line1: "1 Other Road", city: "Leeds" }, ...stored.address] });
    expect(applyImport(moved, items).profile.address).toEqual([{ line1: "1 Other Road", city: "Leeds" }, { line1: "27 Quillon Lane", city: "London", postalCode: "N1 9GU" }]);
  });

  it("still fills in an entry an earlier, more telling set now matches", () => {
    const stored = normalizeProfile({ address: [{ line1: "1 High Street", city: "London" }] });
    const items = proposeImport(stored, { profile: normalizeProfile({ address: [{ line1: "1 High Street", city: "London", postalCode: "N1 1AA", region: "Greater London" }] }), documents: [] });
    expect(items).toEqual([{ id: "fill:address:0", kind: "fill", section: "address", match: { line1: "1 High Street", city: "London" }, values: { postalCode: "N1 1AA", region: "Greater London" } }]);
    // Another panel saved the postal code before Import: street and postal code now match, and the region still lands.
    const since = normalizeProfile({ address: [{ line1: "1 High Street", city: "London", postalCode: "N1 1AA" }] });
    const result = applyImport(since, items);
    expect(result.profile.address).toEqual([{ line1: "1 High Street", city: "London", postalCode: "N1 1AA", region: "Greater London" }]);
  });

  it("lets only the first entry of a file fill a stored entry both match", () => {
    const stored = normalizeProfile({ employment: [{ employer: "Halden Cartography", title: "Engineer", startDate: "2021-04" }] });
    const twice = normalizeProfile({
      employment: [
        { employer: "Halden Cartography", title: "Engineer", startDate: "2021-04", location: "London" },
        { employer: "Halden Cartography", title: "Engineer", startDate: "2021-04", location: "Leeds" },
      ],
    });
    expect(proposeImport(stored, { profile: twice, documents: [] }).map((item) => [item.id, item.kind === "fill" && item.values])).toEqual([["fill:employment:0", { location: "London" }]]);
  });

  describe("two degrees at one school in the same field", () => {
    const westmere = { institution: "Westmere College", fieldOfStudy: "Mathematics" };
    const bsc = { ...westmere, degree: "Bachelor of Science", startDate: "2013-09", endDate: "2017-06" };
    const msc = { ...westmere, degree: "Master of Science", startDate: "2016-09", endDate: "2017-09" };
    const file = normalizeProfile({ education: [bsc, msc] });
    const fillFor = (degree: object): ImportItem => ({ id: "fill:education:0", kind: "fill", section: "education", match: westmere, values: degree as Record<string, string> });

    it("fills the stored school from the first degree only, and proposes the second as its own entry", () => {
      const stored = normalizeProfile({ education: [westmere] });
      const items = proposeImport(stored, { profile: file, documents: [] });
      expect(items).toEqual([
        { id: "fill:education:0", kind: "fill", section: "education", match: westmere, values: { degree: "Bachelor of Science", startDate: "2013-09", endDate: "2017-06" } },
        { id: "entry:education:1", kind: "entry", section: "education", values: msc },
      ]);
    });

    it("adds the second degree, never folding it into the stored school, when only it is ticked", () => {
      const stored = normalizeProfile({ education: [westmere] });
      const [, entry] = proposeImport(stored, { profile: file, documents: [] });
      const { profile, outcome } = applyImport(stored, [entry!]);
      expect(profile.education).toEqual([westmere, msc]);
      expect(outcome).toEqual({ added: 1, changed: 0, skipped: 0 });
    });

    it("fills the entry the match and its values decide on, not the first sharing the fallback fields", () => {
      const fill = fillFor({ degree: "Master of Science", startDate: "2016-09" });
      // A BSc in the same field saved since the review sits first: its degree and start say it is another entry.
      const since = normalizeProfile({ education: [bsc, westmere] });
      const { profile, outcome } = applyImport(since, [fill]);
      expect(profile.education).toEqual([bsc, { ...westmere, degree: "Master of Science", startDate: "2016-09" }]);
      expect(outcome).toEqual({ added: 0, changed: 1, skipped: 0 });
      // The same MSc saved since: the bare entry is no longer the one, so nothing is filled.
      const saved = normalizeProfile({ education: [westmere, msc] });
      expect(applyImport(saved, [fill])).toMatchObject({ outcome: { changed: 0, skipped: 1 }, profile: { education: [westmere, msc] } });
    });

    it("matches the stored entry through the most telling set, not the first in the list", () => {
      const stored = normalizeProfile({ education: [westmere, { ...westmere, degree: "Master of Science", startDate: "2016-09" }] });
      expect(proposeImport(stored, { profile: normalizeProfile({ education: [msc] }), documents: [] })).toEqual([
        {
          id: "fill:education:0",
          kind: "fill",
          section: "education",
          match: { institution: "Westmere College", degree: "Master of Science", startDate: "2016-09" },
          values: { endDate: "2017-09" },
        },
      ]);
    });

    it("chooses by the earliest set, refuses a tie on a fallback set, and can be held to one set", () => {
      const withMsc = { ...westmere, degree: "Master of Science", startDate: "2016-09" };
      expect(matchStored("education", [westmere, withMsc], msc)).toEqual({ index: 1, set: 0 });
      expect(matchStored("education", [westmere], msc)).toEqual({ index: 0, set: 2 });
      expect(matchStored("education", [westmere, { ...westmere, gpa: "3.7" }], msc)).toBeUndefined();
      // Held to the first set, a fallback match does not count.
      expect(matchStored("education", [westmere], msc, 0)).toBeUndefined();
      // A tie on the first set is two copies of one entry: the first is taken.
      expect(matchStored("education", [withMsc, withMsc], msc)).toEqual({ index: 0, set: 0 });
    });

    it("never guesses through a fallback set two stored entries share: the entry is new", () => {
      const stored = normalizeProfile({ education: [westmere, { ...westmere, gpa: "3.7" }] });
      expect(proposeImport(stored, { profile: normalizeProfile({ education: [bsc] }), documents: [] }).map((item) => item.kind)).toEqual(["entry"]);
      // A fill whose fallback match two entries now share is skipped, not given to the first.
      expect(applyImport(stored, [fillFor({ degree: "Bachelor of Science" })]).outcome).toEqual({ added: 0, changed: 0, skipped: 1 });
    });
  });

  it("fills in, never adds twice, a job saved elsewhere between the review and the import", () => {
    const empty = normalizeProfile({});
    const items = proposeImport(empty, { profile: normalizeProfile({ employment: [{ employer: "Halden Cartography", title: "Engineer", startDate: "2021-04", location: "London" }] }), documents: [] });
    expect(items.map((item) => item.kind)).toEqual(["entry"]);
    const savedSince = normalizeProfile({ employment: [{ employer: "Halden Cartography", title: "Engineer", startDate: "2021-04", description: "Maps." }] });
    const { profile, outcome } = applyImport(savedSince, items);
    expect(profile.employment).toEqual([{ employer: "Halden Cartography", title: "Engineer", startDate: "2021-04", description: "Maps.", location: "London" }]);
    expect(outcome).toEqual({ added: 0, changed: 1, skipped: 0 });
    // Nothing left to fill: skipped, still never a second copy.
    expect(applyImport(profile, items)).toMatchObject({ outcome: { added: 0, changed: 0, skipped: 1 }, profile: { employment: [{}] } });
  });

  it("fills in what a stored entry lacks from the same person's resume, rather than adding the job, school, or address twice", () => {
    const items = proposeImport(stored, { profile: resume, documents: [] });
    const fills = items.filter((item) => item.kind === "fill");
    expect(fills).toEqual([
      { id: "fill:address:0", kind: "fill", section: "address", match: { line1: "27 Quillon Lane", postalCode: "N1 9GU" }, values: { region: "Greater London" } },
      { id: "fill:education:0", kind: "fill", section: "education", match: { institution: "Westmere College", degree: "Bachelor of Science", startDate: "2013-09" }, values: { gpa: "3.7" } },
      {
        id: "fill:employment:0",
        kind: "fill",
        section: "employment",
        match: { employer: "Halden Cartography", title: "Senior Data Engineer", startDate: "2021-04" },
        values: { location: "London" },
        differing: ["description"],
      },
    ]);
    // Only the jobs the backup does not hold are new.
    expect(items.filter((item) => item.kind === "entry").map((item) => item.kind === "entry" && item.values.employer)).toEqual(["Brightwater Analytics", "Corner Bookshop"]);

    const { profile, outcome } = applyImport(stored, fills);
    expect(outcome).toEqual({ added: 0, changed: 3, skipped: 0 });
    expect(profile.employment).toHaveLength(1);
    // A value the stored entry holds is never overwritten, even where the file says otherwise.
    expect(profile.employment[0]).toEqual({ ...stored.employment[0], location: "London" });
    expect(profile.education[0]).toEqual({ ...stored.education[0], gpa: "3.7" });
    expect(profile.address[0]).toEqual({ ...stored.address[0], region: "Greater London" });
  });

  it("fills only what is still empty when applied, finds the entry wherever it moved, and skips one that went", () => {
    const [fill] = proposeImport(stored, { profile: resume, documents: [] }).filter((item) => item.kind === "fill" && item.section === "employment");
    const moved = normalizeProfile({ ...stored, employment: [{ employer: "Brightwater Analytics" }, { ...stored.employment[0], location: "Leeds" }] });
    expect(applyImport(moved, [fill!])).toMatchObject({ outcome: { changed: 0, skipped: 1 }, profile: { employment: [{}, { location: "Leeds" }] } });
    const elsewhere = normalizeProfile({ ...stored, employment: [{ employer: "Brightwater Analytics" }, stored.employment[0]] });
    expect(applyImport(elsewhere, [fill!]).profile.employment[1]).toMatchObject({ location: "London" });
    const gone = normalizeProfile({ ...stored, employment: [] });
    expect(applyImport(gone, [fill!]).outcome).toEqual({ added: 0, changed: 0, skipped: 1 });
  });

  it("offers nothing for the same entry when it lacks nothing, and adds an entry without a full identity as before", () => {
    expect(proposeImport(stored, { profile: stored, documents: [] })).toEqual([]);
    const loose = normalizeProfile({ employment: [{ employer: "Halden Cartography" }] });
    expect(proposeImport(stored, { profile: loose, documents: [] })).toEqual([]);
    const other = normalizeProfile({ employment: [{ employer: "Halden Cartography", title: "Analyst" }] });
    expect(proposeImport(stored, { profile: other, documents: [] }).map((item) => item.kind)).toEqual(["entry"]);
  });
});

describe("applyImport", () => {
  const items = proposeImport(current, { profile: incoming, documents: [doc("d1", "cv.pdf", "%PDF")] });

  it("merges the ticked items and nothing else, never touching an existing entry", () => {
    const chosen = items.filter((item) => item.id !== "field:contact.website");
    const { profile, outcome } = applyImport(current, chosen);
    expect(outcome).toEqual({ added: 5, changed: 2, skipped: 0 });
    expect(profile.identity).toEqual({ firstName: "Ada", middleName: "King", lastName: "King" });
    expect(profile.contact.website).toBeUndefined();
    expect(profile.employment).toEqual([...current.employment, { employer: "Analytical Engines", title: "Analyst", location: "London" }, { employer: "Difference Works", title: "Engineer" }]);
    expect(profile.address).toEqual([{ line1: "12 St James's Square", city: "London" }]);
    expect(profile.answers.find((saved) => saved.id === "q1")?.answer).toBe("£90,000");
    expect(profile.answers.find((saved) => saved.question === "Why do you want this job?")).toMatchObject({ answer: "Engines.\nAnd poetry.", multiline: true });
    expect(profile.answers).toHaveLength(3);
  });

  it("leaves the input as it was", () => {
    const before = JSON.stringify(current);
    applyImport(current, items);
    expect(JSON.stringify(current)).toBe(before);
  });

  it("skips a choice that no longer holds: a field filled in or edited since the review, an entry or answer added since", () => {
    const since = normalizeProfile({
      ...current,
      identity: { firstName: "Ada", middleName: "Byron", lastName: "Lovelace-King" },
      address: [{ line1: "12 St James's Square", city: "London", country: "United Kingdom" }],
      answers: [...current.answers.map((saved) => (saved.id === "q1" ? { ...saved, answer: "£95,000" } : saved)), { id: "q3", question: "Why do you want this job?", answer: "Mine." }],
    });
    const { profile, outcome } = applyImport(since, items);
    expect(profile.identity).toEqual({ firstName: "Ada", middleName: "Byron", lastName: "Lovelace-King" });
    expect(profile.address).toHaveLength(1);
    expect(profile.answers.find((saved) => saved.id === "q1")?.answer).toBe("£95,000");
    expect(profile.answers.find((saved) => saved.id === "q3")?.answer).toBe("Mine.");
    // middleName, lastName, the address, both answers.
    expect(outcome.skipped).toBe(5);
  });

  it("leaves an answer deleted since the review deleted, rather than adding back what was reviewed as a change", () => {
    const change = items.find((item) => item.kind === "answer" && item.current !== undefined);
    expect(change).toMatchObject({ kind: "answer", question: "Desired salary" });
    const deleted = normalizeProfile({ ...current, answers: current.answers.filter((saved) => saved.question !== "Desired salary") });
    const { profile, outcome } = applyImport(deleted, [change!]);
    expect(profile.answers.some((saved) => saved.question === "Desired salary")).toBe(false);
    expect(outcome).toEqual({ added: 0, changed: 0, skipped: 1 });
  });

  it("checks what comes back from the panel: no derived, unknown, or repeating key as a field, no blank, nothing outside the vocabulary", () => {
    const forged = [
      { id: "a", kind: "field", key: "identity.fullName", value: "X Y" },
      { id: "b", kind: "field", key: "identity.password", value: "x" },
      { id: "c", kind: "field", key: "address.city", value: "Paris" },
      { id: "d", kind: "field", key: "contact.website", value: "   " },
      { id: "e", kind: "entry", section: "identity", values: { firstName: "X" } },
      { id: "f", kind: "entry", section: "address", values: { bogus: "x" } },
      { id: "g", kind: "answer", question: "", answer: "x" },
      { id: "h", kind: "settings", value: "x" },
      { id: "i", kind: "entry", section: "employment", values: { employer: "  Babbage & Co ", salary: "1" } },
    ] as unknown as ImportItem[];
    const { profile, outcome } = applyImport(current, forged);
    expect(outcome).toEqual({ added: 1, changed: 0, skipped: 8 });
    expect(profile.identity).toEqual(current.identity);
    expect(profile.address).toEqual([]);
    expect(profile.employment.at(-1)).toEqual({ employer: "Babbage & Co" });
  });

  it("passes document items over: the background stores them", () => {
    const { profile, outcome } = applyImport(current, items.filter((item) => item.kind === "document"));
    expect(outcome).toEqual({ added: 0, changed: 0, skipped: 0 });
    expect(profile).toEqual(current);
  });
});
