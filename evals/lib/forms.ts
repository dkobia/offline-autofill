// Labelled forms: a page, the saved answers in play, and for every field the
// user can fill, the key a correct mapping gives it (or null when no key
// fits). Shared by the rules-only suite and the model suite, so both are
// graded against the same truth.
//
// An expectation is "section.field" (entry 0), "section.field@n" for entry n
// of a repeating section, null for "leave it unmapped", or a list of those
// when more than one answer is defensible. Every eligible field must be
// labelled and every label must name a field: a fixture that drifts fails
// loudly instead of quietly shrinking the denominator.

import { loadHtml } from "offline-evals/dom";
import type { AnswerSpec, CollectedField, FieldMapping } from "../../packages/core/src/index";

export type Expectation = string | null | readonly (string | null)[];

export interface FormInput {
  /** Path from the repository root. */
  readonly page: string;
  readonly answers?: readonly AnswerSpec[];
}

/** Field name (or #id) -> what a correct mapping gives it. */
export type FormExpected = Readonly<Record<string, Expectation>>;

const root = new URL("../../", import.meta.url);

export function loadPage(input: FormInput): Document {
  return loadHtml(new URL(input.page, root));
}

/** How a field is named in labels: its name, else #id. */
export function fieldName(field: Pick<CollectedField, "name" | "id" | "ref">): string {
  return field.name ?? (field.id !== undefined ? `#${field.id}` : field.ref);
}

function canonical(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  return value.includes("@") ? value : `${value}@0`;
}

export function acceptable(expectation: Expectation): Set<string | null> {
  const list: readonly (string | null)[] = Array.isArray(expectation) ? expectation : [expectation as string | null];
  return new Set(list.map(canonical));
}

export function describeMapping(mapping: Pick<FieldMapping, "key" | "entry"> | undefined): string | null {
  return mapping ? `${mapping.key}@${mapping.entry}` : null;
}

/** What a scan did with one field, before any grading. */
export interface ObservedField {
  readonly name: string;
  /** "key@entry", or null when the field ended unmapped. */
  readonly actual: string | null;
  readonly source: "heuristic" | "model" | "none";
  /** The rules left it, so it was offered to the model (when there was one). */
  readonly leftByRules: boolean;
}

export interface FieldOutcome extends ObservedField {
  readonly expected: Expectation;
  readonly correct: boolean;
}

/** Every eligible field with its final mapping. Throws when two fields share a name. */
export function observe(eligible: readonly CollectedField[], mappings: readonly FieldMapping[], leftByRules: ReadonlySet<string>): ObservedField[] {
  const byRef = new Map(mappings.map((mapping) => [mapping.ref, mapping]));
  const names = new Set<string>();
  return eligible.map((field) => {
    const name = fieldName(field);
    if (names.has(name)) {
      throw new Error(`two eligible fields are named "${name}"; label them apart (give one an id)`);
    }
    names.add(name);
    const mapping = byRef.get(field.ref);
    return {
      name,
      actual: describeMapping(mapping),
      source: mapping ? (mapping.source === "model" ? "model" : "heuristic") : "none",
      leftByRules: leftByRules.has(field.ref),
    };
  });
}

/** Grades observed fields against their labels. Throws on an unlabelled field or a label naming no field. */
export function outcomes(observed: readonly ObservedField[], expected: FormExpected): FieldOutcome[] {
  const unlabelled = observed.filter((field) => !(field.name in expected)).map((field) => field.name);
  if (unlabelled.length > 0) {
    throw new Error(`fields with no expectation: ${unlabelled.join(", ")}`);
  }
  const names = new Set(observed.map((field) => field.name));
  const unknown = Object.keys(expected).filter((name) => !names.has(name));
  if (unknown.length > 0) {
    throw new Error(`expectations name no eligible field: ${unknown.join(", ")}`);
  }
  return observed.map((field) => {
    const expectation = expected[field.name]!;
    return { ...field, expected: expectation, correct: acceptable(expectation).has(field.actual) };
  });
}

/** "f: got x, wanted y" for the report. */
export function misses(list: readonly FieldOutcome[]): string {
  return list
    .filter((outcome) => !outcome.correct)
    .map((outcome) => `${outcome.name}: got ${outcome.actual ?? "nothing"}, wanted ${[...acceptable(outcome.expected)].map((value) => value ?? "nothing").join(" or ")}`)
    .join("; ");
}

/** Whether a field's expectations allow leaving it unmapped and nothing else. */
export function expectsNothing(expectation: Expectation): boolean {
  const set = acceptable(expectation);
  return set.size === 1 && set.has(null);
}
