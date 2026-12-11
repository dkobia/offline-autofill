// How long an imported value may be. The editor and Save answers take what
// a person types; a file can hold anything, a five-megabyte first name
// included, which would then be stored, sealed, shown, and filled. A value
// over its cap is left out, never cut short (a cut value would be wrong in a
// way nobody sees), and the review lists it under "Left out".

import { PROFILE_SECTIONS, type FieldSpec } from "../profile/keys";
import { normalizeProfile, type Profile, type SectionValues } from "../profile/schema";

/** A single-line value: a name, an address line, a link. */
export const MAX_IMPORTED_TEXT = 1_000;
/** Prose: a job's description, a saved answer. */
export const MAX_IMPORTED_PROSE = 10_000;

function capOf(field: FieldSpec): number {
  return field.kind === "multiline" ? MAX_IMPORTED_PROSE : MAX_IMPORTED_TEXT;
}

function shortened(text: string, length = 60): string {
  return text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text;
}

/**
 * The profile with every over-long value left out, and the labels of what
 * was left ("Employment: Description", a saved answer by its question).
 */
export function capImported(raw: Profile): { profile: Profile; tooLong: string[] } {
  const profile = normalizeProfile(raw);
  const tooLong: string[] = [];
  const trim = (values: SectionValues, fields: readonly FieldSpec[], label: (field: FieldSpec) => string) => {
    for (const field of fields) {
      const value = values[field.id];
      if (value !== undefined && value.length > capOf(field)) {
        delete values[field.id];
        tooLong.push(label(field));
      }
    }
  };
  for (const section of PROFILE_SECTIONS) {
    if (section.repeating) {
      for (const entry of profile[section.id] as SectionValues[]) {
        trim(entry, section.fields, (field) => `${section.label}: ${field.label}`);
      }
    } else {
      trim(profile[section.id] as SectionValues, section.fields, (field) => field.label);
    }
  }
  profile.answers = profile.answers.filter((saved) => {
    if (saved.answer.length > MAX_IMPORTED_PROSE) {
      tooLong.push(`Saved answer “${shortened(saved.question)}”`);
      return false;
    }
    return true;
  });
  // An entry left with nothing goes, as a stored one would.
  return { profile: normalizeProfile(profile), tooLong };
}
