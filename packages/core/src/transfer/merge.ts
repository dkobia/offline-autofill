// What an import would change, item by item, for the user to tick, and the
// profile with the ticked items merged in. Like Save answers: rules
// propose, the user disposes, and nothing is written until they confirm.
//
// A merge never overwrites what it did not show: a single field is added
// when the profile has none, or changed when the user ticks a change shown
// with both values; a repeating entry (an address, a school, a job) is only
// ever added, and only when no entry already holds all it says; a saved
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
      next[id].forEach((values, index) => {
        if (kept.some((existing) => covers(existing, values))) {
          return;
        }
        kept.push(values);
        items.push({ id: `entry:${id}:${index}`, kind: "entry", section: id, values });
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
        const values = isRepeatingSection(item.section) ? entryValues(item.section, item.values) : undefined;
        if (!values || !isRepeatingSection(item.section) || next[item.section].some((existing) => covers(existing, values))) {
          outcome.skipped += 1;
          break;
        }
        next[item.section].push(values);
        outcome.added += 1;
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
