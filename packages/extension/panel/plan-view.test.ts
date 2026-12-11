import type { AssignChoice, FillPlan } from "@offline-autofill/core";
import { describe, expect, it } from "vitest";
import {
  assignedText,
  choiceGroups,
  choiceValue,
  fillButtonText,
  fillSummary,
  modelErrorText,
  nothingFitsText,
  parseChoiceValue,
  entrySwitch,
  highlightNeeded,
  isEdited,
  planRows,
  rowTag,
  scanSummary,
  shownValue,
  skipText,
  withAssigned, NOTHING_TO_FILL
} from "./plan-view";

const plan: FillPlan = {
  assignments: [
    { ref: "#a", key: "identity.firstName", entry: 0, value: "Ada", display: "Ada", source: "heuristic", confidence: 0.95, label: "First name" },
    {
      ref: "#b",
      key: "address.region",
      entry: 0,
      value: "CA",
      display: "California",
      source: "heuristic",
      confidence: 0.7,
      editor: { kind: "choice", options: [{ value: "CA", label: "California" }, { value: "NY", label: "New York" }] },
      entries: [
        { entry: 0, label: "Address 1", value: "CA", display: "California" },
        { entry: 1, label: "Address 2", value: "NY", display: "New York" },
      ],
    },
    { ref: "#c", key: "employment.description", entry: 0, value: "x", display: "x", source: "model", confidence: 0.6, label: "Duties", editor: { kind: "multiline" } },
  ],
  attachments: [
    {
      ref: "#cv",
      kind: "resume",
      documentId: "new",
      fileName: "cv-2026.pdf",
      choices: [
        { documentId: "new", fileName: "cv-2026.pdf", description: "Tailored", kind: "resume" },
        { documentId: "old", fileName: "cv-2024.pdf", description: "", kind: "resume" },
      ],
      source: "heuristic",
      confidence: 0.9,
      label: "Resume/CV",
    },
  ],
  skipped: [],
};

describe("planRows", () => {
  it("shows labels, display values, and a tag for weak or model mappings, then the attachments with their choices", () => {
    expect(planRows(plan)).toEqual([
      { ref: "#a", label: "First name", value: "Ada", source: "heuristic", tag: "", edit: { value: "Ada", editor: { kind: "text", type: "text" }, section: "identity", entry: 0, entries: [] } },
      {
        ref: "#b",
        label: "address.region",
        value: "California",
        source: "heuristic",
        tag: "guess",
        edit: {
          value: "CA",
          editor: { kind: "choice", options: [{ value: "CA", label: "California" }, { value: "NY", label: "New York" }] },
          section: "address",
          entry: 0,
          entries: [
            { entry: 0, label: "Address 1 · California", value: "CA" },
            { entry: 1, label: "Address 2 · New York", value: "NY" },
          ],
        },
      },
      { ref: "#c", label: "Duties", value: "x", source: "model", tag: "model", edit: { value: "x", editor: { kind: "multiline" }, section: "employment", entry: 0, entries: [] } },
      {
        ref: "#cv",
        label: "Resume/CV",
        value: "cv-2026.pdf",
        source: "heuristic",
        tag: "",
        file: {
          documentId: "new",
          choices: [
            { documentId: "new", label: "cv-2026.pdf · Tailored" },
            { documentId: "old", label: "cv-2024.pdf" },
          ],
        },
      },
    ]);
  });

  it("tags an edited row and reads a written value as the user sees it", () => {
    expect(rowTag("model", true)).toBe("edited");
    expect(rowTag("model", false)).toBe("model");
    const editor = { kind: "choice" as const, options: [{ value: "CA", label: "California" }] };
    expect(shownValue(editor, "CA")).toBe("California");
    expect(shownValue(editor, "TX")).toBe("TX");
    expect(shownValue({ kind: "text", type: "text" }, "Ada")).toBe("Ada");
    expect(shownValue(undefined, "Ada")).toBe("Ada");
  });

  it("switches a section's rows on the same entry together, and unticks one the new entry cannot fill", () => {
    const rows = [
      { ref: "#city", section: "address", block: 0, entries: [0, 1], edited: false },
      { ref: "#street", section: "address", block: 0, entries: [0, 1], edited: false },
      { ref: "#zip", section: "address", block: 0, entries: [0], edited: false },
      { ref: "#mail-city", section: "address", block: 1, entries: [0, 1], edited: false },
      { ref: "#employer", section: "employment", block: 0, entries: [0, 1], edited: false },
    ];
    expect(entrySwitch(rows, "#city", 1)).toEqual({ switched: ["#street"], unticked: ["#zip"] });
    // Back to the first entry: the row it unticked can fill again, so it switches (and is ticked) with the rest.
    expect(entrySwitch(rows, "#city", 0)).toEqual({ switched: ["#street", "#zip"], unticked: [] });
    expect(entrySwitch(rows, "#nothing", 1)).toEqual({ switched: [], unticked: [] });
  });

  it("keeps a form's blocks apart, so two jobs can trade places", () => {
    const rows = [
      { ref: "#employer-a", section: "employment", block: 0, entries: [0, 1], edited: false },
      { ref: "#title-a", section: "employment", block: 0, entries: [0, 1], edited: false },
      { ref: "#employer-b", section: "employment", block: 1, entries: [0, 1], edited: false },
      { ref: "#title-b", section: "employment", block: 1, entries: [0, 1], edited: false },
    ];
    // Both blocks on the second job for a moment: the next switch still moves only its own block.
    expect(entrySwitch(rows, "#employer-a", 1)).toEqual({ switched: ["#title-a"], unticked: [] });
    expect(entrySwitch(rows, "#employer-b", 0)).toEqual({ switched: ["#title-b"], unticked: [] });
    // A value the user typed stays theirs.
    const typed = rows.map((row) => (row.ref === "#title-a" ? { ...row, edited: true } : row));
    expect(entrySwitch(typed, "#employer-a", 1)).toEqual({ switched: [], unticked: [] });
  });

  it("says there was nothing to fill rather than an empty sentence", () => {
    expect(fillSummary({ filled: [], failed: [] })).toBe(NOTHING_TO_FILL);
  });

  it("outlines a row again only when it changes, or now wants scrolling", () => {
    const shown = { tabId: 7, ref: "#a", scrolled: false };
    expect(highlightNeeded(null, 7, "#a", false)).toBe(true);
    expect(highlightNeeded(shown, 7, "#a", false)).toBe(false);
    expect(highlightNeeded(shown, 7, "#a", true)).toBe(true);
    expect(highlightNeeded({ ...shown, scrolled: true }, 7, "#a", true)).toBe(false);
    expect(highlightNeeded(shown, 7, "#b", false)).toBe(true);
    expect(highlightNeeded(shown, 8, "#a", false)).toBe(true);
    expect(isEdited("Ada", "Ada")).toBe(false);
    expect(isEdited("Augusta", "Ada")).toBe(true);
  });

  it("names skips for uploads", () => {
    expect(skipText("no-document")).toBe("no document of that kind");
    expect(skipText("not-accepted")).toBe("file type not accepted");
  });
});

describe("summaries", () => {
  it("counts fields, unrecognized, and blocked", () => {
    expect(
      scanSummary({ ok: true, tabId: 1, plan, fieldCount: 5, uploadCount: 2, unmapped: [{ ref: "#u", label: "Pronouns", choices: [] }], blockedCount: 2, usedModel: true, order: [] }),
    ).toBe("3 of 5 fields ready to fill · 1 of 2 files to attach · 1 not recognized · 2 never filled");
    expect(scanSummary({ ok: true, tabId: 1, plan, fieldCount: 1, uploadCount: 0, unmapped: [], blockedCount: 0, usedModel: false, order: [] })).toBe(
      "3 of 1 field ready to fill",
    );
  });

  it("describes fill outcomes, counting files apart from fields", () => {
    const files = new Set(["f"]);
    expect(fillSummary({ filled: ["a"], failed: [] })).toBe("Filled 1 field.");
    expect(fillSummary({ filled: ["a", "b", "f"], failed: [] }, files)).toBe("Filled 2 fields and attached 1 file.");
    expect(fillSummary({ filled: ["f"], failed: [] }, files)).toBe("Attached 1 file.");
    expect(fillSummary({ filled: [], failed: [{ ref: "a", reason: "unresolvable" }] })).toBe("Couldn’t fill 1 field. The page may have changed; scan again.");
    expect(fillSummary({ filled: [], failed: [{ ref: "f", reason: "unsupported" }] }, files)).toBe("Couldn’t attach 1 file. The page may have changed; scan again.");
    expect(fillSummary({ filled: [], failed: [{ ref: "a", reason: "unresolvable" }, { ref: "f", reason: "unsupported" }] }, files)).toContain(
      "Couldn’t fill 1 field or attach 1 file.",
    );
    expect(fillSummary({ filled: ["a", "b"], failed: [{ ref: "c", reason: "readback-mismatch" }] })).toBe("Filled 2 fields, 1 couldn’t be written.");
    expect(fillSummary({ filled: ["a", "f"], failed: [{ ref: "c", reason: "readback-mismatch" }] }, files)).toBe(
      "Filled 1 field and attached 1 file, 1 couldn’t be written.",
    );
    expect(fillButtonText(0)).toBe("Nothing selected");
    expect(fillButtonText(0, 0, 2)).toBe("Nothing to fill");
    expect(fillButtonText(1, 0, 2)).toBe("Fill 1 field");
    expect(fillButtonText(3)).toBe("Fill 3 fields");
    expect(fillButtonText(0, 1)).toBe("Attach 1 file");
    expect(fillButtonText(2, 1)).toBe("Fill 2 fields, attach 1 file");
  });

  it("has copy for every skip reason and model error", () => {
    for (const reason of ["no-value", "already-filled", "no-option-match", "unsupported-type", "unknown-field"] as const) {
      expect(skipText(reason)).not.toBe("");
    }
    expect(modelErrorText({ code: "origin-forbidden", message: "" })).toContain("blocks this extension");
    expect(modelErrorText({ code: "unauthorized", message: "Invalid API key" })).toContain("API key");
    expect(modelErrorText({ code: "engine-error", message: "oom" })).toContain("oom");
    expect(modelErrorText({ code: "model-unavailable", message: "Chrome is still downloading its built-in model" })).toBe(
      "Chrome is still downloading its built-in model, so only the built-in rules were used.",
    );
  });
});

describe("assigning a field by hand", () => {
  const choices: AssignChoice[] = [
    { key: "identity.lastName", entry: 0, label: "Last name", group: "Identity" },
    { key: "address.city", entry: 0, label: "City", group: "Address 1" },
    { key: "address.city", entry: 1, label: "City", group: "Address 2" },
    { key: "identity.firstName", entry: 0, label: "First name", group: "Identity" },
  ];

  it("groups the choices in the order given and encodes key and entry", () => {
    expect(choiceGroups(choices)).toEqual([
      { group: "Identity", options: [{ value: "identity.lastName@0", label: "Last name" }, { value: "identity.firstName@0", label: "First name" }] },
      { group: "Address 1", options: [{ value: "address.city@0", label: "City" }] },
      { group: "Address 2", options: [{ value: "address.city@1", label: "City" }] },
    ]);
  });

  it("reads an option's value back, and nothing from the placeholder", () => {
    expect(parseChoiceValue(choiceValue({ key: "answer.k3x@a" as const, entry: 0 }))).toEqual({ key: "answer.k3x@a", entry: 0 });
    expect(parseChoiceValue("address.city@1")).toEqual({ key: "address.city", entry: 1 });
    expect(parseChoiceValue("")).toBeUndefined();
    expect(parseChoiceValue("address.city@-1")).toBeUndefined();
    expect(parseChoiceValue("address.city")).toBeUndefined();
  });

  const base = {
    ok: true as const,
    tabId: 1,
    plan,
    fieldCount: 5,
    uploadCount: 0,
    unmapped: [{ ref: "#p", label: "Pronouns", choices }],
    blockedCount: 0,
    usedModel: false,
    order: [] as string[],
  };

  it("moves an assigned field from not recognized into the plan", () => {
    const assignment = { ref: "#p", key: "identity.lastName" as const, entry: 0, value: "Lovelace", display: "Lovelace", source: "user" as const, confidence: 1, label: "Pronouns" };
    const next = withAssigned(base, "#p", { assignments: [assignment], attachments: [], skipped: [] });
    expect(next.unmapped).toEqual([]);
    expect(next.plan.assignments.at(-1)).toEqual(assignment);
    expect(planRows(next.plan).find((row) => row.ref === "#p")?.tag).toBe("you");
  });

  it("puts an assigned field at its place on the page, not at the end", () => {
    const refs = plan.assignments.map((row) => row.ref);
    const ordered = { ...base, order: [refs[0]!, "#p", ...refs.slice(1)] };
    const assignment = { ref: "#p", key: "identity.lastName" as const, entry: 0, value: "Lovelace", display: "Lovelace", source: "user" as const, confidence: 1, label: "Pronouns" };
    const next = withAssigned(ordered, "#p", { assignments: [assignment], attachments: [], skipped: [] });
    expect(next.plan.assignments.map((row) => row.ref)).toEqual([refs[0], "#p", ...refs.slice(1)]);
  });

  it("puts an assigned upload at its place among the attachments", () => {
    const att = (ref: string) => ({ ref, kind: "resume" as const, documentId: "d", fileName: `${ref}.pdf`, source: "heuristic" as const, confidence: 1, choices: [] });
    const scan = { ...base, plan: { ...plan, attachments: [att("#u1"), att("#u3")] }, order: ["#u1", "#u2", "#u3"] };
    const next = withAssigned(scan, "#u2", { assignments: [], attachments: [{ ...att("#u2"), source: "user" as const }], skipped: [] });
    expect(next.plan.attachments.map((row) => row.ref)).toEqual(["#u1", "#u2", "#u3"]);
  });

  it("leaves the scan as it was when the plan could not use the choice", () => {
    const skipped = { assignments: [], attachments: [], skipped: [{ ref: "#p", key: "identity.lastName" as const, reason: "no-option-match" as const }] };
    expect(withAssigned(base, "#p", skipped)).toBe(base);
    expect(assignedText({ ok: true, plan: skipped, remembered: false }, "Pronouns", base)).toBe("“Pronouns” can’t take that: no matching option.");
    expect(assignedText({ ok: true, plan: { ...skipped, skipped: [{ ...skipped.skipped[0]!, reason: "already-filled" }] }, remembered: false }, "A".repeat(60), base)).toBe(
      `“${"A".repeat(31)}…” can’t take that: already has a value.`,
    );
  });

  it("says what happened", () => {
    const assignment = { ref: "#p", key: "identity.lastName" as const, entry: 0, value: "L", display: "L", source: "user" as const, confidence: 1 };
    const added = { assignments: [assignment], attachments: [], skipped: [] };
    const next = withAssigned(base, "#p", added);
    expect(assignedText({ ok: true, plan: added, remembered: true }, "Pronouns", next)).toBe(`${scanSummary(next)} · remembered for this site`);
    expect(assignedText({ ok: true, plan: added, remembered: false }, "Pronouns", next)).toBe(scanSummary(next));
    expect(nothingFitsText(true)).toContain("Documents");
    expect(nothingFitsText(false)).toBe("nothing in your profile fits");
    expect(assignedText({ ok: false, error: "scan-expired", message: "Scan the page again to assign this field." }, "Pronouns", base)).toBe(
      "Scan the page again to assign this field.",
    );
  });
});

