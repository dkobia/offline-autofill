// JSON Resume (resume.json) into the profile: the basics (name, email,
// phone, website, LinkedIn and GitHub profiles, the location as one
// address), work as employment, and education. Only what the profile's
// vocabulary has a place for; everything else in the file is ignored.

import { normalizeProfile, type Profile, type SectionValues } from "../profile/schema";
import { countryName, isWebUrl, linkKind, monthOf, profileLinkFor, splitName, textOf } from "./shape";

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(objectOf).filter((entry): entry is Record<string, unknown> => entry !== undefined) : [];
}

/** Whether a parsed JSON value reads as a JSON Resume: an object with basics, work, or education in their shapes. */
export function isJsonResume(value: unknown): boolean {
  const resume = objectOf(value);
  if (!resume || "format" in resume) {
    return false;
  }
  return objectOf(resume.basics) !== undefined || Array.isArray(resume.work) || Array.isArray(resume.education);
}

function set(values: SectionValues, field: string, value: string | undefined): void {
  if (value !== undefined) {
    values[field] = value;
  }
}

function profileUrl(network: string, entry: Record<string, unknown>): { kind: "linkedin" | "github"; url: string } | undefined {
  const url = textOf(entry.url);
  const username = textOf(entry.username);
  const named = /linked\s*in/i.test(network) ? "linkedin" : /github/i.test(network) ? "github" : undefined;
  const byUrl = url ? linkKind(url) : undefined;
  const kind = named ?? (byUrl === "website" ? undefined : byUrl);
  if (!kind) {
    return undefined;
  }
  if (url && isWebUrl(url)) {
    return { kind, url };
  }
  // A user name, shaped as vcard.ts shapes one: "@name" is the name, and anything a name cannot be is no link.
  const fromName = username ? profileLinkFor(kind, username) : undefined;
  return fromName ? { kind, url: fromName } : undefined;
}

/** A work entry's description: its summary, then its highlights one per line. */
function describeWork(entry: Record<string, unknown>): string | undefined {
  const summary = textOf(entry.summary);
  const highlights = Array.isArray(entry.highlights) ? entry.highlights.map(textOf).filter((line): line is string => line !== undefined) : [];
  const lines = [...(summary ? [summary] : []), ...highlights.map((line) => `- ${line}`)];
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** The profile a JSON Resume describes, normalized; empty when it holds nothing the profile keeps. */
export function fromJsonResume(value: unknown): Profile {
  const resume = objectOf(value) ?? {};
  const basics = objectOf(resume.basics) ?? {};
  const identity: SectionValues = {};
  const name = textOf(basics.name);
  if (name) {
    const parts = splitName(name);
    set(identity, "firstName", parts.firstName);
    set(identity, "middleName", parts.middleName);
    set(identity, "lastName", parts.lastName);
  }

  const contact: SectionValues = {};
  set(contact, "email", textOf(basics.email));
  set(contact, "phone", textOf(basics.phone));
  const url = textOf(basics.url) ?? textOf(basics.website);
  if (url) {
    set(contact, linkKind(url), url);
  }
  for (const entry of listOf(basics.profiles)) {
    const found = profileUrl(textOf(entry.network) ?? "", entry);
    if (found && contact[found.kind] === undefined) {
      contact[found.kind] = found.url;
    }
  }

  const address: SectionValues[] = [];
  const location = objectOf(basics.location);
  if (location) {
    const lines = (textOf(location.address) ?? "")
      .split(/\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const entry: SectionValues = {};
    set(entry, "line1", lines[0]);
    set(entry, "line2", lines.length > 1 ? lines.slice(1).join(", ") : undefined);
    set(entry, "city", textOf(location.city));
    set(entry, "region", textOf(location.region));
    set(entry, "postalCode", textOf(location.postalCode));
    // A code that names no country is dropped (the written name, if any, stands in); an address left with nothing is dropped by normalizeProfile.
    const code = textOf(location.countryCode);
    const written = textOf(location.country);
    set(entry, "country", (code ? countryName(code) : undefined) ?? (written ? countryName(written) : undefined));
    address.push(entry);
  }

  const employment = listOf(resume.work).map((work) => {
    const entry: SectionValues = {};
    set(entry, "employer", textOf(work.name) ?? textOf(work.company));
    set(entry, "title", textOf(work.position));
    set(entry, "location", textOf(work.location));
    set(entry, "startDate", monthOf(work.startDate));
    set(entry, "endDate", monthOf(work.endDate));
    set(entry, "description", describeWork(work));
    return entry;
  });

  const education = listOf(resume.education).map((study) => {
    const entry: SectionValues = {};
    set(entry, "institution", textOf(study.institution));
    set(entry, "degree", textOf(study.studyType));
    set(entry, "fieldOfStudy", textOf(study.area));
    set(entry, "startDate", monthOf(study.startDate));
    set(entry, "endDate", monthOf(study.endDate));
    set(entry, "gpa", textOf(study.score) ?? textOf(study.gpa));
    return entry;
  });

  return normalizeProfile({ identity, contact, address, education, employment, answers: [] });
}
