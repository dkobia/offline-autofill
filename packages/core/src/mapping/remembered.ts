// What the user confirmed on a site, kept so the next visit needs neither
// their hands nor the model: per site, a list of field signatures and the
// key each one takes. A signature is built from what the collector reads
// (control type, name, id, label, section), never from a value and never
// from the ref, whose selector path shifts with the page's layout. The
// site is a frame's hostname, nothing more of its address.
//
// Storage is the extension's concern; core owns the shape, its
// normalization (whatever comes out of storage is untrusted), matching,
// and the bounds.

import type { DocumentKind } from "../documents/kinds";
import { DOCUMENT_KINDS, isDocumentKind } from "../documents/kinds";
import { acceptsFile, type StoredDocument } from "../documents/store";
import type { CollectedField } from "../forms/collect";
import type { UploadField } from "../forms/uploads";
import { isAnswerKey, type AnswerSpec, type FillKey } from "../profile/answers";
import { matchOption } from "../fill/plan";
import { PROFILE_SECTIONS, fieldSpec, isProfileKey, isRepeatingKey, type FieldKind, type ProfileKey } from "../profile/keys";
import { resolveValue, type Profile } from "../profile/schema";
import { isThirdParty, keyFitsField } from "./heuristics";

/** Who placed a remembered field: the user by hand, or the model in a fill the user kept. */
export type RememberedSource = "user" | "model";

/** What a field or upload is remembered as: a fill key and entry for a field, a document kind for an upload. */
export type RememberedKey = FillKey | DocumentKind;

export interface RememberedEntry {
  target: "field" | "upload";
  signature: string;
  /** Which of the fields sharing this signature on the page, in the page's order (0 is the first). */
  ordinal: number;
  key: RememberedKey;
  entry: number;
  source: RememberedSource;
}

export interface SiteRecord {
  /** Milliseconds since the epoch of the last change, for listing and for dropping the stalest site. */
  updated: number;
  entries: RememberedEntry[];
}

export interface SiteMappings {
  version: 1;
  sites: Record<string, SiteRecord>;
}

/** A remembered mapping matched to a field or upload of the current page. */
export interface RememberedMapping {
  key: RememberedKey;
  entry: number;
  source: RememberedSource;
}

/** A field or upload of the current page, signed. */
export interface SignedItem {
  ref: string;
  target: "field" | "upload";
  signature: string;
  ordinal: number;
}

/** A site as settings lists it. */
export interface SiteSummary {
  host: string;
  fields: number;
  updated: number;
}

export const SITE_MAPPINGS_VERSION = 1;
/** Fields remembered per site; the oldest entries go first past it. */
export const MAX_SITE_ENTRIES = 200;
/** Sites remembered; the least recently changed goes first past it. */
export const MAX_SITES = 200;

const MAX_PART = 80;
const HOST = /^[a-z0-9.\-_:[\]]{1,253}$/;

export function emptySiteMappings(): SiteMappings {
  return { version: SITE_MAPPINGS_VERSION, sites: {} };
}

/** A hostname the store accepts as a site key, lower-cased, or undefined (an empty host is a file:// or about: page). */
export function siteKey(host: unknown): string | undefined {
  if (typeof host !== "string") {
    return undefined;
  }
  const key = host.trim().toLowerCase();
  return HOST.test(key) ? key : undefined;
}

function part(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, MAX_PART);
}

/**
 * An identifier that changes with every page load says nothing about the
 * field: framework ids (":r3:"), long counters, hex hashes. Short numbers
 * stay, since they tell "pos1_org" from "pos2_org".
 */
const GENERATED_ID = /:|\d{4,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}/i;

function identifier(value: string | undefined): string {
  return value && !GENERATED_ID.test(value) ? part(value) : "";
}

export function fieldSignature(field: CollectedField): string {
  // The first text that says something: an empty label must not hide a real aria-label.
  const text = [field.label, field.ariaLabel, field.placeholder, field.nearbyText].find((candidate) => candidate?.trim());
  return ["f", field.tag, field.type, identifier(field.name), identifier(field.id), part(text), part(field.sectionText)].join("|");
}

export function uploadSignature(upload: UploadField): string {
  return ["u", identifier(upload.name), identifier(upload.id), part(upload.label), part(upload.sectionText), part(upload.accept)].join("|");
}

/** Signs the page's fields and uploads; items sharing a signature are told apart by their order on the page. */
export function signItems(fields: readonly CollectedField[], uploads: readonly UploadField[] = []): SignedItem[] {
  const seen = new Map<string, number>();
  const sign = (ref: string, target: "field" | "upload", signature: string): SignedItem => {
    const ordinal = seen.get(signature) ?? 0;
    seen.set(signature, ordinal + 1);
    return { ref, target, signature, ordinal };
  };
  return [
    ...fields.map((field) => sign(field.ref, "field", fieldSignature(field))),
    ...uploads.map((upload) => sign(upload.ref, "upload", uploadSignature(upload))),
  ];
}

function sameItem(a: Pick<RememberedEntry, "target" | "signature" | "ordinal">, b: Pick<RememberedEntry, "target" | "signature" | "ordinal">): boolean {
  return a.target === b.target && a.signature === b.signature && a.ordinal === b.ordinal;
}

function normalizeEntry(raw: unknown): RememberedEntry | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const input = raw as Record<string, unknown>;
  const { target, signature, ordinal, key, entry, source } = input;
  if ((target !== "field" && target !== "upload") || typeof signature !== "string" || signature === "") {
    return undefined;
  }
  if (source !== "user" && source !== "model") {
    return undefined;
  }
  if (!Number.isInteger(ordinal) || (ordinal as number) < 0 || !Number.isInteger(entry) || (entry as number) < 0) {
    return undefined;
  }
  if (target === "field" ? !(isProfileKey(key) || isAnswerKey(key)) : !isDocumentKind(key)) {
    return undefined;
  }
  // Only a repeating section has entries past the first.
  const index = isProfileKey(key) && isRepeatingKey(key) ? (entry as number) : 0;
  return { target, signature, ordinal: ordinal as number, key: key as RememberedKey, entry: index, source };
}

/** Whatever storage held, as a valid store: unknown shapes, bad hosts, and bad entries never survive. */
export function normalizeSiteMappings(raw: unknown): SiteMappings {
  const store = emptySiteMappings();
  if (typeof raw !== "object" || raw === null) {
    return store;
  }
  const input = raw as Record<string, unknown>;
  if (input.version !== SITE_MAPPINGS_VERSION || typeof input.sites !== "object" || input.sites === null) {
    return store;
  }
  for (const [host, value] of Object.entries(input.sites as Record<string, unknown>)) {
    const key = siteKey(host);
    if (!key || typeof value !== "object" || value === null) {
      continue;
    }
    const record = value as Record<string, unknown>;
    const entries: RememberedEntry[] = [];
    for (const item of Array.isArray(record.entries) ? record.entries : []) {
      const entry = normalizeEntry(item);
      if (entry && !entries.some((kept) => sameItem(kept, entry))) {
        entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const updated = typeof record.updated === "number" && Number.isFinite(record.updated) ? record.updated : 0;
      setSite(store.sites, key, { updated, entries: entries.slice(-MAX_SITE_ENTRIES) });
    }
  }
  return trimSites(store);
}

/**
 * A site's record, read as an own property only: a host such as
 * "constructor" must not find the object's prototype.
 */
function siteOf(store: SiteMappings, key: string | undefined): SiteRecord | undefined {
  return key !== undefined && Object.hasOwn(store.sites, key) ? store.sites[key] : undefined;
}

/** Defined, never assigned, so a host such as "__proto__" stays a plain entry. */
function setSite(sites: Record<string, SiteRecord>, key: string, record: SiteRecord): void {
  Object.defineProperty(sites, key, { value: record, enumerable: true, writable: true, configurable: true });
}

function trimSites(store: SiteMappings): SiteMappings {
  const hosts = Object.keys(store.sites);
  if (hosts.length <= MAX_SITES) {
    return store;
  }
  const keep = hosts.sort((a, b) => store.sites[b]!.updated - store.sites[a]!.updated).slice(0, MAX_SITES);
  return { version: SITE_MAPPINGS_VERSION, sites: Object.fromEntries(keep.map((host) => [host, store.sites[host]!])) };
}

/** The remembered mappings of a site, by the ref of the page item each one matches. */
export function recallMappings(store: SiteMappings, host: string | undefined, items: readonly SignedItem[]): Map<string, RememberedMapping> {
  const recalled = new Map<string, RememberedMapping>();
  const record = siteOf(store, siteKey(host));
  if (!record) {
    return recalled;
  }
  for (const item of items) {
    const found = record.entries.find((entry) => sameItem(entry, item));
    if (found) {
      recalled.set(item.ref, { key: found.key, entry: found.entry, source: found.source });
    }
  }
  return recalled;
}

/**
 * The store with these entries remembered for the site. An entry replaces
 * the one for the same item, except that the model never replaces what the
 * user chose. Returns the same store when nothing changed.
 */
export function rememberMappings(store: SiteMappings, host: string | undefined, entries: readonly RememberedEntry[], now: number): SiteMappings {
  const key = siteKey(host);
  const valid = entries.map(normalizeEntry).filter((entry): entry is RememberedEntry => entry !== undefined);
  if (!key || valid.length === 0) {
    return store;
  }
  const kept = [...(siteOf(store, key)?.entries ?? [])];
  let changed = false;
  for (const entry of valid) {
    const at = kept.findIndex((existing) => sameItem(existing, entry));
    if (at === -1) {
      kept.push(entry);
      changed = true;
      continue;
    }
    const existing = kept[at]!;
    if (existing.source === "user" && entry.source === "model") {
      continue;
    }
    if (existing.key !== entry.key || existing.entry !== entry.entry || existing.source !== entry.source) {
      // Moved to the end: the newest survive the per-site cap.
      kept.splice(at, 1);
      kept.push(entry);
      changed = true;
    }
  }
  if (!changed) {
    return store;
  }
  const sites = { ...store.sites, [key]: { updated: now, entries: kept.slice(-MAX_SITE_ENTRIES) } };
  return trimSites({ version: SITE_MAPPINGS_VERSION, sites });
}

/**
 * The store without these items' entries for the site, of one source only
 * when given (the user unticked a remembered model mapping: the model is
 * asked again next time, while the user's own choices stay). Returns the
 * same store when nothing changed.
 */
export function forgetEntries(
  store: SiteMappings,
  host: string | undefined,
  items: readonly Pick<RememberedEntry, "target" | "signature" | "ordinal">[],
  source?: RememberedSource,
): SiteMappings {
  const key = siteKey(host);
  const record = siteOf(store, key);
  if (!key || !record) {
    return store;
  }
  const entries = record.entries.filter((entry) => !items.some((item) => sameItem(entry, item)) || (source !== undefined && entry.source !== source));
  if (entries.length === record.entries.length) {
    return store;
  }
  const sites = { ...store.sites };
  if (entries.length === 0) {
    delete sites[key];
  } else {
    setSite(sites, key, { updated: record.updated, entries });
  }
  return { version: SITE_MAPPINGS_VERSION, sites };
}

/** The store without one site, or without any when no host is given. */
export function forgetSites(store: SiteMappings, host?: string): SiteMappings {
  if (host === undefined) {
    return emptySiteMappings();
  }
  const key = siteKey(host);
  if (!key || !siteOf(store, key)) {
    return store;
  }
  const sites = { ...store.sites };
  delete sites[key];
  return { version: SITE_MAPPINGS_VERSION, sites };
}

/** The remembered sites, most recently changed first. */
export function siteList(store: SiteMappings): SiteSummary[] {
  return Object.entries(store.sites)
    .map(([host, record]) => ({ host, fields: record.entries.length, updated: record.updated }))
    .sort((a, b) => b.updated - a.updated || a.host.localeCompare(b.host));
}

// ---- Validation, shared by recall and by the user's own choices ----------------------

/**
 * Whether a remembered (or hand-picked) key may fill this field: the same
 * fit rules the heuristics and the model obey, a saved answer that still
 * exists, an entry only for a repeating section, and never the user's own
 * profile in a field about another person.
 */
export function rememberedFitsField(field: CollectedField, mapping: Pick<RememberedMapping, "key" | "entry">, answers: readonly AnswerSpec[]): boolean {
  const { key, entry } = mapping;
  if (isAnswerKey(key)) {
    // An answer is free text: never a date picker's value.
    const dateInput = TYPED_INPUTS[field.type]?.every((kind) => kind === "date" || kind === "month") ?? false;
    return entry === 0 && !dateInput && answers.some((answer) => answer.key === key) && keyFitsField(field, key, answers);
  }
  if (!isProfileKey(key)) {
    return false;
  }
  if (!Number.isInteger(entry) || entry < 0 || (entry > 0 && !isRepeatingKey(key))) {
    return false;
  }
  return keyFitsField(field, key, answers) && !isThirdParty(field) && controlTakesKind(field, fieldSpec(key).kind);
}

/** Inputs that take one kind of value only: a date picker a date, an email input an address, a phone input a number. */
const TYPED_INPUTS: Readonly<Record<string, readonly FieldKind[]>> = {
  date: ["date", "month"],
  month: ["date", "month"],
  email: ["email"],
  tel: ["tel"],
  // Formats the plan does not shape: nothing in the profile fills them.
  week: [],
  "datetime-local": [],
  time: [],
  color: [],
  range: [],
};

function controlTakesKind(field: CollectedField, kind: FieldKind): boolean {
  const kinds = TYPED_INPUTS[field.type];
  return kinds === undefined || kinds.includes(kind);
}

/**
 * Whether the profile can fill this field with the key now: it has a value
 * for the key and entry, and a dropdown or radio group has an option for
 * it. Takes the profile, so only the background calls it, never the
 * mapping layer.
 */
export function profileFillsField(field: CollectedField, mapping: Pick<RememberedMapping, "key" | "entry">, profile: Profile): boolean {
  const { key, entry } = mapping;
  if (!isProfileKey(key) && !isAnswerKey(key)) {
    return false;
  }
  const value = resolveValue(profile, key, entry);
  if (value === undefined) {
    return false;
  }
  return !field.options || field.options.length === 0 || matchOption(field.options, value) !== undefined;
}

// ---- What the user may pick for a field nobody could map ----------------------------

/** One choice in the panel's picker. `group` names the optgroup: a section (with its entry when there are several), saved answers, or documents. */
export interface AssignChoice {
  key: RememberedKey;
  entry: number;
  label: string;
  group: string;
}

const MAX_CHOICE_LABEL = 60;

function shorten(text: string): string {
  return text.length > MAX_CHOICE_LABEL ? `${text.slice(0, MAX_CHOICE_LABEL - 1)}…` : text;
}

/**
 * The keys this field may take, by hand: every built-in key and entry the
 * profile has a value for and the field's control fits, then the saved
 * answers that fit. Nothing the fill would refuse is offered.
 */
export function assignableKeys(field: CollectedField, profile: Profile, answers: readonly AnswerSpec[]): AssignChoice[] {
  const choices: AssignChoice[] = [];
  for (const section of PROFILE_SECTIONS) {
    const entries = section.repeating ? (profile[section.id] as unknown[]).length : 1;
    for (let entry = 0; entry < entries; entry++) {
      const group = section.repeating && entries > 1 ? `${section.label} ${entry + 1}` : section.label;
      for (const spec of section.fields) {
        const key = `${section.id}.${spec.id}` as ProfileKey;
        if (rememberedFitsField(field, { key, entry }, answers) && profileFillsField(field, { key, entry }, profile)) {
          choices.push({ key, entry, label: spec.label, group });
        }
      }
    }
  }
  for (const answer of profile.answers) {
    const key = `answer.${answer.id}` as const;
    if (rememberedFitsField(field, { key, entry: 0 }, answers) && profileFillsField(field, { key, entry: 0 }, profile)) {
      choices.push({ key, entry: 0, label: shorten(answer.question), group: "Saved answers" });
    }
  }
  return choices;
}

/** The document kinds an upload may take, by hand: those the user has stored a document of. */
export function assignableKinds(upload: Pick<UploadField, "accept">, documents: readonly UploadableDocument[]): AssignChoice[] {
  return DOCUMENT_KINDS.filter((spec) => documentFitsUpload(upload, spec.id, documents)).map((spec) => ({
    key: spec.id,
    entry: 0,
    label: spec.label,
    group: "Documents",
  }));
}

/** What an upload needs to know of a stored document: never its bytes. */
export type UploadableDocument = Pick<StoredDocument, "kind" | "fileName" | "mimeType">;

/** Whether a stored document of this kind is one the upload accepts. */
export function documentFitsUpload(upload: Pick<UploadField, "accept">, kind: string, documents: readonly UploadableDocument[]): boolean {
  return documents.some((document) => document.kind === kind && acceptsFile(upload.accept, document.fileName, document.mimeType));
}
