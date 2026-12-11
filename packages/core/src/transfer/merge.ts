// What an import would change, item by item, for the user to tick, and the
// profile with the ticked items merged in. Like Save answers: rules
// propose, the user disposes, and nothing is written until they confirm.
//
// A merge never overwrites what it did not show: a single field is added
// when the profile has none, or changed when the user ticks a change shown
// with both values; a repeating entry (an address, a school, a job) is only
// added when no entry already holds all it says and none is the same entry
// (the same job, school, or address, told by its identity fields); one that
// is the same entry fills in only the fields the stored one lacks, never
// overwriting one it holds; a saved
// answer is added, or its answer changed, by question; a document is added
// unless the same file (name, size, and bytes) is already stored. A choice
// that no longer holds when it is applied (the field filled in or edited
// since the review) is skipped and counted, never forced.

import { foldValue } from "../fill/execute";
import { cleanQuestion, foldQuestion, newAnswerId, type SavedAnswer } from "../profile/answers";
import { PROFILE_SECTIONS, fieldSpec, isProfileKey, sectionSpec, splitKey, type ProfileKey, type SectionId } from "../profile/keys";
import { normalizeProfile, resolveValue, type Profile, type SectionValues } from "../profile/schema";
import type { BackupDocument } from "./backup";

export type RepeatingSectionId = "address" | "education" | "employment";

/** One thing an import would do; `id` names it within its proposal. */
export type ImportItem =
  /** A single section's field: added when the profile has none (`current` absent), else changed from `current`. */
  | { id: string; kind: "field"; key: ProfileKey; value: string; current?: string }
  /** A new entry of a repeating section. */
  | { id: string; kind: "entry"; section: RepeatingSectionId; values: SectionValues }
  /**
   * Fields a stored entry lacks, from the same entry in the file (told by
   * `sharedIdentity`): `match` is the stored entry's values for the identity
   * fields that matched, to find it again; `differing` names the fields both
   * hold with other values, which are left alone.
   */
  | { id: string; kind: "fill"; section: RepeatingSectionId; match: SectionValues; values: SectionValues; differing?: string[] }
  /** A saved answer: added, or its answer changed from `current`. */
  | { id: string; kind: "answer"; question: string; answer: string; multiline?: true; current?: string }
  /** A document from a backup, with its bytes. */
  | { id: string; kind: "document"; document: BackupDocument };

/** What an import did: items added, items changed, and choices that no longer held. Documents are the background's to count. */
export interface ImportOutcome {
  added: number;
  changed: number;
  skipped: number;
}

/** A stored document as the duplicate check needs it: its name, its size, and its bytes. */
export interface DocumentBytes {
  fileName: string;
  size: number;
  data: string;
}

/** Whether two documents are the same file: the same name, size, and bytes. */
export function sameDocument(a: DocumentBytes, b: DocumentBytes): boolean {
  return a.fileName === b.fileName && a.size === b.size && a.data === b.data;
}

/** Whether an entry already holds everything another says (folded: case, spacing, and punctuation aside). */
function covers(existing: SectionValues, incoming: SectionValues): boolean {
  return Object.entries(incoming).every(([field, value]) => existing[field] !== undefined && foldValue(existing[field]!) === foldValue(value));
}

/** Fields that, all present on both entries and equal, make them the same entry. */
interface IdentitySet {
  fields: readonly string[];
  /** The set holds only when neither entry has this field. */
  absentOnBoth?: string;
}

/**
 * What tells an entry apart from another of its section, most telling
 * first. The first set both entries hold decides: equal, they are the same
 * entry; different, they are not (two jobs at one employer with different
 * starts stay two). A later set is consulted only when one side lacks a
 * field of an earlier one, so a stored address without a postal code still
 * matches the same street and city with one.
 *
 * - An address: street and postal code, else street and city.
 * - A school: institution, degree, and start; else institution and degree;
 *   else institution and field of study.
 * - A job: employer, title, and start; else employer and title, but only
 *   when neither has a start, since a job with a start and one without may
 *   be two stints in the same role.
 */
const IDENTITY: Record<RepeatingSectionId, readonly IdentitySet[]> = {
  address: [{ fields: ["line1", "postalCode"] }, { fields: ["line1", "city"] }],
  education: [{ fields: ["institution", "degree", "startDate"] }, { fields: ["institution", "degree"] }, { fields: ["institution", "fieldOfStudy"] }],
  employment: [{ fields: ["employer", "title", "startDate"] }, { fields: ["employer", "title"], absentOnBoth: "startDate" }],
};

function holds(set: IdentitySet, a: SectionValues, b: SectionValues): boolean {
  if (set.absentOnBoth !== undefined && (a[set.absentOnBoth] !== undefined || b[set.absentOnBoth] !== undefined)) {
    return false;
  }
  return set.fields.every((field) => a[field] !== undefined && b[field] !== undefined);
}

function equalOn(fields: readonly string[], a: SectionValues, b: SectionValues): boolean {
  return fields.every((field) => a[field] !== undefined && b[field] !== undefined && foldValue(a[field]!) === foldValue(b[field]!));
}

/** The identity set that decides between two entries (the first both hold, by its index in IDENTITY), and whether they agree on it. */
function decide(section: RepeatingSectionId, a: SectionValues, b: SectionValues): { set: number; same: boolean } | undefined {
  const sets = IDENTITY[section];
  for (let set = 0; set < sets.length; set++) {
    if (holds(sets[set]!, a, b)) {
      return { set, same: equalOn(sets[set]!.fields, a, b) };
    }
  }
  return undefined;
}

/**
 * Whether two entries are the same entry, by the first identity set both
 * hold (see IDENTITY): `stored`'s values for that set's fields, or undefined
 * when no set is held by both or the one that decides differs.
 */
export function sharedIdentity(section: RepeatingSectionId, stored: SectionValues, incoming: SectionValues): SectionValues | undefined {
  const decided = decide(section, stored, incoming);
  return decided?.same ? Object.fromEntries(IDENTITY[section][decided.set]!.fields.map((field) => [field, stored[field]!])) : undefined;
}

/**
 * The stored entry `incoming` is, if any: the one matched through the most
 * telling identity set. A fallback set (any after the section's first) never
 * guesses: it counts only when exactly one stored entry matches through it
 * and none matches through an earlier set; otherwise the entry is new.
 * `only` limits which sets may match: that set or an earlier, more telling one.
 */
export function matchStored(
  section: RepeatingSectionId,
  entries: readonly SectionValues[],
  incoming: SectionValues,
  only?: number,
): { index: number; set: number } | undefined {
  let best: { index: number; set: number } | undefined;
  let ties = 0;
  entries.forEach((entry, index) => {
    const decided = decide(section, entry, incoming);
    if (!decided?.same) {
      return;
    }
    if (!best || decided.set < best.set) {
      best = { index, set: decided.set };
      ties = 1;
    } else if (decided.set === best.set) {
      ties += 1;
    }
  });
  if (!best || (only !== undefined && best.set > only) || (best.set > 0 && ties > 1)) {
    return undefined;
  }
  return best;
}

/** The index in IDENTITY of the set whose fields a fill-in's `match` names, or -1. */
function setNamed(section: RepeatingSectionId, match: SectionValues): number {
  const fields = Object.keys(match).sort();
  return IDENTITY[section].findIndex((candidate) => candidate.fields.length === fields.length && [...candidate.fields].sort().every((field, index) => field === fields[index]));
}

/** The fields `incoming` would add to `stored` (those it lacks), and the ones both hold with other values. */
function fillOf(stored: SectionValues, incoming: SectionValues): { missing: SectionValues; differing: string[] } {
  const missing: SectionValues = {};
  const differing: string[] = [];
  for (const [field, value] of Object.entries(incoming)) {
    if (stored[field] === undefined) {
      missing[field] = value;
    } else if (foldValue(stored[field]!) !== foldValue(value)) {
      differing.push(field);
    }
  }
  return { missing, differing };
}

/** Fills the fields of `entry` that are still empty from `values`; how many it filled. */
function fillIn(entry: SectionValues, values: SectionValues): number {
  let filled = 0;
  for (const [field, value] of Object.entries(values)) {
    if (entry[field] === undefined) {
      entry[field] = value;
      filled += 1;
    }
  }
  return filled;
}

function answersByQuestion(answers: readonly SavedAnswer[]): Map<string, SavedAnswer> {
  const byQuestion = new Map<string, SavedAnswer>();
  for (const saved of answers) {
    const folded = foldQuestion(saved.question);
    if (!byQuestion.has(folded)) {
      byQuestion.set(folded, saved);
    }
  }
  return byQuestion;
}

/**
 * The items an import proposes, in the editor's order: single fields,
 * repeating entries, saved answers, then documents. Nothing equal to what
 * is stored is proposed. `stored` holds the stored documents a duplicate
 * check may need (the background reads only those whose name and size
 * match one in the file).
 */
export function proposeImport(current: Profile, incoming: { profile: Profile; documents: readonly BackupDocument[] }, stored: readonly DocumentBytes[] = []): ImportItem[] {
  const profile = normalizeProfile(current);
  const next = normalizeProfile(incoming.profile);
  const items: ImportItem[] = [];
  for (const section of PROFILE_SECTIONS) {
    if (section.repeating) {
      const id = section.id as RepeatingSectionId;
      const kept: SectionValues[] = [...profile[id]];
      // One item per entry: a stored entry's fill-in, or a new entry's addition. A later entry of the file
      // that is the same entry adds only what that item still lacks to it, so two items never fill one entry.
      const fills = new Map<SectionValues, Extract<ImportItem, { kind: "fill" }> | null>();
      const additions: Extract<ImportItem, { kind: "entry" }>[] = [];
      next[id].forEach((values, index) => {
        if (kept.some((existing) => covers(existing, values))) {
          return;
        }
        // Each stored entry as the items proposed so far would leave it: a BSc fill-in makes a stored
        // "Westmere, Maths" a BSc, so a later MSc in the same field is not that entry.
        const seen = profile[id].map((existing) => {
          const earlier = fills.get(existing);
          return earlier ? { ...existing, ...earlier.values } : existing;
        });
        const found = matchStored(id, seen, values);
        if (found) {
          const stored = profile[id][found.index]!;
          // The same entry, holding more or other: only what the stored one (and an earlier item for it) lacks is offered.
          const { missing, differing } = fillOf(seen[found.index]!, values);
          const earlier = fills.get(stored);
          if (earlier) {
            fillIn(earlier.values, missing);
            return;
          }
          if (earlier === null && Object.keys(missing).length === 0) {
            return;
          }
          if (Object.keys(missing).length > 0) {
            const item: ImportItem = { id: `fill:${id}:${index}`, kind: "fill", section: id, match: sharedIdentity(id, stored, values)!, values: missing };
            if (differing.length > 0) {
              item.differing = differing;
            }
            items.push(item);
            fills.set(stored, item);
          } else {
            fills.set(stored, null);
          }
          kept.push(values);
          return;
        }
        const addition = additions.find((item) => sharedIdentity(id, item.values, values) !== undefined);
        if (addition) {
          // The same new entry twice in the file: the first stands, with what only the later one says.
          fillIn(addition.values, values);
          return;
        }
        const item: Extract<ImportItem, { kind: "entry" }> = { id: `entry:${id}:${index}`, kind: "entry", section: id, values: { ...values } };
        kept.push(item.values);
        additions.push(item);
        items.push(item);
      });
      continue;
    }
    for (const field of section.fields) {
      const key = `${section.id}.${field.id}` as ProfileKey;
      if (fieldSpec(key).derived) {
        continue;
      }
      const value = resolveValue(next, key);
      if (value === undefined) {
        continue;
      }
      const now = resolveValue(profile, key);
      if (now === undefined) {
        items.push({ id: `field:${key}`, kind: "field", key, value });
      } else if (foldValue(now) !== foldValue(value)) {
        items.push({ id: `field:${key}`, kind: "field", key, value, current: now });
      }
    }
  }
  const byQuestion = answersByQuestion(profile.answers);
  next.answers.forEach((saved, index) => {
    const existing = byQuestion.get(foldQuestion(saved.question));
    if (existing && foldValue(existing.answer) === foldValue(saved.answer)) {
      return;
    }
    const item: ImportItem = { id: `answer:${index}`, kind: "answer", question: saved.question, answer: saved.answer };
    if (saved.multiline) {
      item.multiline = true;
    }
    if (existing) {
      item.current = existing.answer;
    }
    items.push(item);
  });
  const seen: DocumentBytes[] = [...stored];
  incoming.documents.forEach((document, index) => {
    if (seen.some((other) => sameDocument(other, document))) {
      return;
    }
    seen.push(document);
    items.push({ id: `document:${index}`, kind: "document", document });
  });
  return items;
}

/** The section an item belongs to in the review: a profile section, the saved answers, or the documents. */
export function importItemSection(item: ImportItem): SectionId | "answers" | "documents" {
  switch (item.kind) {
    case "field":
      return splitKey(item.key).section;
    case "entry":
    case "fill":
      return item.section;
    case "answer":
      return "answers";
    case "document":
      return "documents";
  }
}

function isRepeatingSection(value: unknown): value is RepeatingSectionId {
  return value === "address" || value === "education" || value === "employment";
}

/** A ticked item's entry values, coerced like a stored entry's: only the section's own fields, trimmed, none blank. */
function entryValues(section: RepeatingSectionId, values: unknown): SectionValues | undefined {
  const [entry] = normalizeProfile({ [section]: [values] })[section];
  return entry;
}

/**
 * The profile with the ticked profile items merged in, and what happened;
 * the input is left as it was. Items come back from the panel, so each is
 * checked again against the profile as stored now. Document items are the
 * background's to store; they are passed over here.
 */
export function applyImport(current: Profile, chosen: readonly ImportItem[]): { profile: Profile; outcome: ImportOutcome } {
  const next = normalizeProfile(current);
  const outcome: ImportOutcome = { added: 0, changed: 0, skipped: 0 };
  const taken = new Set(next.answers.map((saved) => saved.id));
  for (const item of chosen) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    switch (item.kind) {
      case "field": {
        const value = typeof item.value === "string" ? item.value.trim() : "";
        if (!isProfileKey(item.key) || fieldSpec(item.key).derived || sectionSpec(splitKey(item.key).section).repeating || value === "") {
          outcome.skipped += 1;
          break;
        }
        const now = resolveValue(next, item.key);
        const expected = typeof item.current === "string" ? item.current : undefined;
        // An add finds the field still empty; a change finds it still holding what the review showed.
        if (now !== expected || now === value) {
          outcome.skipped += 1;
          break;
        }
        const { section, field } = splitKey(item.key);
        (next[section] as SectionValues)[field] = value;
        if (expected === undefined) {
          outcome.added += 1;
        } else {
          outcome.changed += 1;
        }
        break;
      }
      case "entry": {
        const section = isRepeatingSection(item.section) ? item.section : undefined;
        const values = section ? entryValues(section, item.values) : undefined;
        if (!section || !values || next[section].some((existing) => covers(existing, values))) {
          outcome.skipped += 1;
          break;
        }
        // The same entry saved since the review (another panel, an earlier import): filled in, never added twice.
        // Only the section's first, most telling set may say so here: the review judged this entry new
        // against the entries stored then, and a fallback set would override that verdict on a guess.
        const found = matchStored(section, next[section], values, 0);
        const same = found ? next[section][found.index] : undefined;
        if (same) {
          if (fillIn(same, values) > 0) {
            outcome.changed += 1;
          } else {
            outcome.skipped += 1;
          }
          break;
        }
        next[section].push(values);
        outcome.added += 1;
        break;
      }
      case "fill": {
        const section = isRepeatingSection(item.section) ? item.section : undefined;
        const match = section ? entryValues(section, item.match) : undefined;
        const values = section ? entryValues(section, item.values) : undefined;
        // The same entry, found again: the one the match and the values together decide on through the set
        // the match names, or an earlier set that says it is the same (it may have moved since the review);
        // never one an earlier set says is another.
        const named = section && match ? setNamed(section, match) : -1;
        const found = section && match && values && named >= 0 ? matchStored(section, next[section], { ...values, ...match }, named) : undefined;
        const entry = section && found ? next[section][found.index] : undefined;
        // Only fields still empty: one filled in since the review is left as it is.
        const filled = entry && values ? fillIn(entry, values) : 0;
        if (filled > 0) {
          outcome.changed += 1;
        } else {
          outcome.skipped += 1;
        }
        break;
      }
      case "answer": {
        const question = typeof item.question === "string" ? cleanQuestion(item.question) : "";
        const answer = typeof item.answer === "string" ? item.answer.trim() : "";
        if (question === "" || answer === "") {
          outcome.skipped += 1;
          break;
        }
        const existing = answersByQuestion(next.answers).get(foldQuestion(question));
        if (existing) {
          // A change finds the answer the review showed; anything else was edited since, or is the same.
          if (typeof item.current !== "string" || existing.answer !== item.current || existing.answer === answer) {
            outcome.skipped += 1;
            break;
          }
          existing.answer = answer;
          if (item.multiline === true) {
            existing.multiline = true;
          } else {
            delete existing.multiline;
          }
          outcome.changed += 1;
          break;
        }
        if (typeof item.current === "string") {
          // Reviewed as a change to an answer that has since been deleted: the deletion stands.
          outcome.skipped += 1;
          break;
        }
        const id = newAnswerId(taken);
        taken.add(id);
        const saved: SavedAnswer = { id, question, answer };
        if (item.multiline === true) {
          saved.multiline = true;
        }
        next.answers.push(saved);
        outcome.added += 1;
        break;
      }
      case "document":
        break;
      default:
        outcome.skipped += 1;
    }
  }
  return { profile: normalizeProfile(next), outcome };
}
