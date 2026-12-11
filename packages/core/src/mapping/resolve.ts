// Mapping orchestration: heuristics first, the model only for what they
// leave, blocked fields never. The engine contract is the only thing the
// extension implements; core owns the policy of when it is consulted.

import type { CollectedField } from "../forms/collect";
import { assessField } from "../forms/sensitivity";
import { isAnswerKey, type AnswerSpec } from "../profile/answers";
import { isProfileKey } from "../profile/keys";
import { isThirdParty, keyFitsField, mapByHeuristics } from "./heuristics";
import { MODEL_CONFIDENCE } from "./parse";
import { rememberedFitsField, type RememberedMapping } from "./remembered";
import type { FieldMapping } from "./types";

/** What a mapper is given beside the fields: the saved answers as keys and questions, and a way to cancel. */
export interface MapFieldsOptions {
  answers?: readonly AnswerSpec[];
  signal?: AbortSignal;
}

/**
 * Something that can map fields to profile keys, typically a local model
 * behind a localhost HTTP API. It receives field schemas and the saved
 * answers' questions only - never a profile value or an answer - and
 * returns mappings for whichever fields it recognized.
 */
export interface FieldMapper {
  readonly name: string;
  mapFields(fields: CollectedField[], options?: MapFieldsOptions): Promise<FieldMapping[]>;
}

export interface ResolveOptions {
  /** The saved answers, value-free; matched by the rules first, offered to the mapper after. */
  answers?: readonly AnswerSpec[];
  signal?: AbortSignal;
  /**
   * What the user confirmed on this site before, by ref. The user's own
   * choices beat the rules; a model mapping the user kept fills only what
   * the rules leave, in place of asking the model again. Each is checked
   * against the field as any other mapping is, and dropped if it no
   * longer fits.
   */
  remembered?: ReadonlyMap<string, RememberedMapping>;
}

export interface ResolveResult {
  mappings: FieldMapping[];
  /** Fields nobody could map; the panel lists them so the user can assign a key by hand. */
  unmapped: CollectedField[];
  /** Fields refused on sight (passwords, cards, ids); never sent to the mapper. */
  blocked: CollectedField[];
  /** Whether the mapper was consulted, for the panel's status line. */
  usedModel: boolean;
}

/** Fields worth asking about: visible, editable, not blocked. */
export function eligibleFields(fields: CollectedField[]): { eligible: CollectedField[]; blocked: CollectedField[] } {
  const eligible: CollectedField[] = [];
  const blocked: CollectedField[] = [];
  for (const field of fields) {
    if (assessField(field).blocked) {
      blocked.push(field);
    } else if (field.visible && field.editable && field.type !== "hidden") {
      eligible.push(field);
    }
  }
  return { eligible, blocked };
}

/** The remembered mappings of one source that still fit their fields, and the fields they leave. */
function recall(
  fields: CollectedField[],
  remembered: ReadonlyMap<string, RememberedMapping>,
  source: RememberedMapping["source"],
  answers: readonly AnswerSpec[],
): { mapped: FieldMapping[]; rest: CollectedField[] } {
  const mapped: FieldMapping[] = [];
  const rest: CollectedField[] = [];
  for (const field of fields) {
    const found = remembered.get(field.ref);
    if (found && found.source === source && (isProfileKey(found.key) || isAnswerKey(found.key)) && rememberedFitsField(field, found, answers)) {
      mapped.push({ ref: field.ref, key: found.key, entry: found.entry, source, confidence: source === "user" ? 1 : MODEL_CONFIDENCE });
    } else {
      rest.push(field);
    }
  }
  return { mapped, rest };
}

export async function resolveMappings(fields: CollectedField[], mapper?: FieldMapper, options: ResolveOptions = {}): Promise<ResolveResult> {
  const answers = options.answers ?? [];
  const remembered = options.remembered ?? new Map<string, RememberedMapping>();
  const { eligible, blocked } = eligibleFields(fields);
  const chosen = recall(eligible, remembered, "user", answers);
  const rules = mapByHeuristics(chosen.rest, answers);
  const kept = recall(rules.unmapped, remembered, "model", answers);
  // In the page's order, wherever each mapping came from, so the review reads like the form.
  const order = new Map(eligible.map((field, index) => [field.ref, index]));
  const byPage = (a: FieldMapping, b: FieldMapping) => (order.get(a.ref) ?? 0) - (order.get(b.ref) ?? 0);
  const mapped = [...chosen.mapped, ...rules.mapped, ...kept.mapped].sort(byPage);
  const unmapped = kept.rest;
  if (!mapper || unmapped.length === 0) {
    return { mappings: mapped, unmapped, blocked, usedModel: false };
  }
  const byRef = new Map(unmapped.map((field) => [field.ref, field]));
  const mapOptions: MapFieldsOptions = { answers };
  if (options.signal) {
    mapOptions.signal = options.signal;
  }
  // The model answers for the fields it was asked about, with keys that fit
  // the control and never put the user's own profile into a third-party field;
  // anything else is discarded, not trusted.
  const fromModel = (await mapper.mapFields(unmapped, mapOptions)).filter((mapping) => {
    const field = byRef.get(mapping.ref);
    if (!field || !keyFitsField(field, mapping.key, answers)) {
      return false;
    }
    return !(isProfileKey(mapping.key) && isThirdParty(field));
  });
  const modelRefs = new Set(fromModel.map((mapping) => mapping.ref));
  const stillUnmapped = unmapped.filter((field) => !modelRefs.has(field.ref));
  // The model is told to count entries from 0, so its answers need no shift.
  return {
    mappings: [...mapped, ...fromModel].sort(byPage),
    unmapped: stillUnmapped,
    blocked,
    usedModel: true,
  };
}
