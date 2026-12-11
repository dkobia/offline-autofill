// vCard 3.0 and 4.0 (.vcf) into the profile: FN or N as the name, EMAIL,
// TEL, ADR (each an address), URL (web addresses only, sorted to LinkedIn,
// GitHub, or a website), X-SOCIALPROFILE (LinkedIn and GitHub only), BDAY
// as the date of birth, and ORG with TITLE as one job. The
// first card of the file only. Hand-written: line unfolding, parameters
// (quoted ones included), escapes, and structured values.

import { normalizeProfile, type Profile, type SectionValues } from "../profile/schema";
import { dayOf, isWebUrl, linkKind, profileLinkFor, splitName } from "./shape";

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

/** A raw value split at its unescaped separators; the parts keep their escapes, so `\\,` and `\\;` stay characters, not breaks. */
function splitEscaped(value: string, separator: ";" | ","): string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char === "\\" && index + 1 < value.length) {
      current += char + value[index + 1];
      index++;
    } else if (char === separator) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

/** A structured value's components (N, ADR, ORG), still escaped: a component may be a comma list, split before its escapes are undone. */
function components(value: string): string[] {
  return splitEscaped(value, ";");
}

/** A component's values ("Ada,Augusta"), split at unescaped commas and then unescaped. */
function listValues(component: string | undefined): string[] {
  return splitEscaped(component ?? "", ",")
    .map((part) => unescape(part).trim())
    .filter((part) => part !== "");
}

/** A component that lists values as one, spaced ("Ada Augusta"); an escaped comma stays ("Smith, Jr."). */
function listText(component: string | undefined): string {
  return listValues(component).join(" ");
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
  // A URL is a web address or nothing: a `tel:` or a note is no website.
  for (const property of all("URL")) {
    const url = unescape(property.value).trim();
    if (isWebUrl(url)) {
      set(contact, linkKind(url), url);
    }
  }
  // Apple's address book keeps every network's profile as X-SOCIALPROFILE
  // (Twitter, Facebook, `x-apple:jdoe`): only LinkedIn and GitHub are
  // profile keys, told by the address's host, or by the type when the
  // value is a user name.
  for (const property of all("X-SOCIALPROFILE")) {
    const value = unescape(property.value).trim();
    if (isWebUrl(value)) {
      const kind = linkKind(value);
      if (kind !== "website") {
        set(contact, kind, value);
      }
      continue;
    }
    const types = property.params.get("TYPE") ?? [];
    const kind = types.includes("linkedin") ? "linkedin" : types.includes("github") ? "github" : undefined;
    const username = property.params.get("X-USER")?.[0] ?? value.replace(/^x-apple:/i, "");
    if (kind) {
      set(contact, kind, profileLinkFor(kind, username));
    }
  }

  const address = all("ADR").map((adr) => {
    const raw = components(adr.value);
    const [pobox, extended, , locality, region, code, country] = raw.map((part) => unescape(part).trim());
    // The street may list its lines with commas (4.0) or line breaks; an escaped comma stays inside its line.
    const lines = listValues(raw[2])
      .flatMap((line) => line.split("\n"))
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
    set(entry, "employer", org ? unescape(components(org.value)[0]!).trim() : undefined);
    set(entry, "title", title ? unescape(title.value) : undefined);
    employment.push(entry);
  }

  return normalizeProfile({ identity, contact, address, education: [], employment, answers: [] });
}
