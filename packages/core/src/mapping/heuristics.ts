// Deterministic field-to-key mapping. Runs before any model and covers the
// well-annotated majority: the HTML autocomplete vocabulary first, then a
// saved answer whose question is the field's whole label, then word
// patterns over the label, aria, placeholder, nearby prose, and identifier
// tokens, then a saved answer whose question the label contains. Whatever
// stays unmapped is the model's job.
//
// The heuristics never see profile values; they only decide which key a
// field asks for. Saved answers reach them as AnswerSpec: question and key,
// never the answer.

import type { CollectedField } from "../forms/collect";
import { tokenize } from "../forms/sensitivity";
import { foldQuestion, isAnswerKey, type AnswerSpec, type FillKey } from "../profile/answers";
import { PROFILE_KEYS, fieldSpec, isRepeatingKey, type ProfileKey, type SectionId } from "../profile/keys";
import type { FieldMapping } from "./types";

export interface HeuristicResult {
  mapped: FieldMapping[];
  unmapped: CollectedField[];
}

/** Keys a textarea may hold: the long-form ones, plus the street address, which pages often take multi-line. */
const TEXTAREA_KEYS: ReadonlySet<ProfileKey> = new Set<ProfileKey>([
  ...PROFILE_KEYS.filter((key) => fieldSpec(key).kind === "multiline"),
  "address.line1",
]);

/**
 * Whether a key belongs in this kind of control. A textarea asks for prose;
 * a job title or a city dropped into one is always wrong, whoever proposed
 * it. A saved answer fits a textarea whatever its shape (the question
 * matched, and the page chose the control), but a multi-line answer never
 * fits a single-line input, which would swallow its line breaks. Applied
 * to heuristic and model mappings alike.
 */
export function keyFitsField(field: CollectedField, key: FillKey, answers: readonly AnswerSpec[] = []): boolean {
  // Checkboxes are boolean opt-ins, never profile values or text answers.
  if (field.type === "checkbox") {
    return false;
  }
  if (isAnswerKey(key)) {
    if (field.tag === "textarea") {
      return true;
    }
    const spec = answers.find((answer) => answer.key === key);
    return spec !== undefined && !spec.multiline;
  }
  // The "Country" inside a phone group is the dialing code, which the
  // widget derives from the number typed into the field beside it; the
  // address country is another thing and would fight the number.
  if (key === "address.country" && field.sectionText && PHONE_SECTION.test(field.sectionText)) {
    return false;
  }
  return field.tag !== "textarea" || TEXTAREA_KEYS.has(key);
}

/** A section (fieldset legend or heading) that groups a phone number's parts. */
const PHONE_SECTION = /\b(phone|telephone|mobile|cell)\b/i;

/**
 * Terms that signal a field asks about someone other than the user.
 * Checked against labels, section headings, and identifiers - never
 * placeholder or options, where job titles like "Engineering Manager" appear.
 */
const THIRD_PARTY = /\b(emergency|reference|referee|manager|supervisor|guardian|spouse|referral|next of kin)\b/i;

/** The texts a field is named by, each a candidate for a whole-label match. */
function labelTexts(field: CollectedField): string[] {
  return [field.label, field.ariaLabel, field.placeholder, field.nearbyText].filter((text): text is string => Boolean(text));
}

const MIN_CONTAINMENT_WORDS = 4;

/** A saved answer whose question is one of the field's labels, folded. */
function matchAnswerExact(field: CollectedField, answers: readonly AnswerSpec[]): AnswerSpec | undefined {
  const labels = new Set(labelTexts(field).map(foldQuestion).filter(Boolean));
  if (labels.size === 0) {
    return undefined;
  }
  return answers.find((answer) => labels.has(foldQuestion(answer.question)));
}

/**
 * A saved answer whose question the field's label contains, or that
 * contains the label, when both are sentence-length: "Why do you want to
 * work here?" against "Why do you want to work here at Acme?". Short
 * strings are not compared this way; "Why" inside a question means nothing.
 */
function matchAnswerContaining(field: CollectedField, answers: readonly AnswerSpec[]): AnswerSpec | undefined {
  const label = labelTexts(field)[0];
  const folded = label ? foldQuestion(label) : "";
  if (folded.split(" ").length < MIN_CONTAINMENT_WORDS) {
    return undefined;
  }
  return answers.find((answer) => {
    const question = foldQuestion(answer.question);
    if (question.split(" ").length < MIN_CONTAINMENT_WORDS) {
      return false;
    }
    return ` ${folded} `.includes(` ${question} `) || ` ${question} `.includes(` ${folded} `);
  });
}

/**
 * Custom questions ("Are you willing to travel for this role?") read as
 * sentences, and a keyword inside a sentence is noise, not intent. Anything
 * shaped like one is left for the model, which reads the whole label.
 */
export function isQuestion(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  return text.includes("?") || text.trim().split(/\s+/).length > 8;
}

const AUTOCOMPLETE_KEYS: Record<string, ProfileKey> = {
  "given-name": "identity.firstName",
  "additional-name": "identity.middleName",
  "family-name": "identity.lastName",
  name: "identity.fullName",
  bday: "identity.dateOfBirth",
  email: "contact.email",
  tel: "contact.phone",
  "tel-national": "contact.phone",
  url: "contact.website",
  "street-address": "address.line1",
  "address-line1": "address.line1",
  "address-line2": "address.line2",
  "address-level2": "address.city",
  "address-level1": "address.region",
  "postal-code": "address.postalCode",
  country: "address.country",
  "country-name": "address.country",
  organization: "employment.employer",
  "organization-title": "employment.title",
};

/** Patterns over the label corpus, first match wins, so specific ones come first. */
const LABEL_PATTERNS: [RegExp, ProfileKey][] = [
  [/\b(first|given)[ -]?name\b|\bfirstname\b|\bfname\b|\bforename\b/, "identity.firstName"],
  [/\bmiddle[ -]?(name|initial)\b/, "identity.middleName"],
  [/\b(last|family)[ -]?name\b|\blastname\b|\blname\b|\bsurname\b/, "identity.lastName"],
  [/\b(full|legal|your)[ -]?name\b|^name$|\bname\b(?! of)/, "identity.fullName"],
  [/\b(date of birth|birth ?date|birthday|dob)\b/, "identity.dateOfBirth"],
  [/\be-?mail\b/, "contact.email"],
  [/\b(phone|mobile|telephone|cell)\b/, "contact.phone"],
  [/\blinked[ -]?in\b/, "contact.linkedin"],
  [/\bgit ?hub\b/, "contact.github"],
  [/\b(website|portfolio|personal site|homepage|web ?site|url)\b/, "contact.website"],
  [/\b(address|street)[ -]?(line)?[ -]?2\b|\b(apt|apartment|suite|unit)\b/, "address.line2"],
  [/\b(street|address)( line)?[ -]?1?\b|\bstreet address\b/, "address.line1"],
  [/\b(city|town|locality)\b/, "address.city"],
  [/\b(state|province|region|county)\b/, "address.region"],
  [/\b(zip|postal|postcode)\b/, "address.postalCode"],
  [/\bcountry\b/, "address.country"],
  [/\b(school|university|college|institution|alma mater)\b/, "education.institution"],
  [/\bdegree\b|\bqualification\b/, "education.degree"],
  [/\b(major|field of study|area of study|concentration|subject)\b/, "education.fieldOfStudy"],
  [/\bgpa\b|\bgrade point\b|\bfinal grade\b/, "education.gpa"],
  [/\b(graduation|graduated|completion)( date| year)?\b/, "education.endDate"],
  [/\b(employer|company|organization|organisation)\b/, "employment.employer"],
  [/\b(job title|position|title|role)\b/, "employment.title"],
  [/\b(responsibilities|duties|job description|description)\b/, "employment.description"],
];

/** Ambiguous dates: the section decides. */
const DATE_PATTERNS: [RegExp, "startDate" | "endDate"][] = [
  [/\b(start|from|began)\b/, "startDate"],
  [/\b(end|to|until|finish|left)\b/, "endDate"],
];

const SECTION_HINTS: [RegExp, SectionId][] = [
  [/\b(education|school|university|college|degree|academic|edu)\b/, "education"],
  [/\b(employment|employer|work|job|experience|company|position|career)\b/, "employment"],
  [/\b(address|shipping|billing|residence|home)\b/, "address"],
];

function primaryLabelCorpus(field: CollectedField): string {
  return [field.label, field.ariaLabel, field.nearbyText]
    .filter((part): part is string => Boolean(part))
    .join(" ")
    .toLowerCase();
}

function identifierCorpus(field: CollectedField): string {
  return [field.name, field.id]
    .filter((part): part is string => Boolean(part))
    .map(tokenize)
    .join(" ");
}

/** Whether the field's own signals or section heading indicate another person's details. */
export function isThirdParty(field: CollectedField): boolean {
  const text = [field.label, field.ariaLabel, field.nearbyText, field.sectionText, identifierCorpus(field)]
    .filter((part): part is string => Boolean(part))
    .join(" ");
  return THIRD_PARTY.test(text);
}

function sectionHint(field: CollectedField): SectionId | undefined {
  const text = [field.sectionText, identifierCorpus(field)].filter(Boolean).join(" ").toLowerCase();
  for (const [pattern, section] of SECTION_HINTS) {
    if (pattern.test(text)) {
      return section;
    }
  }
  return undefined;
}

function matchText(text: string, field: CollectedField): ProfileKey | undefined {
  if (!text) {
    return undefined;
  }
  for (const [pattern, key] of LABEL_PATTERNS) {
    if (pattern.test(text)) {
      return key;
    }
  }
  const dateLike = field.type === "date" || field.type === "month" || /\b(date|month|year)\b/.test(text);
  for (const [pattern, which] of DATE_PATTERNS) {
    if (dateLike && pattern.test(text)) {
      const section = sectionHint(field);
      if (section === "education" || section === "employment") {
        return `${section}.${which}`;
      }
    }
  }
  return undefined;
}

const ENTRY_INDEX_TOKEN = /(?:^|[^a-zA-Z0-9])(?:(\d{1,2})(?=[^a-zA-Z0-9]|$)|([a-zA-Z]{2,})(\d{1,2})(?=[^a-zA-Z0-9]|[A-Z]))/g;
const LINE_SUFFIX = /(?:^|[^a-zA-Z0-9])line[_-]?$/i;

/**
 * The first repeating-section index in a name or id: separated
 * ("education[1][school]", "job_2_title", "edu_2") or attached to a prefix
 * before a separator or camelCase boundary ("pos2_org", "deg2_inst",
 * "job2Title"). Trailing line numbers ("address1", "street2",
 * "address_line_2") and bare sequential ids ("q5", "f101") are ignored.
 */
export function entryIndexOf(field: CollectedField): number | undefined {
  for (const source of [field.name, field.id]) {
    if (!source) {
      continue;
    }
    for (const match of source.matchAll(ENTRY_INDEX_TOKEN)) {
      const standalone = match[1];
      if (standalone !== undefined) {
        const before = source.slice(0, match.index) + source[match.index]!;
        if (LINE_SUFFIX.test(before)) {
          continue;
        }
        return Number(standalone);
      }
      const prefix = match[2]!;
      if (prefix.toLowerCase().endsWith("line")) {
        continue;
      }
      return Number(match[3]);
    }
  }
  return undefined;
}

function autocompleteToken(field: CollectedField): string | undefined {
  return field.autocomplete
    ?.split(/\s+/)
    .filter((t) => !/^(section-.*|shipping|billing|home|work|mobile|fax|pager|webauthn)$/.test(t))
    .pop();
}

function mapOne(field: CollectedField, answers: readonly AnswerSpec[]): { key: FillKey; confidence: number } | undefined {
  // An autocomplete token is the page author stating what the field wants;
  // it outranks everything, question-shaped label included.
  const token = autocompleteToken(field);
  const fromAutocomplete = token ? AUTOCOMPLETE_KEYS[token] : undefined;
  if (fromAutocomplete && keyFitsField(field, fromAutocomplete)) {
    return { key: fromAutocomplete, confidence: 0.95 };
  }
  // A saved answer to exactly this label outranks a keyword in it: the user
  // has answered this very question before.
  const exact = matchAnswerExact(field, answers);
  if (exact && keyFitsField(field, exact.key, answers)) {
    return { key: exact.key, confidence: 0.95 };
  }
  // Fields asking about another person (emergency contact, referee,
  // manager, etc.) never take the user's own profile via rules, whatever
  // the input type or keyword says.
  if (isThirdParty(field)) {
    return undefined;
  }
  // A question-shaped label is left to the model, whatever the input type
  // says ("What is your manager's email?" is an email field, not yours);
  // only the control's own placeholder ("Email" under "Where can we reach
  // you?") and identifier hints still count.
  const question = isQuestion(field.label) || isQuestion(field.ariaLabel) || isQuestion(field.nearbyText);
  if (!question && field.type === "email") {
    return { key: "contact.email", confidence: 0.9 };
  }
  if (!question && field.type === "tel") {
    return { key: "contact.phone", confidence: 0.9 };
  }
  // Prefer the field's label, aria label, and nearby prose over its
  // placeholder so a placeholder cannot override a visible label.
  const primary = primaryLabelCorpus(field);
  const labelSource =
    question || !primary ? (!isQuestion(field.placeholder) ? (field.placeholder?.toLowerCase() ?? "") : "") : primary;
  const fromLabel = matchText(labelSource, field);
  if (fromLabel && keyFitsField(field, fromLabel)) {
    return { key: fromLabel, confidence: 0.8 };
  }
  const fromIdentifier = matchText(identifierCorpus(field), field);
  if (fromIdentifier && keyFitsField(field, fromIdentifier)) {
    return { key: fromIdentifier, confidence: 0.7 };
  }
  const containing = matchAnswerContaining(field, answers);
  if (containing && keyFitsField(field, containing.key, answers)) {
    return { key: containing.key, confidence: 0.7 };
  }
  return undefined;
}

/**
 * Entry indexes come from page markup, which may count from 0 or from 1.
 * Shift each repeating section so its lowest explicit index becomes entry
 * 0. Only mappings whose ref is in `indexed` carried an index; the rest
 * (a lone "Highest degree" select) stay at entry 0 and do not skew the shift.
 */
export function normalizeEntries(mappings: FieldMapping[], indexed: ReadonlySet<string>): FieldMapping[] {
  const minBySection = new Map<string, number>();
  for (const mapping of mappings) {
    if (!indexed.has(mapping.ref)) {
      continue;
    }
    const section = mapping.key.split(".")[0]!;
    const min = minBySection.get(section);
    if (min === undefined || mapping.entry < min) {
      minBySection.set(section, mapping.entry);
    }
  }
  return mappings.map((mapping) => {
    if (!indexed.has(mapping.ref)) {
      return mapping;
    }
    const section = mapping.key.split(".")[0]!;
    return { ...mapping, entry: mapping.entry - (minBySection.get(section) ?? 0) };
  });
}

export function mapByHeuristics(fields: CollectedField[], answers: readonly AnswerSpec[] = []): HeuristicResult {
  const mapped: FieldMapping[] = [];
  const unmapped: CollectedField[] = [];
  const indexed = new Set<string>();
  for (const field of fields) {
    const result = mapOne(field, answers);
    if (!result) {
      unmapped.push(field);
      continue;
    }
    // Only repeating sections carry entry indexes; single sections and saved
    // answers always stay at entry 0, whatever numbers their names hold.
    const index = !isAnswerKey(result.key) && isRepeatingKey(result.key) ? entryIndexOf(field) : undefined;
    if (index !== undefined) {
      indexed.add(field.ref);
    }
    mapped.push({
      ref: field.ref,
      key: result.key,
      entry: index ?? 0,
      source: "heuristic",
      confidence: result.confidence,
    });
  }
  return { mapped: normalizeEntries(mapped, indexed), unmapped };
}
