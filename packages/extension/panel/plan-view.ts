// Pure view-model for the fill view: a scan response in, rows and sentences
// out. No DOM, so the copy for every scan outcome is unit tested.

import type { FillOutcome, FillPlan } from "@offline-autofill/core";
import type { Assignment, Attachment, AttachmentChoice, EntryChoice, MappingSource, SkipReason, ValueEditor } from "@offline-autofill/core";
import type { AssignChoice, AssignFieldResponse, EngineErrorCode, ScanResponse } from "@offline-autofill/shared";

/** One stored document the user may attach to an upload row. */
export interface FileChoice {
  documentId: string;
  label: string;
}

export interface PlanRow {
  ref: string;
  label: string;
  value: string;
  source: MappingSource;
  /** Shown as a tag; empty for the confident heuristic case. */
  tag: string;
  /** Present for an upload: the planned document and every alternative the field accepts (the planned one first). */
  file?: { documentId: string; choices: FileChoice[] };
  /** Present for a value: what the control will receive, how it may be edited, and the other entries that fill it. */
  edit?: { value: string; editor: ValueEditor; section: string; entry: number; entries: EntryOption[] };
}

/** One entry of a repeating section the user may fill a field from instead. */
export interface EntryOption {
  entry: number;
  /** "Employment 2 · Babbage & Co": the entry, then what it fills. */
  label: string;
  value: string;
}

/** What the page outlines now: the row's ref, on which tab, and whether it was scrolled to. */
export interface Highlighted {
  tabId: number;
  ref: string;
  scrolled: boolean;
}

/**
 * Whether a row's pointer or focus needs a new outline: not for the row
 * already outlined, unless it now asks to scroll and was not scrolled to.
 */
export function highlightNeeded(current: Highlighted | null, tabId: number, ref: string, scroll: boolean): boolean {
  return !current || current.tabId !== tabId || current.ref !== ref || (scroll && !current.scrolled);
}

/** Whether a row's value differs from what the plan (or the entry the user picked) puts there. */
export function isEdited(value: string, planned: string): boolean {
  return value !== planned;
}

/** The tag a row shows: "edited" once the user changed its value, its source otherwise. */
export function rowTag(tag: string, edited: boolean): string {
  return edited ? "edited" : tag;
}

/** What a written value reads as: a dropdown's option label, else the value itself. */
export function shownValue(editor: ValueEditor | undefined, value: string): string {
  if (editor?.kind === "choice") {
    return editor.options.find((option) => option.value === value)?.label || value;
  }
  return value;
}

/**
 * A review row as an entry switch sees it: its section, its block (the
 * entry the plan gave it, which never changes, so a form's second address
 * block stays apart however the user switches), and the entries that can
 * fill it.
 */
export interface EntryRow {
  ref: string;
  section: string;
  block: number;
  entries: readonly number[];
  /** The user typed its value: it is theirs now, not an entry's. */
  edited: boolean;
}

/**
 * What switching one row to another entry does to the rest of its block,
 * so an address or a job is never mixed: the block's rows the new entry
 * can fill switch with it (and are ticked again if an earlier switch
 * unticked them), and one it cannot fill is unticked rather than left
 * filling from another entry. Other blocks of the section stay as they
 * are, and so does a row the user typed a value into.
 */
export function entrySwitch(rows: readonly EntryRow[], ref: string, to: number): { switched: string[]; unticked: string[] } {
  const row = rows.find((candidate) => candidate.ref === ref);
  const switched: string[] = [];
  const unticked: string[] = [];
  if (!row) {
    return { switched, unticked };
  }
  for (const other of rows) {
    if (other.ref === ref || other.edited || other.section !== row.section || other.block !== row.block) {
      continue;
    }
    (other.entries.includes(to) ? switched : unticked).push(other.ref);
  }
  return { switched, unticked };
}

function entryOption(choice: EntryChoice): EntryOption {
  return { entry: choice.entry, label: `${choice.label} · ${choice.display}`, value: choice.value };
}

/** Assignments first, in the form's order, then the attachments (uploads sit at the end of most forms anyway). */
export function planRows(plan: FillPlan): PlanRow[] {
  const values = plan.assignments.map(
    (assignment): PlanRow => ({
      ref: assignment.ref,
      label: assignment.label ?? assignment.key,
      value: assignment.display,
      source: assignment.source,
      tag: tagFor(assignment),
      edit: {
        value: assignment.value,
        editor: assignment.editor ?? { kind: "text", type: "text" },
        section: assignment.key.slice(0, assignment.key.indexOf(".")),
        entry: assignment.entry,
        entries: (assignment.entries ?? []).map(entryOption),
      },
    }),
  );
  const files = plan.attachments.map(
    (attachment): PlanRow => ({
      ref: attachment.ref,
      label: attachment.label ?? attachment.kind,
      value: attachment.fileName,
      source: attachment.source,
      tag: tagFor(attachment),
      file: { documentId: attachment.documentId, choices: attachment.choices.map(choiceOf) },
    }),
  );
  return [...values, ...files];
}

/** The file name, with the user's description after it when there is one, so two resumes can be told apart. */
export function choiceOf(choice: AttachmentChoice): FileChoice {
  return { documentId: choice.documentId, label: choice.description ? `${choice.fileName} · ${choice.description}` : choice.fileName };
}

function tagFor(assignment: Pick<Assignment | Attachment, "source" | "confidence">): string {
  if (assignment.source === "model") {
    return "model";
  }
  if (assignment.source === "user") {
    return "you";
  }
  return assignment.confidence < 0.8 ? "guess" : "";
}

export function skipText(reason: SkipReason): string {
  switch (reason) {
    case "no-value":
      return "nothing in your profile";
    case "already-filled":
      return "already has a value";
    case "no-option-match":
      return "no matching option";
    case "unsupported-type":
      return "checkbox";
    case "unknown-field":
      return "field disappeared";
    case "no-document":
      return "no document of that kind";
    case "not-accepted":
      return "file type not accepted";
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The run-status line after a scan. */
export function scanSummary(scan: Extract<ScanResponse, { ok: true }>): string {
  const parts = [`${scan.plan.assignments.length} of ${plural(scan.fieldCount, "field")} ready to fill`];
  if (scan.uploadCount > 0) {
    parts.push(`${scan.plan.attachments.length} of ${plural(scan.uploadCount, "file")} to attach`);
  }
  if (scan.unmapped.length > 0) {
    parts.push(`${scan.unmapped.length} not recognized`);
  }
  if (scan.blockedCount > 0) {
    parts.push(`${scan.blockedCount} never filled`);
  }
  return parts.join(" · ");
}

export function scanErrorText(scan: Extract<ScanResponse, { ok: false }>): string {
  return scan.message;
}

export function modelErrorText(error: { code: EngineErrorCode; message: string }): string {
  switch (error.code) {
    case "engine-unreachable":
      return "The local model isn’t reachable, so only the built-in rules were used.";
    case "origin-forbidden":
      return "The local model server blocks this extension (see the status above), so only the built-in rules were used.";
    case "unauthorized":
      return "The local model server wants an API key, or rejected the one in settings (see the status above), so only the built-in rules were used.";
    case "model-missing":
      return "The selected model isn’t available on the server, so only the built-in rules were used.";
    case "model-unavailable":
      return `${error.message}, so only the built-in rules were used.`;
    case "engine-error":
      return `The local model failed (${error.message}), so only the built-in rules were used.`;
  }
}

/** "filled 3 fields and attached 1 file", for whichever of the two happened. */
function didText(fields: number, files: number): string {
  const parts: string[] = [];
  if (fields > 0) {
    parts.push(`filled ${plural(fields, "field")}`);
  }
  if (files > 0) {
    parts.push(`attached ${plural(files, "file")}`);
  }
  return parts.join(" and ");
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When every ticked row was emptied in review: nothing is sent to the page. */
export const NOTHING_TO_FILL = "The ticked rows are empty, so there is nothing to fill.";

/**
 * The run-status line after a fill. `fileRefs` says which refs were
 * attachments, so files are counted as such rather than as fields.
 */
export function fillSummary(outcome: FillOutcome, fileRefs: ReadonlySet<string> = new Set()): string {
  if (outcome.filled.length === 0 && outcome.failed.length === 0) {
    return NOTHING_TO_FILL;
  }
  const filledFiles = outcome.filled.filter((ref) => fileRefs.has(ref)).length;
  const filledFields = outcome.filled.length - filledFiles;
  if (outcome.failed.length === 0) {
    return `${capitalize(didText(filledFields, filledFiles))}.`;
  }
  if (outcome.filled.length === 0) {
    const failedFiles = outcome.failed.filter((f) => fileRefs.has(f.ref)).length;
    const failedFields = outcome.failed.length - failedFiles;
    const what = [failedFields > 0 ? `fill ${plural(failedFields, "field")}` : "", failedFiles > 0 ? `attach ${plural(failedFiles, "file")}` : ""]
      .filter(Boolean)
      .join(" or ");
    return `Couldn’t ${what}. The page may have changed; scan again.`;
  }
  return `${capitalize(didText(filledFields, filledFiles))}, ${outcome.failed.length} couldn’t be written.`;
}

/** `emptied`: ticked rows the user emptied in review, which fill nothing. */
export function fillButtonText(fields: number, files = 0, emptied = 0): string {
  if (fields + files === 0) {
    return emptied > 0 ? "Nothing to fill" : "Nothing selected";
  }
  const parts: string[] = [];
  if (fields > 0) {
    parts.push(`Fill ${plural(fields, "field")}`);
  }
  if (files > 0) {
    parts.push(`${fields > 0 ? "attach" : "Attach"} ${plural(files, "file")}`);
  }
  return parts.join(", ");
}

// ---- Assigning a field nobody could map ----------------------------------------------

/** The picker's first option, which assigns nothing. */
export const ASSIGN_PLACEHOLDER = "Assign…";
/** Said in place of a picker when nothing the user has fits the field, or the upload. */
export function nothingFitsText(upload: boolean): string {
  return upload ? "no stored document fits; add one under Documents" : "nothing in your profile fits";
}

export interface ChoiceGroup {
  group: string;
  options: { value: string; label: string }[];
}

/** One string per choice for an option's value: the key, then its entry. */
export function choiceValue(choice: Pick<AssignChoice, "key" | "entry">): string {
  return `${choice.key}@${choice.entry}`;
}

/** The key and entry an option's value names, or undefined for the placeholder or anything malformed. */
export function parseChoiceValue(value: string): { key: string; entry: number } | undefined {
  const at = value.lastIndexOf("@");
  if (at <= 0) {
    return undefined;
  }
  const entry = Number(value.slice(at + 1));
  return Number.isInteger(entry) && entry >= 0 ? { key: value.slice(0, at), entry } : undefined;
}

/** The choices as optgroups, in the order the background gave them. */
export function choiceGroups(choices: readonly AssignChoice[]): ChoiceGroup[] {
  const groups: ChoiceGroup[] = [];
  for (const choice of choices) {
    let group = groups.find((candidate) => candidate.group === choice.group);
    if (!group) {
      group = { group: choice.group, options: [] };
      groups.push(group);
    }
    group.options.push({ value: choiceValue(choice), label: choice.label });
  }
  return groups;
}

type ScanOk = Extract<ScanResponse, { ok: true }>;

/** Rows sorted by where their ref sits on the page; a ref the order does not know keeps its place at the end. */
function inPageOrder<T extends { ref: string }>(rows: T[], order: readonly string[]): T[] {
  const at = new Map(order.map((ref, index) => [ref, index]));
  const position = (row: T) => at.get(row.ref) ?? Number.MAX_SAFE_INTEGER;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => position(a.row) - position(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * The scan with the user's assignment in it: the field's new row joins the
 * plan and leaves "Not recognized". A choice the plan could not use (no
 * matching option, already filled) leaves the scan as it was, so the user
 * can pick another; the run status says why.
 */
export function withAssigned(scan: ScanOk, ref: string, plan: FillPlan): ScanOk {
  const assignments = plan.assignments.filter((assignment) => assignment.ref === ref);
  const attachments = plan.attachments.filter((attachment) => attachment.ref === ref);
  if (assignments.length === 0 && attachments.length === 0) {
    return scan;
  }
  return {
    ...scan,
    plan: {
      assignments: inPageOrder([...scan.plan.assignments.filter((assignment) => assignment.ref !== ref), ...assignments], scan.order),
      attachments: inPageOrder([...scan.plan.attachments.filter((attachment) => attachment.ref !== ref), ...attachments], scan.order),
      skipped: scan.plan.skipped.filter((skip) => skip.ref !== ref),
    },
    unmapped: scan.unmapped.filter((field) => field.ref !== ref),
  };
}

const MAX_STATUS_LABEL = 32;

function shortLabel(label: string): string {
  return label.length > MAX_STATUS_LABEL ? `${label.slice(0, MAX_STATUS_LABEL - 1)}…` : label;
}

/**
 * The run-status line after an assignment. Added: the scan's counts, which
 * the new row changed, and whether the choice is remembered. Not added: why,
 * with the field named (shortened, so the line stays one or two lines).
 */
export function assignedText(response: AssignFieldResponse, label: string, scan: ScanOk): string {
  if (!response.ok) {
    return response.message;
  }
  const skip = response.plan.skipped[0];
  if (response.plan.assignments.length === 0 && response.plan.attachments.length === 0) {
    return `“${shortLabel(label)}” can’t take that${skip ? `: ${skipText(skip.reason)}` : ""}.`;
  }
  return `${scanSummary(scan)}${response.remembered ? " · remembered for this site" : ""}`;
}
