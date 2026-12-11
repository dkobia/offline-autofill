import { describe, expect, it } from "vitest";
import { mergeProfileEdits, sameProfile } from "./edits";
import { normalizeProfile } from "./schema";

const base = normalizeProfile({
  identity: { firstName: "Rowan", lastName: "Ashby" },
  contact: { email: "rowan@example.com", phone: "+44 20 7946 0000" },
  employment: [{ employer: "Halden Cartography", title: "Engineer" }],
  answers: [
    { id: "a1", question: "Desired salary", answer: "£80,000" },
    { id: "a2", question: "Notice period", answer: "One month" },
  ],
});

describe("mergeProfileEdits", () => {
  it("lays the user's changed fields onto what was stored since, keeping the other side's changes", () => {
    const mine = normalizeProfile({ ...base, contact: { ...base.contact, phone: "+44 20 7946 0999" } });
    const theirs = normalizeProfile({
      ...base,
      identity: { ...base.identity, middleName: "Ellery" },
      contact: { ...base.contact, website: "https://rowan.example" },
      education: [{ institution: "Westmere College" }],
      answers: [...base.answers, { id: "a3", question: "Pronouns", answer: "they/them" }],
    });
    const { profile, conflicts } = mergeProfileEdits(base, mine, theirs);
    expect(conflicts).toEqual([]);
    expect(profile.identity).toEqual({ firstName: "Rowan", middleName: "Ellery", lastName: "Ashby" });
    expect(profile.contact).toEqual({ email: "rowan@example.com", phone: "+44 20 7946 0999", website: "https://rowan.example" });
    expect(profile.education).toEqual([{ institution: "Westmere College" }]);
    expect(profile.answers.map((saved) => saved.id)).toEqual(["a1", "a2", "a3"]);
  });

  it("applies a field the user cleared, and an answer the user deleted, unless the other side changed it too", () => {
    const mine = normalizeProfile({ ...base, contact: { email: "rowan@example.com" }, answers: [base.answers[0]] });
    const untouched = mergeProfileEdits(base, mine, base);
    expect(untouched.conflicts).toEqual([]);
    expect(untouched.profile.contact).toEqual({ email: "rowan@example.com" });
    expect(untouched.profile.answers.map((saved) => saved.id)).toEqual(["a1"]);

    const theirs = normalizeProfile({ ...base, answers: [base.answers[0], { ...base.answers[1]!, answer: "Two weeks" }] });
    const both = mergeProfileEdits(base, mine, theirs);
    expect(both.conflicts).toEqual(["answers"]);
  });

  it("takes a repeating section whole from the side that changed it, and calls one changed on both sides a conflict", () => {
    const mine = normalizeProfile({ ...base, employment: [{ employer: "Halden Cartography", title: "Senior Engineer" }] });
    expect(mergeProfileEdits(base, mine, base).profile.employment).toEqual(mine.employment);
    const theirs = normalizeProfile({ ...base, employment: [...base.employment, { employer: "Brightwater Analytics" }] });
    expect(mergeProfileEdits(base, base, theirs).profile.employment).toEqual(theirs.employment);
    const merged = mergeProfileEdits(base, mine, theirs);
    expect(merged.conflicts).toEqual(["employment"]);
    // The merged profile holds the user's side, for the panel to keep as its edits.
    expect(merged.profile.employment).toEqual(mine.employment);
  });

  it("calls the same field changed to different values a conflict, and the same change on both sides none", () => {
    const mine = normalizeProfile({ ...base, contact: { ...base.contact, phone: "1" } });
    expect(mergeProfileEdits(base, mine, normalizeProfile({ ...base, contact: { ...base.contact, phone: "2" } })).conflicts).toEqual(["contact"]);
    expect(mergeProfileEdits(base, mine, mine)).toEqual({ profile: mine, conflicts: [] });
  });

  it("calls the same question added on both sides under two ids a conflict, and keeps one answer per question", () => {
    const mine = normalizeProfile({ ...base, answers: [...base.answers, { id: "m1", question: "Pronouns", answer: "they/them" }] });
    const theirs = normalizeProfile({ ...base, answers: [...base.answers, { id: "t1", question: "Pronouns?", answer: "she/her" }] });
    const { profile, conflicts } = mergeProfileEdits(base, mine, theirs);
    expect(conflicts).toEqual(["answers"]);
    expect(profile.answers.filter((saved) => saved.question.startsWith("Pronouns")).map((saved) => saved.id)).toEqual(["m1"]);
  });

  it("keeps the user's new answer when the other side renamed an old one to the same question", () => {
    const old = normalizeProfile({ answers: [{ id: "a", question: "Your pronouns", answer: "she/her" }] });
    const theirs = normalizeProfile({ answers: [{ id: "a", question: "Pronouns", answer: "she/her" }] });
    const mine = normalizeProfile({ answers: [...old.answers, { id: "m", question: "Pronouns", answer: "she/they" }] });
    const merged = mergeProfileEdits(old, mine, theirs);
    expect(merged.conflicts).toEqual(["answers"]);
    expect(merged.profile.answers).toEqual([{ id: "m", question: "Pronouns", answer: "she/they" }]);
    // Saved again on the stored profile, the user's answer stands.
    expect(mergeProfileEdits(theirs, merged.profile, theirs)).toEqual({ profile: merged.profile, conflicts: [] });
  });

  it("keeps the user's rename when both sides renamed different answers to the same question, wherever it sits in the list", () => {
    const old = normalizeProfile({
      answers: [
        { id: "a", question: "Start date", answer: "June" },
        { id: "b", question: "When can you start", answer: "In a month" },
      ],
    });
    const theirs = normalizeProfile({ answers: [{ ...old.answers[0]!, question: "Earliest start" }, old.answers[1]!] });
    const mine = normalizeProfile({ answers: [old.answers[0]!, { ...old.answers[1]!, question: "Earliest start" }] });
    const merged = mergeProfileEdits(old, mine, theirs);
    expect(merged.conflicts).toEqual(["answers"]);
    expect(merged.profile.answers).toEqual([{ id: "b", question: "Earliest start", answer: "In a month" }]);
  });

  it("treats a blank entry the editor holds as no change", () => {
    const mine = { ...base, address: [{}] };
    const theirs = normalizeProfile({ ...base, address: [{ line1: "27 Quillon Lane" }] });
    expect(mergeProfileEdits(base, mine, theirs)).toEqual({ profile: theirs, conflicts: [] });
  });
});

describe("sameProfile", () => {
  it("compares the data, not the order its keys were written in", () => {
    expect(sameProfile({ identity: { lastName: "Ashby", firstName: "Rowan" } }, { identity: { firstName: "Rowan", lastName: "Ashby" } })).toBe(true);
    expect(sameProfile(base, { ...base, contact: {} })).toBe(false);
  });
});
