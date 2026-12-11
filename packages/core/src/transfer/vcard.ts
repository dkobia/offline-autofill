// vCard 3.0 and 4.0 (.vcf) into the profile: FN or N as the name, EMAIL,
// TEL, ADR (each an address), URL (sorted to LinkedIn, GitHub, or a
// website), BDAY as the date of birth, and ORG with TITLE as one job. The
// first card of the file only. Hand-written: line unfolding, parameters
// (quoted ones included), escapes, and structured values.

import { normalizeProfile, type Profile, type SectionValues } from "../profile/schema";
import { dayOf, linkKind, splitName } from "./shape";

interface Property {
  name: string;
  params: Map<string, string[]>;
  value: string;
  /** Marked preferred (TYPE=pref, or a PREF parameter). */
  preferred: boolean;
}

/** Whether a text is a vCard: its first content line begins one. */
export function isVCard(text: string): boolean {
  return /^\s*BEGIN:VCARD\s*$/im.test(text.replace(/^﻿/, "").split(/\r\n|\r|\n/).find((line) => line.trim() !== "") ?? "");
}

/** The file's lines with folded ones joined: a line that starts with a space or a tab continues the one before. */
function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.replace(/^﻿/, "").split(/\r\n|\r|\n/)) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/** Splits at a separator outside double quotes. */
function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      current += char;
    } else if (char === separator && !quoted) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function parseLine(line: string): Property | undefined {
  // The value starts after the first colon outside a quoted parameter value.
  let quoted = false;
  let colon = -1;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      quoted = !quoted;
    } else if (char === ":" && !quoted) {
      colon = index;
      break;
    }
  }
  if (colon <= 0) {
    return undefined;
  }
  const [head, ...rawParams] = splitOutsideQuotes(line.slice(0, colon), ";");
  // A group prefix ("item1.URL") names nothing the profile needs.
  const name = head!.split(".").pop()!.trim().toUpperCase();
  const params = new Map<string, string[]>();
  for (const raw of rawParams) {
    const equals = raw.indexOf("=");
    // vCard 2.1 writes bare types ("TEL;CELL"); they read as TYPE values.
    const key = (equals === -1 ? "TYPE" : raw.slice(0, equals)).trim().toUpperCase();
    const values = (equals === -1 ? raw : raw.slice(equals + 1))
      .split(",")
      .map((value) => value.trim().replace(/^"|"$/g, "").toLowerCase())
      .filter((value) => value !== "");
    params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  const preferred = (params.get("TYPE") ?? []).includes("pref") || params.has("PREF");
  return { name, params, value: line.slice(colon + 1), preferred };
}

/** A text value with its escapes undone: \n is a line break, \, \; \\ the character itself. */
function unescape(value: string): string {
  return value.replace(/\\([nN,;:\\])/g, (_, char: string) => (char === "n" || char === "N" ? "\n" : char));
}

/** A structured value's components (N, ADR, ORG): split at unescaped semicolons, then unescaped. */
function components(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char === "\\" && index + 1 < value.length) {
      current += char + value[index + 1];
      index++;
    } else if (char === ";") {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => unescape(part).trim());
}

/** A component that lists values ("Ada,Augusta") as one, spaced. */
function listText(component: string | undefined): string {
  return (component ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
}

/** The first card's properties, preferred ones first and otherwise in the file's order. */
function firstCard(text: string): Property[] {
  const properties: Property[] = [];
  let inside = false;
  for (const line of unfold(text)) {
    const trimmed = line.trim();
    if (/^BEGIN:VCARD$/i.test(trimmed)) {
      inside = true;
      continue;
    }
    if (/^END:VCARD$/i.test(trimmed)) {
      if (inside) break;
      continue;
    }
    if (!inside) {
      continue;
    }
    const property = parseLine(line);
    if (property) {
      properties.push(property);
    }
  }
  return properties.map((property, index) => ({ property, index })).sort((a, b) => Number(b.property.preferred) - Number(a.property.preferred) || a.index - b.index).map(({ property }) => property);
}

function set(values: SectionValues, field: string, value: string | undefined): void {
  if (value !== undefined && value.trim() !== "" && values[field] === undefined) {
    values[field] = value.trim();
  }
}

/** The profile the file's first vCard describes, normalized; empty when it holds nothing the profile keeps. */
export function fromVCard(text: string): Profile {
  const properties = firstCard(text);
  const all = (name: string) => properties.filter((property) => property.name === name);
  const first = (name: string) => all(name)[0];

  const identity: SectionValues = {};
  const n = first("N");
  if (n) {
    const [family, given, additional] = components(n.value);
    set(identity, "firstName", listText(given));
    set(identity, "middleName", listText(additional));
    set(identity, "lastName", listText(family));
  }
  const fn = first("FN");
  if (identity.firstName === undefined && identity.lastName === undefined && fn) {
    const parts = splitName(unescape(fn.value));
    set(identity, "firstName", parts.firstName);
    set(identity, "middleName", parts.middleName);
    set(identity, "lastName", parts.lastName);
  }
  const bday = first("BDAY");
  if (bday && !(bday.params.get("VALUE") ?? []).includes("text")) {
    set(identity, "dateOfBirth", dayOf(unescape(bday.value)));
  }

  const contact: SectionValues = {};
  const email = first("EMAIL");
  set(contact, "email", email ? unescape(email.value).replace(/^mailto:/i, "") : undefined);
  const tel = first("TEL");
  set(contact, "phone", tel ? unescape(tel.value).replace(/^tel:/i, "") : undefined);
  // Apple's address book keeps profile links as X-SOCIALPROFILE; they sort like any URL.
  for (const property of [...all("URL"), ...all("X-SOCIALPROFILE")]) {
    const url = unescape(property.value).trim();
    if (url !== "") {
      set(contact, linkKind(url), url);
    }
  }

  const address = all("ADR").map((adr) => {
    const [pobox, extended, street, locality, region, code, country] = components(adr.value);
    const lines = (street ?? "")
      .split(/\n|,/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const entry: SectionValues = {};
    set(entry, "line1", lines[0] ?? pobox);
    set(entry, "line2", [extended, ...lines.slice(1)].filter((part) => part !== undefined && part !== "").join(", "));
    set(entry, "city", locality);
    set(entry, "region", region);
    set(entry, "postalCode", code);
    set(entry, "country", country);
    return entry;
  });

  const employment: SectionValues[] = [];
  const org = first("ORG");
  const title = first("TITLE");
  if (org || title) {
    const entry: SectionValues = {};
    set(entry, "employer", org ? components(org.value)[0] : undefined);
    set(entry, "title", title ? unescape(title.value) : undefined);
    employment.push(entry);
  }

  return normalizeProfile({ identity, contact, address, education: [], employment, answers: [] });
}
