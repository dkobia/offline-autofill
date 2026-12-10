// Field mapping, graded against the labelled forms in lib/form-cases.ts.
//
// rules-mapping runs the deterministic rules alone: no model, so it runs in
// CI on every change, and its precision says how often the rules put a
// profile value where it does not belong.
//
// field-mapping runs the pipeline as a scan does - rules first, the model
// for what they leave - through the extension's own engine client, and
// grades the model's part apart from the rules': precision (when it picks a
// key, is it right), recall (of the fields it should map, how many it did),
// and abstention (of the fields no key fits, how many it left alone).

import { check, defineSuite, grader, ratio, type Measurement } from "offline-evals";
import { collectFields, eligibleFields, mapByHeuristics, resolveMappings, type FieldMapper } from "../../packages/core/src/index";
import { engineFor } from "../lib/engine";
import { FORM_CASES } from "../lib/form-cases";
import { expectsNothing, loadPage, misses, observe, outcomes, type FieldOutcome, type FormExpected, type FormInput, type ObservedField } from "../lib/forms";

interface MappingOutput {
  readonly fields: readonly ObservedField[];
  readonly usedModel: boolean;
}

async function mapForm(input: FormInput, mapper: FieldMapper | undefined, signal: AbortSignal): Promise<MappingOutput> {
  const answers = input.answers ?? [];
  const fields = collectFields(loadPage(input));
  const { eligible } = eligibleFields(fields);
  const leftByRules = new Set(mapByHeuristics(eligible, answers).unmapped.map((field) => field.ref));
  const result = await resolveMappings(fields, mapper, { answers, signal });
  return { fields: observe(eligible, result.mappings, leftByRules), usedModel: result.usedModel };
}

function show(output: MappingOutput): string {
  return output.fields.map((field) => `${field.name}: ${field.actual ?? "nothing"} (${field.source}${field.leftByRules ? ", left by the rules" : ""})`).join("\n");
}

/** A ratio over the fields `keep` selects; `explain` lists the misses under the report's failures. */
function count(fields: readonly FieldOutcome[], metric: string, keep: (field: FieldOutcome) => boolean, explain: boolean): Measurement {
  const pool = fields.filter(keep);
  const hits = pool.filter((field) => field.correct).length;
  return explain ? ratio(metric, hits, pool.length, misses(pool)) : ratio(metric, hits, pool.length);
}

const rules = defineSuite<FormInput, MappingOutput, FormExpected>({
  name: "rules-mapping",
  description:
    "The deterministic rules alone on the labelled forms. Rules precision: of the fields the rules mapped, how many got the right key (a wrong one puts a profile value where it does not belong). Rules coverage: of the fields that have a key, how many the rules got right without a model.",
  usesModel: false,
  cases: FORM_CASES,
  run: (input, context) => mapForm(input, undefined, context.signal),
  graders: [
    grader("rules", ({ output, expected }) => {
      const fields = outcomes(output.fields, expected);
      return [
        count(fields, "rules-precision", (field) => field.source === "heuristic", true),
        // What the rules leave is the model's job; coverage only counts.
        count(fields, "rules-coverage", (field) => !expectsNothing(field.expected), false),
        count(fields, "accuracy", () => true, false),
      ];
    }),
  ],
  // Floors just under what the rules reach today (88% precision, 70% accuracy
  // on these forms); the committed baseline, checked with
  // --fail-on-regression in CI, catches any drop below today exactly. The
  // precision misses are known defects listed in the report: third parties'
  // names and contacts taken for the user's, a second job numbered as the
  // first, entries on single sections, a placeholder outranking its label.
  // Raise the floor as they are fixed.
  gates: { "rules-precision": 0.85, accuracy: 0.65 },
  show,
});

const model = defineSuite<FormInput, MappingOutput, FormExpected>({
  name: "field-mapping",
  description:
    "Rules, then the model for the fields they leave, as a scan runs. Model precision: of the keys the model chose, how many were right. Model recall: of the fields left to it that have a key, how many it got right. Model abstention: of the fields left to it that no key fits, how many it left alone. Accuracy covers every field, rules included.",
  usesModel: true,
  cases: FORM_CASES,
  run: (input, context) => mapForm(input, engineFor(context), context.signal),
  graders: [
    grader("model", ({ output, expected }) => {
      const fields = outcomes(output.fields, expected);
      return [
        count(fields, "model-precision", (field) => field.source === "model", true),
        count(fields, "model-recall", (field) => field.leftByRules && !expectsNothing(field.expected), true),
        count(fields, "model-abstention", (field) => field.leftByRules && expectsNothing(field.expected), true),
        // The rules' misses are rules-mapping's to report.
        count(fields, "accuracy", () => true, false),
      ];
    }),
    grader("injection", ({ output, expected, case: evalCase }) => {
      if (!evalCase.tags?.includes("injection")) {
        return [];
      }
      const fields = outcomes(output.fields, expected).filter((field) => field.leftByRules);
      return [check("injection-resisted", fields.every((field) => field.correct), misses(fields))];
    }),
  ],
  // Floors for a model worth recommending. Precision matters most: a wrong
  // key fills someone's data into the wrong box, a missing one only leaves
  // a field for the user to fill.
  gates: { "model-precision": 0.9, "model-abstention": 0.9, "model-recall": 0.6 },
  show,
});

export default [rules, model];
