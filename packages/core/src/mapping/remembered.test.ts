import { describe, expect, it } from "vitest";
import { loadFixture, parseDocument } from "../fixtures.test-util";
import { collectFields, type CollectedField } from "../forms/collect";
import type { UploadField } from "../forms/uploads";
import { describeAnswers } from "../profile/answers";
import { emptyProfile, type Profile } from "../profile/schema";
import {
  MAX_SITE_ENTRIES,
  MAX_SITES,
  assignableKeys,
  assignableKinds,
  emptySiteMappings,
  fieldSignature,
  forgetEntries,
  forgetSites,
  normalizeSiteMappings,
  documentFitsUpload,
  profileFillsField,
  recallMappings,
  rememberMappings,
  rememberedFitsField,
  signItems,
  siteKey,
  siteList,
  uploadSignature,
  type RememberedEntry,
} from "./remembered";

function field(overrides: Partial<CollectedField>): CollectedField {
  return { ref: "#f", tag: "input", type: "text", visible: true, editable: true, hasValue: false, ...overrides };
}

function upload(overrides: Partial<UploadField>): UploadField {
  return { ref: "#u", editable: true, hasValue: false, ...overrides };
}

function entry(overrides: Partial<RememberedEntry>): RememberedEntry {
  return { target: "field", signature: "f|input|text|a||a|", ordinal: 0, key: "contact.email", entry: 0, source: "user", ...overrides };
}

describe("signatures", () => {
  it("are built from what the collector reads, not the ref", () => {
    const a = field({ ref: "#a > input", name: "reach", label: "Where can we reach you?", sectionText: "About you" });
    const b = { ...a, ref: "div:nth-of-type(3) > input" };
    expect(fieldSignature(a)).toBe(fieldSignature(b));
    expect(fieldSignature(a)).not.toBe(fieldSignature({ ...a, sectionText: "Referee" }));
    expect(fieldSignature(a)).not.toBe(fieldSignature({ ...a, type: "email" }));
  });

  it("ignore identifiers a page generates on every load, but keep short numbers", () => {
    const base = field({ label: "Employer" });
    expect(fieldSignature({ ...base, id: ":r3:" })).toBe(fieldSignature({ ...base, id: ":r9:" }));
    expect(fieldSignature({ ...base, id: "input-1734623" })).toBe(fieldSignature({ ...base, id: "input-8820011" }));
    expect(fieldSignature({ ...base, name: "a3f9c2e81b" })).toBe(fieldSignature({ ...base, name: "77d0e1aa93" }));
    expect(fieldSignature({ ...base, name: "pos1_org" })).not.toBe(fieldSignature({ ...base, name: "pos2_org" }));
  });

  it("read past an empty label to the text that names the field", () => {
    expect(fieldSignature(field({ label: "", ariaLabel: "Email" }))).not.toBe(fieldSignature(field({ label: "", ariaLabel: "Phone" })));
    expect(fieldSignature(field({ label: " ", ariaLabel: "Email" }))).toBe(fieldSignature(field({ ariaLabel: "Email" })));
  });

  it("fold case and spacing", () => {
    expect(fieldSignature(field({ label: "  First   Name " }))).toBe(fieldSignature(field({ label: "first name" })));
  });

  it("keep uploads apart from fields and read the accept list", () => {
    const resume = upload({ label: "Resume", accept: ".pdf" });
    expect(uploadSignature(resume)).not.toBe(uploadSignature({ ...resume, accept: ".png" }));
    expect(uploadSignature(resume).startsWith("u|")).toBe(true);
  });

  it("number items that share a signature in page order", () => {
    const company = field({ label: "Company", sectionText: "Work history" });
    const signed = signItems([{ ...company, ref: "#one" }, { ...company, ref: "#two" }, field({ ref: "#x", label: "Title" })], [upload({ ref: "#cv" })]);
    expect(signed.map((item) => [item.ref, item.ordinal, item.target])).toEqual([
      ["#one", 0, "field"],
      ["#two", 1, "field"],
      ["#x", 0, "field"],
      ["#cv", 0, "upload"],
    ]);
  });
});

describe("site keys", () => {
  it("accept hostnames only", () => {
    expect(siteKey("Boards.Example.com")).toBe("boards.example.com");
    expect(siteKey("[::1]")).toBe("[::1]");
    expect(siteKey("")).toBeUndefined();
    expect(siteKey("example.com/path")).toBeUndefined();
    expect(siteKey("https://example.com")).toBeUndefined();
    expect(siteKey(42)).toBeUndefined();
  });
});

describe("the store", () => {
  it("keeps hosts named like the object's own properties as plain sites", () => {
    const entry = { target: "field" as const, signature: "input|text|nickname|||nickname|", ordinal: 0, key: "identity.firstName" as const, entry: 0, source: "user" as const };
    const item = { ref: "#n", target: "field" as const, signature: entry.signature, ordinal: 0 };
    for (const host of ["constructor", "__proto__", "hasownproperty"]) {
      const empty = emptySiteMappings();
      expect(recallMappings(empty, host, [item]).size).toBe(0);
      expect(forgetEntries(empty, host, [item])).toBe(empty);
      expect(forgetSites(empty, host)).toBe(empty);
      const kept = rememberMappings(empty, host, [entry], 1);
      expect(recallMappings(kept, host, [item]).get("#n")).toMatchObject({ key: "identity.firstName" });
      const reloaded = normalizeSiteMappings(JSON.parse(JSON.stringify(kept)));
      expect(Object.getPrototypeOf(reloaded.sites)).toBe(Object.prototype);
      expect(siteList(reloaded)).toEqual([{ host, fields: 1, updated: 1 }]);
      expect(siteList(forgetEntries(kept, host, [item]))).toEqual([]);
    }
  });

  it("normalizes whatever storage held", () => {
    expect(normalizeSiteMappings(undefined)).toEqual(emptySiteMappings());
    expect(normalizeSiteMappings({ version: 2, sites: {} })).toEqual(emptySiteMappings());
    const store = normalizeSiteMappings({
      version: 1,
      sites: {
        "jobs.example.com": {
          updated: 5,
          entries: [
            entry({}),
            entry({}),
            entry({ signature: "s2", key: "not.a.key" }),
            entry({ signature: "s3", key: "contact.email", entry: 2 }),
            entry({ signature: "s4", key: "address.city", entry: 1 }),
            entry({ signature: "s5", target: "upload", key: "resume" }),
            entry({ signature: "s6", target: "upload", key: "contact.email" }),
            entry({ signature: "s7", source: "rules" as never }),
            entry({ signature: "s8", ordinal: -1 }),
          ],
        },
        "bad host/with path": { updated: 1, entries: [entry({})] },
        "empty.example.com": { updated: 1, entries: [] },
      },
    });
    expect(Object.keys(store.sites)).toEqual(["jobs.example.com"]);
    const kept = store.sites["jobs.example.com"]!.entries;
    expect(kept.map((e) => [e.signature, e.key, e.entry])).toEqual([
      ["f|input|text|a||a|", "contact.email", 0],
      ["s3", "contact.email", 0],
      ["s4", "address.city", 1],
      ["s5", "resume", 0],
    ]);
  });

  it("recalls a site's entries by the refs of the current page", () => {
    const email = field({ ref: "#email", label: "Where can we reach you?" });
    const signed = signItems([email]);
    const store = rememberMappings(emptySiteMappings(), "jobs.example.com", [entry({ signature: signed[0]!.signature })], 1);
    expect(recallMappings(store, "JOBS.example.com", signed).get("#email")).toEqual({ key: "contact.email", entry: 0, source: "user" });
    expect(recallMappings(store, "other.example.com", signed).size).toBe(0);
    expect(recallMappings(store, undefined, signed).size).toBe(0);
  });

  it("never lets the model replace what the user chose, but the user replaces anything", () => {
    let store = rememberMappings(emptySiteMappings(), "a.example", [entry({ key: "contact.email" })], 1);
    const before = store;
    store = rememberMappings(store, "a.example", [entry({ key: "contact.phone", source: "model" })], 2);
    expect(store).toBe(before);
    store = rememberMappings(store, "a.example", [entry({ key: "contact.phone", source: "user" })], 3);
    expect(store.sites["a.example"]!.entries).toEqual([entry({ key: "contact.phone" })]);
    expect(store.sites["a.example"]!.updated).toBe(3);
    const model = rememberMappings(emptySiteMappings(), "b.example", [entry({ source: "model" })], 1);
    expect(rememberMappings(model, "b.example", [entry({ key: "contact.phone" })], 2).sites["b.example"]!.entries[0]!.source).toBe("user");
  });

  it("does nothing without a host", () => {
    const store = emptySiteMappings();
    expect(rememberMappings(store, "", [entry({})], 1)).toBe(store);
    expect(rememberMappings(store, undefined, [entry({})], 1)).toBe(store);
  });

  it("keeps the newest entries per site and the most recently changed sites", () => {
    const many = Array.from({ length: MAX_SITE_ENTRIES + 5 }, (_, i) => entry({ signature: `s${i}` }));
    const one = rememberMappings(emptySiteMappings(), "a.example", many, 1);
    const kept = one.sites["a.example"]!.entries;
    expect(kept).toHaveLength(MAX_SITE_ENTRIES);
    expect(kept[0]!.signature).toBe("s5");

    let store = emptySiteMappings();
    for (let i = 0; i <= MAX_SITES; i++) {
      store = rememberMappings(store, `site${i}.example`, [entry({})], i + 1);
    }
    expect(Object.keys(store.sites)).toHaveLength(MAX_SITES);
    expect(store.sites["site0.example"]).toBeUndefined();
    expect(store.sites[`site${MAX_SITES}.example`]).toBeDefined();
  });

  it("forgets single entries, of one source when asked, and the site with its last entry", () => {
    let store = rememberMappings(emptySiteMappings(), "a.example", [entry({ source: "model" }), entry({ signature: "s2" })], 1);
    const user = forgetEntries(store, "a.example", [entry({ signature: "s2" })], "model");
    expect(user).toBe(store);
    store = forgetEntries(store, "a.example", [entry({})], "model");
    expect(store.sites["a.example"]!.entries.map((e) => e.signature)).toEqual(["s2"]);
    store = forgetEntries(store, "a.example", [entry({ signature: "s2" })]);
    expect(store.sites["a.example"]).toBeUndefined();
    expect(forgetEntries(store, "missing.example", [entry({})])).toBe(store);
  });

  it("forgets one site or all, and lists them newest first", () => {
    let store = rememberMappings(emptySiteMappings(), "a.example", [entry({}), entry({ signature: "s2" })], 1);
    store = rememberMappings(store, "b.example", [entry({})], 2);
    expect(siteList(store)).toEqual([
      { host: "b.example", fields: 1, updated: 2 },
      { host: "a.example", fields: 2, updated: 1 },
    ]);
    expect(siteList(forgetSites(store, "A.example")).map((s) => s.host)).toEqual(["b.example"]);
    expect(forgetSites(store, "missing.example")).toBe(store);
    expect(siteList(forgetSites(store))).toEqual([]);
  });
});

function profileWith(): Profile {
  return {
    ...emptyProfile(),
    identity: { firstName: "Ada", lastName: "Lovelace" },
    contact: { email: "ada@example.com", phone: "+1 555 0100" },
    address: [{ city: "London" }, { city: "Paris" }],
    employment: [{ employer: "Analytical Engines", description: "Wrote the first program." }],
    answers: [
      { id: "a1", question: "Are you authorized to work here?", answer: "Yes", multiline: false },
      { id: "a2", question: "Why us?", answer: "Line one\nLine two", multiline: true },
    ],
  };
}

describe("what the user may assign", () => {
  const profile = profileWith();
  const answers = describeAnswers(profile.answers);

  it("offers keys the profile has a value for and the control fits, with entries for repeating sections", () => {
    const choices = assignableKeys(field({ label: "Town" }), profile, answers);
    const keys = choices.map((c) => `${c.group}: ${c.key}@${c.entry}`);
    expect(keys).toContain("Address 1: address.city@0");
    expect(keys).toContain("Address 2: address.city@1");
    expect(keys).toContain("Contact: contact.email@0");
    expect(keys).toContain("Saved answers: answer.a1@0");
    // A multi-line answer never goes into a single-line input; empty keys are not offered.
    expect(keys.some((k) => k.includes("answer.a2"))).toBe(false);
    expect(keys.some((k) => k.includes("address.street"))).toBe(false);
  });

  it("names a single entry by its section alone", () => {
    const choices = assignableKeys(field({ label: "Company" }), profile, answers);
    expect(choices.find((c) => c.key === "employment.employer")!.group).toBe("Employment");
  });

  it("offers a textarea prose keys and every saved answer", () => {
    const keys = assignableKeys(field({ tag: "textarea", label: "Tell us more" }), profile, answers).map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(["employment.description", "answer.a1", "answer.a2"]));
    expect(keys).not.toContain("address.city");
  });

  it("offers a field about another person only saved answers", () => {
    const keys = assignableKeys(field({ label: "Emergency contact phone" }), profile, answers).map((c) => c.key);
    expect(keys).toEqual(["answer.a1"]);
  });

  it("offers a typed input only keys of its kind", () => {
    const withDates: Profile = { ...profile, employment: [{ employer: "Analytical Engines", startDate: "2020-01" }] };
    const date = assignableKeys(field({ type: "month", label: "Start" }), withDates, answers).map((c) => c.key);
    expect(date).toEqual(["employment.startDate"]);
    expect(assignableKeys(field({ type: "email", label: "Reach you" }), profile, answers).map((c) => c.key)).toEqual(["contact.email", "answer.a1"]);
    expect(assignableKeys(field({ type: "tel", label: "Call" }), profile, answers).map((c) => c.key)).toEqual(["contact.phone", "answer.a1"]);
  });

  it("offers a dropdown only keys whose value it has an option for", () => {
    const city = field({ type: "select", tag: "select", label: "Office", options: [{ value: "par", label: "Paris" }, { value: "ber", label: "Berlin" }] });
    expect(assignableKeys(city, profile, answers).map((c) => `${c.key}@${c.entry}`)).toEqual(["address.city@1"]);
    expect(profileFillsField(city, { key: "address.city", entry: 0 }, profile)).toBe(false);
    expect(profileFillsField(field({}), { key: "resume", entry: 0 }, profile)).toBe(false);
  });

  it("offers a checkbox nothing", () => {
    expect(assignableKeys(field({ type: "checkbox", label: "Email me" }), profile, answers)).toEqual([]);
  });

  it("offers uploads the kinds the user has a document of that the upload accepts, in vocabulary order", () => {
    const doc = (kind: string, fileName: string, mimeType: string) => ({ kind: kind as "resume", fileName, mimeType });
    const documents = [doc("other", "notes.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), doc("resume", "cv.pdf", "application/pdf"), doc("resume", "cv2.pdf", "application/pdf")];
    expect(assignableKinds({}, documents).map((c) => c.key)).toEqual(["resume", "other"]);
    expect(assignableKinds({ accept: ".docx" }, documents).map((c) => c.key)).toEqual(["other"]);
    expect(documentFitsUpload({ accept: ".docx" }, "resume", documents)).toBe(false);
    expect(documentFitsUpload({ accept: "application/pdf" }, "resume", documents)).toBe(true);
  });

  it("offers formats the plan does not shape nothing", () => {
    const withDates: Profile = { ...profile, employment: [{ employer: "Analytical Engines", startDate: "2020-01" }] };
    for (const type of ["week", "datetime-local", "time", "color", "range"]) {
      expect(assignableKeys(field({ type, label: "When" }), withDates, answers)).toEqual([]);
    }
  });

  it("checks a remembered key against the field as any mapping is checked", () => {
    const town = field({ label: "Town" });
    expect(rememberedFitsField(town, { key: "address.city", entry: 1 }, answers)).toBe(true);
    expect(rememberedFitsField(town, { key: "contact.email", entry: 1 }, answers)).toBe(false);
    expect(rememberedFitsField(town, { key: "answer.gone", entry: 0 }, answers)).toBe(false);
    expect(rememberedFitsField(town, { key: "resume", entry: 0 }, answers)).toBe(false);
    expect(rememberedFitsField(field({ label: "Referee's email" }), { key: "contact.email", entry: 0 }, answers)).toBe(false);
  });
});

describe("a real form", () => {
  it("signs every field of a fixture uniquely", () => {
    const fields = collectFields(loadFixture("job-application.html"));
    const signed = signItems(fields);
    const keys = new Set(signed.map((item) => `${item.signature}#${item.ordinal}`));
    expect(keys.size).toBe(fields.length);
  });

  it("tells repeated sections apart by order when nothing else differs", () => {
    const document = parseDocument(`
      <h2>Work history</h2>
      <label>Company <input type="text"></label>
      <label>Company <input type="text"></label>`);
    const signed = signItems(collectFields(document));
    expect(signed[0]!.signature).toBe(signed[1]!.signature);
    expect(signed.map((item) => item.ordinal)).toEqual([0, 1]);
  });
});
