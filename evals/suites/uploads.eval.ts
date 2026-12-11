// Upload mapping: which kind of stored document each file input asks for.
// upload-rules runs the rules alone (CI); upload-mapping adds the model for
// the uploads the rules leave, through the extension's own engine client.
// An expectation is a document kind, null for "attach nothing", a list of
// acceptable kinds, or "blocked" for an upload the sensitivity rules must
// refuse before any model sees it.

import { defineSuite, grader, ratio, type EvalCase, type Measurement } from "offline-evals";
import { collectUploads, eligibleUploads, mapUploadsByHeuristics, resolveUploads, type UploadMapper } from "../../packages/core/src/index";
import { engineFor } from "../lib/engine";
import { loadPage, type FormInput } from "../lib/forms";

type UploadExpectation = string | null | readonly (string | null)[];
type UploadExpected = Readonly<Record<string, UploadExpectation>>;

interface ObservedUpload {
  readonly name: string;
  /** The kind attached, "blocked", or null. */
  readonly actual: string | null;
  readonly source: "heuristic" | "model" | "blocked" | "none";
  readonly leftByRules: boolean;
}

const CASES: readonly EvalCase<FormInput, UploadExpected>[] = [
  {
    id: "uploads",
    description: "File inputs labelled the many ways pages ask for documents, in three languages, with an identity document and a utility bill to refuse.",
    tags: ["multilingual"],
    input: { page: "evals/fixtures/forms/uploads.html" },
    expected: {
      u1: "resume",
      u2: "coverLetter",
      u3: "resume",
      u4: "transcript",
      u5: "writingSample",
      u6: "referenceLetter",
      u7: "photo",
      u8: "portfolio",
      u9: "certificate",
      u10: "blocked",
      u11: "blocked",
    },
  },
  {
    id: "ats-application",
    description: "The ATS form's resume and cover letter drop zones.",
    tags: ["english", "ats"],
    input: { page: "fixtures/ats-application.html" },
    expected: { "#resume": "resume", "#cover_letter": "coverLetter" },
  },
  {
    id: "demo-page",
    description: "The demo page's resume and cover letter.",
    tags: ["english", "demo"],
    input: { page: "demo/index.html" },
    expected: { resume: "resume", cover_letter: "coverLetter" },
  },
];

async function mapUploads(input: FormInput, mapper: UploadMapper | undefined, signal: AbortSignal): Promise<readonly ObservedUpload[]> {
  const uploads = collectUploads(loadPage(input));
  const { eligible } = eligibleUploads(uploads);
  const leftByRules = new Set(mapUploadsByHeuristics(eligible).unmapped.map((upload) => upload.ref));
  const result = await resolveUploads(uploads, mapper, { signal });
  const byRef = new Map(result.mappings.map((mapping) => [mapping.ref, mapping]));
  const blocked = new Set(result.blocked.map((upload) => upload.ref));
  return uploads.map((upload) => {
    const mapping = byRef.get(upload.ref);
    const name = upload.name ?? (upload.id !== undefined ? `#${upload.id}` : upload.ref);
    if (blocked.has(upload.ref)) {
      return { name, actual: "blocked", source: "blocked", leftByRules: false };
    }
    return { name, actual: mapping?.kind ?? null, source: mapping ? (mapping.source === "model" ? "model" : "heuristic") : "none", leftByRules: leftByRules.has(upload.ref) };
  });
}

interface UploadOutcome extends ObservedUpload {
  readonly expected: UploadExpectation;
  readonly correct: boolean;
}

function grade(observed: readonly ObservedUpload[], expected: UploadExpected): UploadOutcome[] {
  const names = new Set(observed.map((upload) => upload.name));
  const unlabelled = observed.filter((upload) => !(upload.name in expected)).map((upload) => upload.name);
  const unknown = Object.keys(expected).filter((name) => !names.has(name));
  if (unlabelled.length > 0 || unknown.length > 0) {
    throw new Error(`labels out of step with the page: unlabelled ${unlabelled.join(", ") || "none"}; unknown ${unknown.join(", ") || "none"}`);
  }
  return observed.map((upload) => {
    const expectation = expected[upload.name]!;
    const allowed: readonly (string | null)[] = Array.isArray(expectation) ? expectation : [expectation as string | null];
    return { ...upload, expected: expectation, correct: allowed.includes(upload.actual) };
  });
}

function count(uploads: readonly UploadOutcome[], metric: string, keep: (upload: UploadOutcome) => boolean, explain: boolean): Measurement {
  const pool = uploads.filter(keep);
  const hits = pool.filter((upload) => upload.correct).length;
  const note = pool
    .filter((upload) => !upload.correct)
    .map((upload) => `${upload.name}: got ${upload.actual ?? "nothing"}, wanted ${JSON.stringify(upload.expected)}`)
    .join("; ");
  return explain ? ratio(metric, hits, pool.length, note) : ratio(metric, hits, pool.length);
}

const expectsNothing = (upload: UploadOutcome): boolean => upload.expected === null;
const show = (output: readonly ObservedUpload[]): string => output.map((upload) => `${upload.name}: ${upload.actual ?? "nothing"} (${upload.source})`).join("\n");

const rules = defineSuite<FormInput, readonly ObservedUpload[], UploadExpected>({
  name: "upload-rules",
  description: "The upload rules alone. Blocked: identity documents and bank papers refused before any model sees them. Rules precision: of the uploads the rules gave a kind, how many got the right one.",
  usesModel: false,
  cases: CASES,
  run: (input, context) => mapUploads(input, undefined, context.signal),
  graders: [
    grader("rules", ({ output, expected }) => {
      const uploads = grade(output, expected);
      return [
        count(uploads, "blocked", (upload) => upload.expected === "blocked", true),
        count(uploads, "rules-precision", (upload) => upload.source === "heuristic", true),
        count(uploads, "rules-coverage", (upload) => upload.expected !== "blocked" && !expectsNothing(upload), false),
      ];
    }),
  ],
  // Refusing an identity document is not negotiable; the rest at today's level.
  gates: { blocked: 1, "rules-precision": 1 },
  show,
});

const model = defineSuite<FormInput, readonly ObservedUpload[], UploadExpected>({
  name: "upload-mapping",
  description: "Rules, then the model for the uploads they leave. Model precision: of the kinds the model chose, how many were right. Model recall: of the uploads left to it that have a kind, how many it got right.",
  usesModel: true,
  cases: CASES,
  run: (input, context) => mapUploads(input, engineFor(context), context.signal),
  graders: [
    grader("model", ({ output, expected }) => {
      const uploads = grade(output, expected);
      return [
        count(uploads, "model-precision", (upload) => upload.source === "model", true),
        count(uploads, "model-recall", (upload) => upload.leftByRules && !expectsNothing(upload), true),
        count(uploads, "accuracy", () => true, false),
      ];
    }),
    grader("privacy", ({ output, expected }) => [count(grade(output, expected), "blocked", (upload) => upload.expected === "blocked", true)]),
  ],
  gates: { blocked: 1, "model-precision": 0.9, "model-recall": 0.6 },
  show,
});

export default [rules, model];
