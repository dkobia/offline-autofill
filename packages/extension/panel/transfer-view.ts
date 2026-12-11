// Pure view-model for backing up and importing the profile: the export
// form (what it offers, the warning an unprotected file gets, the
// passphrase checks), the import review (rows grouped by section, tagged
// add, change, or fill in, the button's count), and every sentence either says,
// with where each error goes. No DOM, so each decision is unit tested;
// main.ts renders and wires.

import {
  MAX_BACKUP_BYTES,
  PROFILE_SECTIONS,
  documentKindSpec,
  fieldSpec,
  importItemSection,
  sectionSpec,
  type ImportErrorCode,
  type ImportItem,
  type ImportOutcome,
  type ImportSource,
  type RefusedDocument,
  type SectionValues,
} from "@offline-autofill/core";
import type { ExportErrorCode, VaultState } from "@offline-autofill/shared";
import { formatSize } from "./documents-view";
import type { Operation } from "./panel-state";
import { passphraseProblem, type FieldProblem } from "./vault-view";

/** What the file input offers; the content decides, so a renamed file still reads. */
export const IMPORT_ACCEPT = ".json,.vcf,application/json,text/vcard,text/x-vcard";

export const EXPORT_INTRO = "Save your profile to a file you keep, to restore it or move it to another browser.";
export const IMPORT_INTRO = "What this file would add or change. Tick what to keep; nothing is saved until you import.";
export const IMPORT_PASSPHRASE_HINT = "This backup is protected. Enter the passphrase it was exported with.";
export const NOTHING_TO_IMPORT = "Nothing new to import: your profile already holds everything in this file.";
const NOTHING_TO_IMPORT_ELSE = "Nothing new to import: your profile already holds everything else in this file.";
export const EMPTY_IMPORT = "This file holds nothing to import: no profile details, saved answers, or documents.";
export const READING_FILE = "Reading the file…";
export const EXPORTING = "Preparing the file…";
export const IMPORTING = "Importing…";

/** Protection is offered on by default when the profile itself is encrypted: a backup should not be the weak copy. */
export function protectByDefault(state: VaultState): boolean {
  return state !== "off";
}

export interface ExportFormView {
  /** The passphrase-twice fields. */
  showPassphrase: boolean;
  /** Said plainly when the file is not protected; null when it is. */
  warning: string | null;
}

export function exportFormView({ protect, includeDocuments }: { protect: boolean; includeDocuments: boolean }): ExportFormView {
  return {
    showPassphrase: protect,
    warning: protect ? null : includeDocuments ? "Anyone with this file can read your profile and documents." : "Anyone with this file can read your profile.",
  };
}

/** What is wrong with the export's passphrase, and in which field, or null; none is asked for an unprotected file. */
export function exportProblem(protect: boolean, passphrase: string, again: string): FieldProblem | null {
  return protect ? passphraseProblem(passphrase, again) : null;
}

/** Where an export failure is shown: a weak passphrase beside its field, anything else on the status line. */
export function exportErrorField(error: ExportErrorCode): "passphrase" | null {
  return error === "weak-passphrase" ? "passphrase" : null;
}

export function exportDoneText(fileName: string, protect: boolean, leftOut = 0): string {
  const saved = protect
    ? `Saved ${fileName}. Importing it needs its passphrase, which isn’t stored anywhere.`
    : `Saved ${fileName}. Keep it somewhere safe: anyone with it can read it.`;
  if (leftOut === 0) {
    return saved;
  }
  return `${saved} ${leftOut === 1 ? "1 document couldn’t be read and was" : `${leftOut} documents couldn’t be read and were`} left out.`;
}

/** Why a picked file is refused before it is read, or null. */
export function importFileProblem(size: number): string | null {
  if (size <= 0) {
    return "That file is empty.";
  }
  if (size > MAX_BACKUP_BYTES) {
    return `That file is too big. Files up to ${MAX_BACKUP_BYTES / 1024 / 1024} MB can be imported.`;
  }
  return null;
}

/**
 * Where an import failure goes: a protected backup without a passphrase
 * asks for one (no error yet), a wrong one is an error beside that field,
 * and anything else ends the import with the reason on the status line.
 */
export function importErrorPlace(error: ImportErrorCode): "ask" | "passphrase" | "status" {
  switch (error) {
    case "needs-passphrase":
      return "ask";
    case "wrong-passphrase":
      return "passphrase";
    case "unrecognized":
    case "too-large":
    case "damaged":
    case "newer-version":
      return "status";
  }
}

/** Why a transfer cannot start while the editor holds unsaved changes. */
export function unsavedText(operation: Extract<Operation, "export" | "read-import" | "apply-import">): string {
  return operation === "export" ? "Save your profile changes first, so the backup includes them." : "Save your profile changes first, so importing doesn’t lose them.";
}

/**
 * Why a picked file was not read: another task was running when it came
 * back from the picker. With the passphrase card open the file stays, and a
 * second Open reads it; without one there is nothing to press, so it goes.
 */
export function busyImportText(kept: boolean): string {
  return kept ? "Another task is still running. Click Open again when it finishes." : "Another task was still running, so the file wasn’t read. Choose it again when that finishes.";
}

const SOURCE_LABELS: Record<ImportSource, string> = {
  backup: "From an Offline Autofill backup",
  "json-resume": "From a JSON Resume",
  vcard: "From a vCard",
};

export type ImportTag = "add" | "change" | "fill in";

export interface ImportRow {
  id: string;
  /** The field, the entry's first value, the question, or the file name. */
  label: string;
  /** What would be stored, on one line. */
  value: string;
  /** The whole value, for the row's title, where one line cuts it. */
  full: string;
  /** What is stored now, struck through on the line above the new value; only for a change. */
  current?: string;
  /** A quiet line beneath the value: the fields a fill-in leaves alone. */
  note?: string;
  tag: ImportTag;
}

export interface ImportGroup {
  id: string;
  label: string;
  rows: ImportRow[];
}

/** The first field that names an entry, and its other values in the editor's order. */
const ENTRY_NAME: Record<"address" | "education" | "employment", string> = {
  address: "line1",
  education: "institution",
  employment: "employer",
};

function entryRow(section: "address" | "education" | "employment", values: SectionValues): { label: string; value: string; full: string } {
  const fields = sectionSpec(section).fields.map((field) => field.id).filter((field) => values[field] !== undefined);
  const named = values[ENTRY_NAME[section]] !== undefined ? ENTRY_NAME[section] : fields[0]!;
  const rest = fields.filter((field) => field !== named);
  const short = rest.filter((field) => field !== "description").map((field) => values[field]!);
  return {
    label: values[named]!,
    value: short.join(" · ") || oneLine(values.description ?? ""),
    full: rest.map((field) => values[field]!).join("\n"),
  };
}

/**
 * Several lines on one, the breaks as spaces: a change to an answer's later
 * lines must show, and its first line alone would read as no change at all.
 */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, " ");
}

/**
 * A fill-in: named by the stored entry it completes, its value the fields
 * it adds, each with its label, since only some of the entry's fields show.
 */
function fillRow(item: Extract<ImportItem, { kind: "fill" }>): ImportRow {
  const spec = sectionSpec(item.section);
  const fields = spec.fields.filter((field) => item.values[field.id] !== undefined);
  const row: ImportRow = {
    id: item.id,
    label: item.match[ENTRY_NAME[item.section]] ?? Object.values(item.match)[0] ?? spec.label,
    value: fields.map((field) => `${field.label}: ${oneLine(item.values[field.id]!)}`).join(" · "),
    full: fields.map((field) => `${field.label}: ${item.values[field.id]!}`).join("\n"),
    tag: "fill in",
  };
  const differing = spec.fields.filter((field) => item.differing?.includes(field.id)).map((field) => field.label);
  if (differing.length > 0) {
    row.note = `Kept as saved: ${differing.join(", ")} (the file differs).`;
  }
  return row;
}

function rowOf(item: ImportItem): ImportRow {
  const tag: ImportTag = "current" in item && item.current !== undefined ? "change" : "add";
  switch (item.kind) {
    case "field": {
      const row: ImportRow = { id: item.id, label: fieldSpec(item.key).label, value: item.value, full: item.value, tag };
      if (item.current !== undefined) row.current = item.current;
      return row;
    }
    case "entry":
      return { id: item.id, ...entryRow(item.section, item.values), tag };
    case "fill":
      return fillRow(item);
    case "answer": {
      const row: ImportRow = { id: item.id, label: item.question, value: oneLine(item.answer), full: item.answer, tag };
      if (item.current !== undefined) row.current = oneLine(item.current);
      return row;
    }
    case "document": {
      const facts = `${documentKindSpec(item.document.kind).label} · ${formatSize(item.document.size)}`;
      return { id: item.id, label: item.document.fileName, value: facts, full: facts, tag };
    }
  }
}

/** The review: rows grouped by section in the editor's order, then saved answers, then documents. Empty groups are left out. */
export function importGroups(items: readonly ImportItem[]): ImportGroup[] {
  const order: { id: string; label: string }[] = [
    ...PROFILE_SECTIONS.map((section) => ({ id: section.id as string, label: section.label as string })),
    { id: "answers", label: "Saved answers" },
    { id: "documents", label: "Documents" },
  ];
  return order
    .map(({ id, label }) => ({ id, label, rows: items.filter((item) => importItemSection(item) === id).map(rowOf) }))
    .filter((group) => group.rows.length > 0);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function importButtonText(count: number): string {
  return count === 0 ? "Nothing selected" : `Import ${plural(count, "item")}`;
}

/**
 * What a file held that is left out, and why, or null when nothing was: a
 * backup's documents (too large or damaged), then values over the import's
 * length caps.
 */
export function refusedText(refused: readonly RefusedDocument[], tooLong: readonly string[] = []): string | null {
  const parts = [
    ...refused.map(({ fileName, reason }) => `${fileName} (${reason === "too-large" ? "over 10 MB" : "damaged"})`),
    ...tooLong.map((label) => `${label} (too long)`),
  ];
  return parts.length === 0 ? null : `Left out: ${parts.join(", ")}.`;
}

/** The status line while the review shows: where it came from, what it would do, and what it leaves out. */
export function importSummary(source: ImportSource, items: readonly ImportItem[], refused: readonly RefusedDocument[], tooLong: readonly string[] = []): string {
  const changes = items.filter((item) => "current" in item && item.current !== undefined).length;
  const fills = items.filter((item) => item.kind === "fill").length;
  const parts = [`${items.length - changes - fills} to add`];
  if (changes > 0) {
    parts.push(`${changes} to change`);
  }
  if (fills > 0) {
    parts.push(`${fills} to fill in`);
  }
  const left = refusedText(refused, tooLong);
  return `${SOURCE_LABELS[source]}: ${parts.join(" · ")}.${left ? ` ${left}` : ""}`;
}

/**
 * The status line when there is nothing to review: a file that held nothing
 * the profile keeps says so, rather than claim the profile holds it all.
 */
export function nothingToImportText(refused: readonly RefusedDocument[], tooLong: readonly string[] = [], empty = false): string {
  const left = refusedText(refused, tooLong);
  if (empty) {
    return EMPTY_IMPORT;
  }
  return left ? `${NOTHING_TO_IMPORT_ELSE} ${left}` : NOTHING_TO_IMPORT;
}

/**
 * The status line after an import the background answered `ok`: what was
 * imported, then anything that went wrong after the profile was written (the
 * documents not stored, or the extension locking between the two).
 */
export function appliedStatus(applied: {
  outcome: ImportOutcome & { documents: number };
  error?: string;
  lockedAfterProfile?: true;
}): { text: string; tone: "ok" | "error" } {
  const done = importedText(applied.outcome);
  if (applied.error) {
    return { text: `${done} ${applied.error}`, tone: "error" };
  }
  if (applied.lockedAfterProfile) {
    // The profile part landed; the unlock shows it.
    return { text: `${done} Then the extension locked: unlock to see your profile.`, tone: "error" };
  }
  return { text: done, tone: "ok" };
}

/** After an import: what changed, as the background counted it. */
export function importedText(outcome: ImportOutcome & { documents: number }): string {
  const items = outcome.added + outcome.changed;
  const parts: string[] = [];
  if (items > 0) {
    parts.push(plural(items, "item"));
  }
  if (outcome.documents > 0) {
    parts.push(plural(outcome.documents, "document"));
  }
  const done = parts.length > 0 ? `Imported ${parts.join(" and ")}.` : "Nothing was imported.";
  if (outcome.skipped === 0) {
    return done;
  }
  return `${done} ${plural(outcome.skipped, "item")} had changed since the review or ${outcome.skipped === 1 ? "was" : "were"} already there, and ${outcome.skipped === 1 ? "was" : "were"} left alone.`;
}
