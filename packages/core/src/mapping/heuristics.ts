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
 * Explicit field labels and identifiers match role words like "manager" and
 * "supervisor" directly; surrounding headings and nearby prose require
 * unambiguous third-party terms or qualified contact phrases so a page title
 * like "<h1>Engineering Manager</h1>" or "<h1>Job Reference #42</h1>" never
 * disables autofill for the whole form. Placeholder and options are excluded
 * so job-title examples ("Engineering Manager") do not trip the guard.
 */
const THIRD_PARTY_EXPLICIT =
  /\b(emergency|references?|referees?|managers?|supervisors?|guardians?|spouses?|referrals?|next of kin)\b/i;
const THIRD_PARTY_HEADING =
  /^\s*(?:your\s+)?(?:(?:professional|personal|character|work|employee)\s+)?(?:references?|referees?|referrals?|guardians?|spouses?)(?:\s+#?\d+)?\s*$/i;
const THIRD_PARTY_CONTEXT =
  /\b(?:emergency\s+contacts?|in\s+case\s+of\s+emergency|parent\s*\/\s*guardians?|next\s+of\s+kin)\b|\b(?:references?|referees?|referrals?|guardians?|spouses?|managers?|supervisors?)(?:['’]s)?\s+(?:contact|details?|info(?:rmation)?|full\s+name|name|e-?mail|phone|telephone|mobile|number|reference)\b/i;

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

function explicitLabelCorpus(field: CollectedField): string {
  return [field.label, field.ariaLabel]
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
  const idWords = identifierCorpus(field)
    .replace(/([a-z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-z])/g, "$1 $2");
  const explicit = [field.label, field.ariaLabel, idWords]
    .filter((part): part is string => Boolean(part))
    .join(" ");
  if (THIRD_PARTY_EXPLICIT.test(explicit)) {
    return true;
  }
  for (const context of [field.sectionText, field.nearbyText]) {
    if (context && (THIRD_PARTY_HEADING.test(context) || THIRD_PARTY_CONTEXT.test(context))) {
      return true;
    }
  }
  return false;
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
const LINE_BEFORE_WORD = /(?:^|[^a-zA-Z0-9])line[^a-zA-Z0-9]*$/i;
const LINE_BEFORE_CAMEL = /[a-z]Line[^a-zA-Z0-9]*$/;
const ADDRESS_BEFORE_WORD = /(?:^|[^a-zA-Z0-9])(?:address|addr|street)[^a-zA-Z0-9]*$/i;
const ADDRESS_BEFORE_CAMEL = /[a-z](?:Address|Addr|Street)[^a-zA-Z0-9]*$/;
const GENERIC_CONTROL_AFTER = /^[^a-zA-Z0-9]*(?:input|field|text|box|control|value|val)?[^a-zA-Z0-9]*$/i;

function isAddressLineNumber(beforeDigits: string, digits: string, afterDigits: string): boolean {
  if (digits !== "1" && digits !== "2") {
    return false;
  }
  if (LINE_BEFORE_WORD.test(beforeDigits) || LINE_BEFORE_CAMEL.test(beforeDigits)) {
    return true;
  }
  const precededByAddress = ADDRESS_BEFORE_WORD.test(beforeDigits) || ADDRESS_BEFORE_CAMEL.test(beforeDigits);
  return precededByAddress && GENERIC_CONTROL_AFTER.test(afterDigits);
}

interface EntryIndexToken {
  group: string;
  index: number;
  /** True when a non-generic sub-field name follows the index ("job_1_company", "pos2_org", "education[2][degree]"). */
  structured: boolean;
}

function entryIndexTokenOf(field: CollectedField): EntryIndexToken | undefined {
  for (const source of [field.name, field.id]) {
    if (!source) {
      continue;
    }
    for (const match of source.matchAll(ENTRY_INDEX_TOKEN)) {
      const digits = match[1] ?? match[3]!;
      const digitsEnd = match.index + match[0].length;
      const digitsStart = digitsEnd - digits.length;
      const beforeDigits = source.slice(0, digitsStart);
      const afterDigits = source.slice(digitsEnd);
      if (isAddressLineNumber(beforeDigits, digits, afterDigits)) {
        continue;
      }
      const group = beforeDigits.replace(/[^a-zA-Z0-9]+$/g, "").toLowerCase();
      return { group, index: Number(digits), structured: !GENERIC_CONTROL_AFTER.test(afterDigits) };
    }
  }
  return undefined;
}

/**
 * The first repeating-section index in a name or id: separated
 * ("education[1][school]", "job_2_title", "edu_2") or attached to a prefix
 * before a separator or camelCase boundary ("pos2_org", "deg2_inst",
 * "job2Title"). Address line numbers ("address1", "street2", "billing_address_2",
 * "addressLine_2", "address_line[2]", "address2-input", "line2_apt") and bare
 * sequential ids ("q5", "f101") are ignored.
 */
export function entryIndexOf(field: CollectedField): number | undefined {
  return entryIndexTokenOf(field)?.index;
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
  // the input type or keyword says; a saved answer the user wrote for that
  // question can still match.
  if (isThirdParty(field)) {
    const containing = matchAnswerContaining(field, answers);
    if (containing && keyFitsField(field, containing.key, answers)) {
      return { key: containing.key, confidence: 0.7 };
    }
    return undefined;
  }
  // Prefer an explicit label or aria label over a placeholder and borrowed
  // nearby prose. When an explicit label is present, only it decides whether
  // the field is question-shaped (an intro paragraph collected as nearbyText
  // must not suppress an explicit aria-label).
  const explicitLabel = explicitLabelCorpus(field);
  const question = explicitLabel ? isQuestion(field.label) || isQuestion(field.ariaLabel) : isQuestion(field.nearbyText);
  if (!question && field.type === "email") {
    return { key: "contact.email", confidence: 0.9 };
  }
  if (!question && field.type === "tel") {
    return { key: "contact.phone", confidence: 0.9 };
  }
  const placeholderText = !isQuestion(field.placeholder) ? (field.placeholder?.toLowerCase() ?? "") : "";
  const fromLabel = explicitLabel
    ? question
      ? undefined
      : matchText(explicitLabel, field)
    : (matchText(placeholderText, field) ?? (question ? undefined : matchText(field.nearbyText?.toLowerCase() ?? "", field)));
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
 *
 * Extracted numbers are shifted directly only when they group fields into
 * shared entries (either multiple mapped fields share an index, or a ref is in
 * `grouped` because its prefix+index grouped multiple fields across the form).
 * When every number in a section is unique (sequential per-field ids like
 * `input_12`, `input_13`, `input_15`, `input_16`, or `champ_6`..`champ_10`),
 * each key is numbered by its 0-based occurrence order instead of subtracting
 * raw field ids.
 */
export function normalizeEntries(
  mappings: FieldMapping[],
  indexed: ReadonlySet<string>,
  grouped: ReadonlySet<string> = new Set(),
): FieldMapping[] {
  const bySection = new Map<string, FieldMapping[]>();
  for (const mapping of mappings) {
    if (!indexed.has(mapping.ref)) {
      continue;
    }
    const section = mapping.key.split(".")[0]!;
    const list = bySection.get(section) ?? [];
    list.push(mapping);
    bySection.set(section, list);
  }
  const resolvedEntry = new Map<string, number>();
  for (const list of bySection.values()) {
    const indexCounts = new Map<number, number>();
    let min = Infinity;
    let hasGroupedRef = false;
    for (const mapping of list) {
      indexCounts.set(mapping.entry, (indexCounts.get(mapping.entry) ?? 0) + 1);
      if (mapping.entry < min) {
        min = mapping.entry;
      }
      if (grouped.has(mapping.ref)) {
        hasGroupedRef = true;
      }
    }
    const groupsFields = hasGroupedRef || [...indexCounts.values()].some((count) => count > 1);
    if (groupsFields) {
      for (const mapping of list) {
        resolvedEntry.set(mapping.ref, mapping.entry - min);
      }
    } else {
      const seenByKey = new Map<string, number>();
      for (const mapping of list) {
        const occurrence = seenByKey.get(mapping.key) ?? 0;
        resolvedEntry.set(mapping.ref, occurrence);
        seenByKey.set(mapping.key, occurrence + 1);
      }
    }
  }
  return mappings.map((mapping) => {
    const entry = resolvedEntry.get(mapping.ref);
    return entry === undefined ? mapping : { ...mapping, entry };
  });
}

export function mapByHeuristics(fields: CollectedField[], answers: readonly AnswerSpec[] = []): HeuristicResult {
  const mapped: FieldMapping[] = [];
  const unmapped: CollectedField[] = [];
  const indexed = new Set<string>();
  const grouped = new Set<string>();

  // Detect repeating entry groups across all fields before filtering to
  // heuristically-mapped ones, so a repeating entry where rules map only one
  // field still keeps its index instead of collapsing to entry 0.
  const tokens = new Map<string, EntryIndexToken>();
  const groupIndexCounts = new Map<string, number>();
  for (const field of fields) {
    const token = entryIndexTokenOf(field);
    if (!token) {
      continue;
    }
    tokens.set(field.ref, token);
    const id = `${token.group}:${token.index}`;
    groupIndexCounts.set(id, (groupIndexCounts.get(id) ?? 0) + 1);
  }

  for (const field of fields) {
    const result = mapOne(field, answers);
    if (!result) {
      unmapped.push(field);
      continue;
    }
    // Only repeating sections carry entry indexes; single sections and saved
    // answers always stay at entry 0, whatever numbers their names hold.
    const token = !isAnswerKey(result.key) && isRepeatingKey(result.key) ? tokens.get(field.ref) : undefined;
    if (token !== undefined) {
      indexed.add(field.ref);
      if (token.structured || (groupIndexCounts.get(`${token.group}:${token.index}`) ?? 0) > 1) {
        grouped.add(field.ref);
      }
    }
    mapped.push({
      ref: field.ref,
      key: result.key,
      entry: token?.index ?? 0,
      source: "heuristic",
      confidence: result.confidence,
    });
  }
  return { mapped: normalizeEntries(mapped, indexed, grouped), unmapped };
}
