import type { BackupDocument, ImportItem } from "@offline-autofill/core";
import { describe, expect, it } from "vitest";
import {
  appliedStatus,
  exportDoneText,
  exportErrorField,
  exportFormView,
  exportProblem,
  importButtonText,
  importErrorPlace,
  importFileProblem,
  importGroups,
  EMPTY_IMPORT,
  importSummary,
  importedText,
  nothingToImportText,
  protectByDefault,
  refusedText,
  unsavedText,
  busyImportText,
} from "./transfer-view";

const resume: BackupDocument = {
  id: "d1",
  kind: "resume",
  description: "",
  fileName: "rowan-ashby-resume.pdf",
  mimeType: "application/pdf",
  size: 184 * 1024,
  addedAt: "2026-01-01T00:00:00.000Z",
  data: "QUJD",
};

const items: ImportItem[] = [
  { id: "answer:0", kind: "answer", question: "Why do you want this job?", answer: "Maps.\nAnd data.", multiline: true },
  { id: "field:identity.lastName", kind: "field", key: "identity.lastName", value: "Ashby", current: "Lovelace" },
  { id: "document:0", kind: "document", document: resume },
  { id: "entry:employment:0", kind: "entry", section: "employment", values: { employer: "Halden Cartography", title: "Senior Data Engineer", startDate: "2021-04", description: "Owns the pipeline.\n- Mentors" } },
  { id: "field:contact.email", kind: "field", key: "contact.email", value: "rowan.ashby@example.com" },
  { id: "entry:address:0", kind: "entry", section: "address", values: { city: "London", country: "United Kingdom" } },
  { id: "answer:1", kind: "answer", question: "Desired salary", answer: "£90,000", current: "£80,000" },
];

describe("export form", () => {
  it("protects by default only when the profile is encrypted", () => {
    expect(protectByDefault("off")).toBe(false);
    expect(protectByDefault("unlocked")).toBe(true);
    expect(protectByDefault("locked")).toBe(true);
  });

  it("shows the passphrase fields when protected, and says plainly what an unprotected file exposes", () => {
    expect(exportFormView({ protect: true, includeDocuments: true })).toEqual({ showPassphrase: true, warning: null });
    expect(exportFormView({ protect: false, includeDocuments: false })).toEqual({ showPassphrase: false, warning: "Anyone with this file can read your profile." });
    expect(exportFormView({ protect: false, includeDocuments: true }).warning).toBe("Anyone with this file can read your profile and documents.");
  });

  it("checks the passphrase twice only when protecting, and puts the error beside the field at fault", () => {
    expect(exportProblem(false, "", "")).toBeNull();
    expect(exportProblem(true, "short", "short")).toEqual({ field: "passphrase", message: "Use at least 8 characters." });
    expect(exportProblem(true, "long enough", "long enougj")).toEqual({ field: "again", message: "The two passphrases don’t match." });
    expect(exportProblem(true, "long enough", "long enough")).toBeNull();
    expect(exportErrorField("weak-passphrase")).toBe("passphrase");
    expect(exportErrorField("too-large")).toBeNull();
    expect(exportErrorField("storage")).toBeNull();
  });

  it("says where the file went and what opening it takes", () => {
    expect(exportDoneText("offline-autofill-2026-12-11.json", true)).toBe("Saved offline-autofill-2026-12-11.json. Importing it needs its passphrase, which isn’t stored anywhere.");
    expect(exportDoneText("offline-autofill-2026-12-11.json", false)).toContain("anyone with it can read it");
    expect(exportDoneText("b.json", false, 1)).toBe("Saved b.json. Keep it somewhere safe: anyone with it can read it. 1 document couldn’t be read and was left out.");
    expect(exportDoneText("b.json", true, 2)).toMatch(/ 2 documents couldn’t be read and were left out\.$/);
  });
});

describe("import errors and refusals", () => {
  it("refuses an empty or oversized file before reading it", () => {
    expect(importFileProblem(0)).toBe("That file is empty.");
    expect(importFileProblem(60 * 1024 * 1024 + 1)).toBe("That file is too big. Files up to 60 MB can be imported.");
    expect(importFileProblem(1024)).toBeNull();
  });

  it("asks for a passphrase, blames a wrong one beside its field, and ends the import for anything else", () => {
    expect(importErrorPlace("needs-passphrase")).toBe("ask");
    expect(importErrorPlace("wrong-passphrase")).toBe("passphrase");
    for (const code of ["unrecognized", "too-large", "damaged", "newer-version"] as const) {
      expect(importErrorPlace(code)).toBe("status");
    }
  });

  it("says why a transfer waits for unsaved changes", () => {
    expect(unsavedText("export")).toBe("Save your profile changes first, so the backup includes them.");
    expect(unsavedText("read-import")).toBe("Save your profile changes first, so importing doesn’t lose them.");
    expect(unsavedText("apply-import")).toBe(unsavedText("read-import"));
    expect(busyImportText(true)).toBe("Another task is still running. Click Open again when it finishes.");
    expect(busyImportText(false)).toBe("Another task was still running, so the file wasn’t read. Choose it again when that finishes.");
  });
});

describe("import review", () => {
  it("groups rows in the editor's order, then saved answers, then documents", () => {
    expect(importGroups(items).map((group) => [group.label, group.rows.map((row) => row.id)])).toEqual([
      ["Identity", ["field:identity.lastName"]],
      ["Contact", ["field:contact.email"]],
      ["Address", ["entry:address:0"]],
      ["Employment", ["entry:employment:0"]],
      ["Saved answers", ["answer:0", "answer:1"]],
      ["Documents", ["document:0"]],
    ]);
  });

  it("tags each row add or change, and a change carries what is stored now", () => {
    const rows = importGroups(items).flatMap((group) => group.rows);
    expect(rows.find((row) => row.id === "field:identity.lastName")).toEqual({ id: "field:identity.lastName", label: "Last name", value: "Ashby", full: "Ashby", current: "Lovelace", tag: "change" });
    expect(rows.find((row) => row.id === "field:contact.email")).toEqual({ id: "field:contact.email", label: "Email", value: "rowan.ashby@example.com", full: "rowan.ashby@example.com", tag: "add" });
    expect(rows.find((row) => row.id === "answer:1")).toMatchObject({ label: "Desired salary", value: "£90,000", current: "£80,000", tag: "change" });
  });

  it("names an entry by its first value and lists the rest on one line, the whole in the title", () => {
    const rows = importGroups(items).flatMap((group) => group.rows);
    expect(rows.find((row) => row.id === "entry:employment:0")).toMatchObject({
      label: "Halden Cartography",
      value: "Senior Data Engineer · 2021-04",
      full: "Senior Data Engineer\n2021-04\nOwns the pipeline.\n- Mentors",
      tag: "add",
    });
    // No street: the first value it has names it.
    expect(rows.find((row) => row.id === "entry:address:0")).toMatchObject({ label: "London", value: "United Kingdom" });
  });

  it("shows a several-line answer on one line, so a change to a later line shows, and a document by name, kind, and size", () => {
    const rows = importGroups(items).flatMap((group) => group.rows);
    expect(rows.find((row) => row.id === "answer:0")).toMatchObject({ value: "Maps. And data.", full: "Maps.\nAnd data." });
    const [changed] = importGroups([{ id: "answer:9", kind: "answer", question: "Why?", answer: "Maps.\nAnd data.", current: "Maps." }])[0]!.rows;
    expect(changed).toMatchObject({ current: "Maps.", value: "Maps. And data.", tag: "change" });
    expect(rows.find((row) => row.id === "document:0")).toMatchObject({ label: "rowan-ashby-resume.pdf", value: "Resume / CV · 184 KB", tag: "add" });
  });

  it("names a fill-in by the stored entry it completes, lists only what it adds, and notes what it leaves alone", () => {
    const fill: ImportItem = {
      id: "fill:employment:0",
      kind: "fill",
      section: "employment",
      match: { employer: "Halden Cartography", title: "Senior Data Engineer", startDate: "2021-04" },
      values: { location: "London", endDate: "2024-01" },
      differing: ["description"],
    };
    const [group] = importGroups([fill]);
    expect(group!.label).toBe("Employment");
    expect(group!.rows[0]).toEqual({
      id: "fill:employment:0",
      label: "Halden Cartography",
      value: "Location: London · End date: 2024-01",
      full: "Location: London\nEnd date: 2024-01",
      note: "Kept as saved: Description (the file differs).",
      tag: "fill in",
    });
    expect(importSummary("json-resume", [...items, fill], [])).toBe("From a JSON Resume: 5 to add · 2 to change · 1 to fill in.");
  });

  it("counts the ticked rows on the button", () => {
    expect(importButtonText(0)).toBe("Nothing selected");
    expect(importButtonText(1)).toBe("Import 1 item");
    expect(importButtonText(7)).toBe("Import 7 items");
  });

  it("summarizes where the file came from, what it would do, and what it leaves out", () => {
    expect(importSummary("vcard", items, [])).toBe("From a vCard: 5 to add · 2 to change.");
    expect(importSummary("json-resume", items.slice(0, 1), [])).toBe("From a JSON Resume: 1 to add.");
    expect(importSummary("backup", items, [{ fileName: "huge.pdf", reason: "too-large" }])).toBe(
      "From an Offline Autofill backup: 5 to add · 2 to change. Left out: huge.pdf (over 10 MB).",
    );
    expect(refusedText([])).toBeNull();
    expect(refusedText([{ fileName: "a.pdf", reason: "damaged" }, { fileName: "b.pdf", reason: "too-large" }])).toBe("Left out: a.pdf (damaged), b.pdf (over 10 MB).");
    expect(nothingToImportText([])).toBe("Nothing new to import: your profile already holds everything in this file.");
    expect(nothingToImportText([{ fileName: "a.pdf", reason: "damaged" }])).toBe(
      "Nothing new to import: your profile already holds everything else in this file. Left out: a.pdf (damaged).",
    );
  });

  it("lists values left out for their length with the documents", () => {
    expect(refusedText([{ fileName: "a.pdf", reason: "damaged" }], ["First name", "Employment: Description"])).toBe(
      "Left out: a.pdf (damaged), First name (too long), Employment: Description (too long).",
    );
    expect(importSummary("vcard", items.slice(0, 1), [], ["Website"])).toBe("From a vCard: 1 to add. Left out: Website (too long).");
    expect(nothingToImportText([], ["Website"])).toBe("Nothing new to import: your profile already holds everything else in this file. Left out: Website (too long).");
  });

  it("says an empty file holds nothing, rather than that the profile already holds it all", () => {
    expect(nothingToImportText([], [], true)).toBe(EMPTY_IMPORT);
    expect(EMPTY_IMPORT).toBe("This file holds nothing to import: no profile details, saved answers, or documents.");
  });

  it("says what an import did, as the background counted it", () => {
    expect(importedText({ added: 3, changed: 1, skipped: 0, documents: 0 })).toBe("Imported 4 items.");
    expect(importedText({ added: 1, changed: 0, skipped: 0, documents: 2 })).toBe("Imported 1 item and 2 documents.");
  });

  it("says what landed after an import, then what went wrong after the profile was written", () => {
    const outcome = { added: 2, changed: 0, skipped: 0, documents: 0 };
    expect(appliedStatus({ outcome })).toEqual({ text: "Imported 2 items.", tone: "ok" });
    expect(appliedStatus({ outcome, error: "Couldn’t store the documents: quota exceeded" })).toEqual({
      text: "Imported 2 items. Couldn’t store the documents: quota exceeded",
      tone: "error",
    });
    expect(appliedStatus({ outcome, lockedAfterProfile: true })).toEqual({ text: "Imported 2 items. Then the extension locked: unlock to see your profile.", tone: "error" });
    // With documents chosen, the background's own sentence says what to do.
    expect(appliedStatus({ outcome, lockedAfterProfile: true, error: "The documents weren’t stored, because the extension locked. Unlock and import them again." }).text).toBe(
      "Imported 2 items. The documents weren’t stored, because the extension locked. Unlock and import them again.",
    );
    expect(importedText({ added: 0, changed: 0, skipped: 0, documents: 1 })).toBe("Imported 1 document.");
    expect(importedText({ added: 0, changed: 0, skipped: 2, documents: 0 })).toBe("Nothing was imported. 2 items had changed since the review or were already there, and were left alone.");
    expect(importedText({ added: 2, changed: 0, skipped: 1, documents: 0 })).toBe("Imported 2 items. 1 item had changed since the review or was already there, and was left alone.");
  });
});
