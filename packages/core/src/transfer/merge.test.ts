import { describe, expect, it } from "vitest";
import { normalizeProfile, type Profile } from "../profile/schema";
import type { BackupDocument } from "./backup";
import { applyImport, importItemSection, proposeImport, sameDocument, type ImportItem } from "./merge";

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
    expect(items.filter((item) => item.kind === "entry")).toHaveLength(4);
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
