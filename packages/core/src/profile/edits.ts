// Saving the editor without losing a change made elsewhere. Another panel,
// an import, or Save answers may write the profile while this editor holds
// unsaved edits, and the editor holds the whole profile: saving it as it is
// would put back what the other write replaced. So a save carries what the
// editor started from (`base`), and only what the user changed from it is
// laid onto the profile as stored now (a three-way merge):
//
// - identity and contact, field by field;
// - each repeating section (address, education, employment) as a whole,
//   since its entries have no identity to match them by;
// - saved answers, answer by answer (by id).
//
// A part changed on both sides, to different results, is a conflict. The
// merged profile then holds the user's side for it, so the caller decides:
// the background refuses the save and answers the stored profile, and the
// panel takes the merged profile as its edits, now based on what is stored.

import { foldQuestion, type SavedAnswer } from "./answers";
import { PROFILE_SECTIONS, type SectionId } from "./keys";
import { normalizeProfile, type Profile, type SectionValues } from "./schema";

/** A part of the profile a conflict is reported for: a section's id, or "answers". */
export type ProfilePart = SectionId | "answers";

export interface EditMerge {
  /** The user's changes laid onto the stored profile; for a conflicting part, the user's side. */
  profile: Profile;
  /** The parts both sides changed differently, in the editor's order. */
  conflicts: ProfilePart[];
}

/** JSON with keys sorted, so equal values compare equal whatever order their keys were written in. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}

function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** One value's three-way result: the side that changed, or both when they agree; `conflict` when they differ. */
function pick<T>(base: T, mine: T, theirs: T): { value: T; conflict: boolean } {
  if (same(mine, base) || same(mine, theirs)) {
    return { value: theirs, conflict: false };
  }
  if (same(theirs, base)) {
    return { value: mine, conflict: false };
  }
  return { value: mine, conflict: true };
}

function mergeFields(base: SectionValues, mine: SectionValues, theirs: SectionValues): { values: SectionValues; conflict: boolean } {
  const values: SectionValues = {};
  let conflict = false;
  const keys = new Set([...Object.keys(theirs), ...Object.keys(mine), ...Object.keys(base)]);
  for (const key of keys) {
    const result = pick(base[key], mine[key], theirs[key]);
    conflict ||= result.conflict;
    if (result.value !== undefined) {
      values[key] = result.value;
    }
  }
  return { values, conflict };
}

function mergeAnswers(base: SavedAnswer[], mine: SavedAnswer[], theirs: SavedAnswer[]): { answers: SavedAnswer[]; conflict: boolean } {
  const byId = (list: SavedAnswer[]) => new Map(list.map((saved) => [saved.id, saved]));
  const [b, m, t] = [byId(base), byId(mine), byId(theirs)];
  // The stored order, then what the user added, in the editor's order.
  const ids = [...new Set([...theirs.map((saved) => saved.id), ...mine.map((saved) => saved.id), ...base.map((saved) => saved.id)])];
  const answers: SavedAnswer[] = [];
  let conflict = false;
  for (const id of ids) {
    const result = pick(b.get(id), m.get(id), t.get(id));
    conflict ||= result.conflict;
    if (result.value !== undefined) {
      answers.push(result.value);
    }
  }
  // One answer per question: the same question on both sides, under two ids, is a conflict, and the user's stays.
  // The user's are only the answers the user added or changed: one the editor merely still holds is the other side's to keep or lose.
  const mineIds = new Set([...m.keys()].filter((id) => !same(m.get(id), b.get(id))));
  const kept: SavedAnswer[] = [];
  for (const saved of answers) {
    const twin = answers.find((other) => other !== saved && foldQuestion(other.question) === foldQuestion(saved.question));
    if (twin) {
      conflict = true;
      if (!mineIds.has(saved.id) && mineIds.has(twin.id)) {
        continue;
      }
      if (kept.some((other) => foldQuestion(other.question) === foldQuestion(saved.question))) {
        continue;
      }
    }
    kept.push(saved);
  }
  return { answers: kept, conflict };
}

/**
 * The user's edits (`mine`, changed from `base`) laid onto the profile as
 * stored now (`theirs`). Each is normalized first, so a blank entry the
 * editor holds is no change.
 */
export function mergeProfileEdits(base: unknown, mine: unknown, theirs: unknown): EditMerge {
  const [b, m, t] = [normalizeProfile(base), normalizeProfile(mine), normalizeProfile(theirs)];
  const profile = normalizeProfile(undefined);
  const conflicts: ProfilePart[] = [];
  for (const section of PROFILE_SECTIONS) {
    if (section.repeating) {
      const id = section.id as "address" | "education" | "employment";
      const result = pick(b[id], m[id], t[id]);
      profile[id] = result.value;
      if (result.conflict) conflicts.push(id);
    } else {
      const id = section.id as "identity" | "contact";
      const result = mergeFields(b[id], m[id], t[id]);
      profile[id] = result.values;
      if (result.conflict) conflicts.push(id);
    }
  }
  const answers = mergeAnswers(b.answers, m.answers, t.answers);
  profile.answers = answers.answers;
  if (answers.conflict) conflicts.push("answers");
  return { profile: normalizeProfile(profile), conflicts };
}

/** Whether two profiles hold the same data, whatever order their keys are in. */
export function sameProfile(a: unknown, b: unknown): boolean {
  return same(normalizeProfile(a), normalizeProfile(b));
}
