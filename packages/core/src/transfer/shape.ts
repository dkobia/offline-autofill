// Shaping what another format holds into the profile's own forms: a name
// split into its parts, dates as the profile stores them (a month as
// "YYYY-MM", a day as "YYYY-MM-DD"), a link sorted to LinkedIn, GitHub, or
// a website, and a country code as the country's name. Shared by the JSON
// Resume and vCard readers.

/** A full name split the way the profile keeps it: the first word, the last word, and what is between. */
export function splitName(full: string): { firstName?: string; middleName?: string; lastName?: string } {
  const words = full.replace(/\s+/g, " ").trim().split(" ").filter((word) => word !== "");
  if (words.length === 0) {
    return {};
  }
  if (words.length === 1) {
    return { firstName: words[0]! };
  }
  const parts: { firstName?: string; middleName?: string; lastName?: string } = { firstName: words[0]!, lastName: words[words.length - 1]! };
  if (words.length > 2) {
    parts.middleName = words.slice(1, -1).join(" ");
  }
  return parts;
}

const ISO_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:[T\s].*)?$/;

function validMonth(month: string): boolean {
  const value = Number(month);
  return value >= 1 && value <= 12;
}

function validDay(day: string): boolean {
  const value = Number(day);
  return value >= 1 && value <= 31;
}

/**
 * A date as a profile month ("YYYY-MM"), the way the profile stores start
 * and end dates. A year alone gives nothing: inventing a month would put a
 * wrong date into forms, and the editor's month control cannot show a year.
 */
export function monthOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const match = raw.trim().match(ISO_DATE);
  if (!match || match[2] === undefined || !validMonth(match[2])) {
    return undefined;
  }
  return `${match[1]}-${match[2]}`;
}

/** A date as a profile day ("YYYY-MM-DD"), the way the profile stores a date of birth; "YYYYMMDD" too. Anything less gives nothing. */
export function dayOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const text = raw.trim();
  const basic = text.match(/^(\d{4})(\d{2})(\d{2})(?:T.*)?$/);
  const match = basic ?? text.match(ISO_DATE);
  if (!match || match[2] === undefined || match[3] === undefined || !validMonth(match[2]) || !validDay(match[3])) {
    return undefined;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export type LinkKind = "linkedin" | "github" | "website";

/** Whether a text is a web address a person could open: http or https, with a host. Anything else (`x-apple:jdoe`, a bare name) is not a link the profile keeps. */
export function isWebUrl(text: string): boolean {
  return /^https?:\/\/[^\s/?#]+\.[^\s/?#]+/i.test(text.trim());
}

/** A LinkedIn or GitHub profile's address from its user name, or undefined when the name could not be one. */
export function profileLinkFor(kind: "linkedin" | "github", username: string): string | undefined {
  const name = username.trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    return undefined;
  }
  return kind === "linkedin" ? `https://www.linkedin.com/in/${name}` : `https://github.com/${name}`;
}

/** Which contact field a link belongs in, by its host. */
export function linkKind(url: string): LinkKind {
  const host = url
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .split(/[/?#]/)[0]!;
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
    return "linkedin";
  }
  if (host === "github.com" || host.endsWith(".github.com")) {
    return "github";
  }
  return "website";
}

/**
 * A two-letter region code as its English name ("US" -> "United States"), or
 * undefined when it names no country (unassigned, or "ZZ", the code for an
 * unknown region): a country the profile would show as "Unknown Region", or
 * as two letters, is no country. Anything longer is a name already, as it is.
 */
export function countryName(raw: string): string | undefined {
  const code = raw.trim();
  if (code === "") {
    return undefined;
  }
  if (!/^[A-Za-z]{2}$/.test(code)) {
    return code;
  }
  if (code.toUpperCase() === "ZZ") {
    return undefined;
  }
  try {
    return new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }).of(code.toUpperCase());
  } catch {
    return undefined;
  }
}

/** A string value, trimmed (a finite number as its text: a GPA, a postal code), or undefined for anything else or blank. */
export function textOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
