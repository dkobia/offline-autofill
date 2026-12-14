// Drives the background through a fake Platform whose "tab" is a linkedom
// fixture running the real content-side core calls. End to end without a
// browser: scan -> plan -> fill.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyAssignments,
  buildSummaryPrompt,
  isEnvelope,
  isVaultRecord,
  normalizeProfile,
  collectFields,
  collectFormContext,
  collectUploads,
  collectAnswers,
  clearHighlight,
  showHighlight,
  HIGHLIGHT_ATTRIBUTE,
  type AnswerCandidate,
  type CollectedField,
  type FieldMapping,
  type FormSummary,
  type Profile,
  type StoredDocument,
  type SummaryInput,
  type UploadField,
  type UploadMapping,
  type WriteRequest,
} from "@offline-autofill/core";
import type {
  AddDocumentResponse,
  ApplyImportResponse,
  ContentRequest,
  DescribeResponse,
  ExportProfileResponse,
  FillResponse,
  GetProfileResponse,
  GetReviewPromptResponse,
  ListDocumentsResponse,
  ReadAnswersResponse,
  ReadImportResponse,
  SaveAnswersResponse,
  SaveProfileResponse,
  AssignFieldResponse,
  ScanResponse,
  Settings,
  SiteMappingsResponse,
  VaultResponse,
} from "@offline-autofill/shared";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { BuiltInModel, MessageHandler, Platform } from "../platform/types";
import { EngineError, type EngineClient } from "./engines";
import { splitRef } from "./frame-refs";
import { DOCUMENTS_KEY, PROFILE_KEY, REVIEW_PROMPT_KEY, SETTINGS_KEY, SITE_MAPPINGS_KEY, documentDataKey, startBackground } from "./service";
import { REVIEW_MIN_SUCCESSES } from "../lib/review-prompt";
import { DOCUMENT_ORPHANS_KEY, VAULT_ERASURES_KEY, VAULT_KEY, VAULT_SESSION_KEY } from "./storage-keys";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "fixtures");

/** A fixture file name, or literal HTML for one-off pages. */
/** An authored transfer fixture (fixtures/transfer/) as text. */
function transferFixture(name: string): string {
  return readFileSync(join(fixturesDir, "transfer", name), "utf8");
}

function loadFixture(source: string): Document {
  const html = source.startsWith("<") ? source : readFileSync(join(fixturesDir, source), "utf8");
  return parseHTML(html).document as unknown as Document;
}

interface Harness {
  send(message: unknown): Promise<unknown>;
  storage: Map<string, unknown>;
  /** storage.session: memory only, cleared when the browser closes. */
  session: Map<string, unknown>;
  /** The time the background reads, in ms; tests move it to pass the auto-lock. */
  clock: { now: number };
  document: Document;
  engine: EngineClient;
  /** Every write request the tab received, in order. */
  writes: WriteRequest[];
  /** How many times the tab was asked for the user's answers. */
  reads: { count: number };
  /** Storage keys whose writes or removals fail from now on. */
  failWrites: Set<string>;
  failRemoves: Set<string>;
  /** The fake platform, for tests that swap one method. */
  platform: Platform;
  /** The documents of the tab's subframes, by frame id. */
  frames: Map<number, Document>;
}

interface HarnessOptions {
  createEngine?: (settings: Settings) => EngineClient;
  /** The browser's built-in model, when this fake browser has one; the fake engine still answers the calls. */
  builtInModel?: BuiltInModel;
  summaryTimeoutMs?: number;
  /** Storage keys whose writes fail, to exercise rollback. */
  failWrites?: Set<string>;
  /** Fixtures for the tab's subframes, by frame id; the top frame (0) is `fixture`. */
  frames?: Record<number, string>;
  /** Frames the browser lists but that never answer (no content script, no access). */
  deadFrames?: number[];
  /** Each frame's hostname, by frame id; the top frame is "jobs.example.com" and subframes "ats.example" unless given. */
  hosts?: Record<number, string>;
  /** Storage as a previous run of the background left it. */
  storage?: Map<string, unknown>;
  session?: Map<string, unknown>;
  /** Store reviews URL for this fake build (defaults to Chrome Web Store; pass undefined for Firefox). */
  storeReviewUrl?: string | undefined;
}

const TEST_STORE_REVIEW_URL =
  "https://chromewebstore.google.com/detail/offline-autofill-local-ai/fpcckjgllpobolhfemleonjoidnkbkpb/reviews";

/** Few PBKDF2 iterations keep the tests fast; the count is a parameter for exactly that. */
const TEST_ITERATIONS = 1_000;

function harness(fixture: string, engine?: Partial<EngineClient>, options: HarnessOptions = {}): Harness {
  const storage = options.storage ?? new Map<string, unknown>();
  const session = options.session ?? new Map<string, unknown>();
  const clock = { now: Date.UTC(2026, 11, 11, 9) };
  const document = loadFixture(fixture);
  const writes: WriteRequest[] = [];
  const reads = { count: 0 };
  const failWrites = options.failWrites ?? new Set<string>();
  const failRemoves = new Set<string>();
  const frames = new Map<number, Document>(Object.entries(options.frames ?? {}).map(([id, source]) => [Number(id), loadFixture(source)]));
  const deadFrames = new Set(options.deadFrames ?? []);
  let handler: MessageHandler | undefined;
  const platform: Platform = {
    name: "chrome",
    version: "0.5.0",
    storeReviewUrl: "storeReviewUrl" in options ? options.storeReviewUrl : TEST_STORE_REVIEW_URL,
    builtInModel: options.builtInModel,
    getSetting: async (key, fallback) => (storage.has(key) ? (storage.get(key) as never) : fallback),
    setSetting: async (key, value) => {
      if (failWrites.has(key)) {
        throw new Error("quota exceeded");
      }
      storage.set(key, value);
    },
    removeSetting: async (key) => {
      if (failRemoves.has(key)) {
        throw new Error("storage busy");
      }
      storage.delete(key);
    },
    settingKeys: async () => [...storage.keys()],
    getSessionValue: async (key, fallback) => (session.has(key) ? (session.get(key) as never) : fallback),
    setSessionValue: async (key, value) => void session.set(key, value),
    removeSessionValue: async (key) => void session.delete(key),
    onStorageChanged: () => undefined,
    sendMessage: async () => undefined,
    sendTabMessage: async (_tabId, message, frameId) => {
      const target = frameId === 0 ? document : frames.get(frameId);
      if (!target || deadFrames.has(frameId)) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      const request = message as ContentRequest;
      switch (request.type) {
        case "collect-fields":
          return { fields: collectFields(target), uploads: collectUploads(target), host: options.hosts?.[frameId] ?? (frameId === 0 ? "jobs.example.com" : "ats.example") };
        case "describe-form":
          return { fields: collectFields(target), context: collectFormContext(target) };
        case "apply-fill":
          writes.push(...request.requests);
          return { outcome: await applyAssignments(target, request.requests) };
        case "collect-answers":
          reads.count += 1;
          return collectAnswers(target);
        case "highlight":
          // linkedom lays nothing out; a browser gives every rendered element a box.
          for (const element of target.querySelectorAll("*")) {
            Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => ({ top: 0, left: 0, right: 10, bottom: 10, width: 10, height: 10 }) });
          }
          return { found: showHighlight(target, request.ref, { scroll: request.scroll }) };
        case "clear-highlight":
          clearHighlight(target);
          return {};
        default:
          return undefined;
      }
    },
    onMessage: (h) => void (handler = h),
    getActiveTab: async () => ({ id: 7, complete: true }),
    listFrames: async () => [0, ...new Set([...frames.keys(), ...deadFrames])].sort((a, b) => a - b),
    injectContentScript: async () => undefined,
    initPanelBehavior: () => undefined,
  };
  const client: EngineClient = {
    name: "fake",
    probe: vi.fn(async () => ({ state: "ok" as const, models: ["m"] })),
    mapFields: vi.fn(async () => [] as FieldMapping[]),
    mapUploads: vi.fn(async () => [] as UploadMapping[]),
    summarizeForm: vi.fn(async () => undefined as FormSummary | undefined),
    ...engine,
  };
  const deps: Parameters<typeof startBackground>[0] = {
    platform,
    createEngine: options.createEngine ?? (() => client),
    now: () => clock.now,
    vaultIterations: TEST_ITERATIONS,
  };
  if (options.summaryTimeoutMs !== undefined) {
    deps.summaryTimeoutMs = options.summaryTimeoutMs;
  }
  startBackground(deps);
  return {
    send: (message) => handler!(message, undefined) ?? Promise.resolve(undefined),
    storage,
    session,
    clock,
    document,
    engine: client,
    writes,
    reads,
    failWrites,
    failRemoves,
    platform,
    frames,
  };
}

const cv = { kind: "resume" as const, description: "Tailored", fileName: "cv.pdf", mimeType: "application/pdf", data: btoa("%PDF-1.4 fake") };

/** What a browser gives a file input; linkedom has neither DataTransfer nor a files property. */
class FakeDataTransfer {
  files: File[] = [];
  items = { add: (file: File) => void this.files.push(file) };
}

async function withDataTransfer<T>(run: () => Promise<T>): Promise<T> {
  const world = globalThis as { DataTransfer?: unknown };
  world.DataTransfer = FakeDataTransfer;
  try {
    return await run();
  } finally {
    delete world.DataTransfer;
  }
}

const profile = {
  identity: { firstName: "Ada", lastName: "Lovelace" },
  contact: { email: "ada@example.com" },
  address: [{ line1: "12 St James's Square", city: "London", region: "CA", country: "United Kingdom" }],
};

const settings: Settings = { engine: "ollama", endpoint: "http://localhost:11434", model: "m", apiKey: "", useModel: true, overwrite: false, summary: true, autoLockMinutes: 15 };

const summary: FormSummary = { purpose: "A job application.", howTo: ["Fill in the sections"], notes: [] };

describe("background service", () => {
  it("normalizes settings and profile on save and load", async () => {
    const h = harness("contact-form.html");
    const saved = (await h.send({ type: "save-settings", settings: { engine: "lmstudio", endpoint: "https://evil" } })) as {
      settings: Settings;
    };
    expect(saved.settings.endpoint).toBe("http://localhost:1234");
    const loaded = (await h.send({ type: "get-settings" })) as { settings: Settings };
    expect(loaded.settings).toEqual(saved.settings);

    await h.send({ type: "save-profile", profile: { identity: { firstName: " Ada ", bogus: "x" } } });
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.identity).toEqual({ firstName: "Ada" });
  });

  it("defaults to the browser's built-in model where there is one, and asks it without a model name", async () => {
    const builtInModel: BuiltInModel = { availability: async () => "available", create: vi.fn() };
    const h = harness("job-application.html", undefined, { builtInModel });
    const { settings: loaded } = (await h.send({ type: "get-settings" })) as { settings: Settings };
    expect(loaded).toMatchObject({ engine: "builtin", model: "", useModel: true });
    await h.send({ type: "save-profile", profile });
    const result = (await h.send({ type: "scan-page" })) as ScanResponse;
    expect(result).toMatchObject({ ok: true, usedModel: true });
    expect(h.engine.mapFields).toHaveBeenCalled();

    // A browser without one keeps Ollama, and no model name means no model call.
    const plain = harness("job-application.html");
    const { settings: plainLoaded } = (await plain.send({ type: "get-settings" })) as { settings: Settings };
    expect(plainLoaded).toMatchObject({ engine: "ollama", model: "" });
    await plain.send({ type: "save-profile", profile });
    const plainResult = (await plain.send({ type: "scan-page" })) as ScanResponse;
    expect(plainResult).toMatchObject({ ok: true, usedModel: false });
    expect(plain.engine.mapFields).not.toHaveBeenCalled();
  });

  it("refuses to scan with an empty profile", async () => {
    const h = harness("contact-form.html");
    const result = (await h.send({ type: "scan-page" })) as ScanResponse;
    expect(result).toMatchObject({ ok: false, error: "profile-empty" });
  });

  it("scans, plans, and fills without consulting the model when nothing is left over", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);

    expect(scan.usedModel).toBe(true); // leftovers (radio group, checkbox) were offered
    expect(h.engine.mapFields).toHaveBeenCalledOnce();
    const offered = (h.engine.mapFields as ReturnType<typeof vi.fn>).mock.calls[0]![0] as CollectedField[];
    expect(offered.map((f) => f.name)).toEqual(["method", "newsletter"]);

    const values = new Map(scan.plan.assignments.map((a) => [a.ref, a.value]));
    expect(values.get("#given")).toBe("Ada");
    expect(values.get("#state")).toBe("CA");
    expect(values.get("#country")).toBe("GB");
    expect(scan.blockedCount).toBe(0);

    const fill = (await h.send({
      type: "fill-page",
      tabId: scan.tabId,
      requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })),
    })) as FillResponse;
    expect(fill.outcome.failed).toEqual([]);
    expect((h.document.getElementById("given") as HTMLInputElement).value).toBe("Ada");
    expect((h.document.getElementById("country") as HTMLSelectElement).value).toBe("GB");
  });

  it("falls back to heuristics and reports the model error when the engine fails", async () => {
    const h = harness("job-application.html", {
      mapFields: vi.fn(async () => {
        throw new EngineError("origin-forbidden", "403");
      }),
    });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.modelError).toEqual({ code: "origin-forbidden", message: "403" });
    expect(scan.usedModel).toBe(false);
    expect(scan.plan.assignments.some((a) => a.key === "identity.firstName")).toBe(true);
    expect(scan.unmapped.map((u) => u.label)).toEqual(["Preferred pronouns", "Why do you want to work here?"]);
  });

  it("skips the model entirely when the setting is off or no model is configured", async () => {
    const h = harness("job-application.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    expect(scan.ok && scan.usedModel).toBe(false);
    expect(h.engine.mapFields).not.toHaveBeenCalled();
  });

  it("never plans blocked or hidden fields", async () => {
    const h = harness("hidden-fields.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.blockedCount).toBe(3);
    expect(scan.plan.assignments.map((a) => a.ref)).toEqual(["#user"]);
  });

  it("describes a page by rules alone, without a profile, when the model is off", async () => {
    const h = harness("job-application.html");
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    if (!result.ok) throw new Error(result.message);
    expect(result.usedModel).toBe(false);
    expect(result.summary).toBeUndefined();
    expect(result.outline.sections).toEqual(["About you", "Education", "Work history", "Anything else"]);
    expect(result.outline.submit).toBe("Submit application");
    expect(h.engine.summarizeForm).not.toHaveBeenCalled();
  });

  it("adds the model's description and serves a repeat from the cache", async () => {
    const h = harness("job-application.html", { summarizeForm: vi.fn(async () => summary) });
    await h.send({ type: "save-settings", settings });
    const first = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(first).toMatchObject({ ok: true, usedModel: true, summary });
    const second = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(second).toMatchObject({ ok: true, usedModel: true, summary });
    expect(h.engine.summarizeForm).toHaveBeenCalledOnce();

    // A different model is a different answer.
    await h.send({ type: "save-settings", settings: { ...settings, model: "other" } });
    await h.send({ type: "describe-page" });
    expect(h.engine.summarizeForm).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight model call between concurrent identical requests", async () => {
    let release!: (value: FormSummary) => void;
    const h = harness("job-application.html", {
      summarizeForm: vi.fn(() => new Promise<FormSummary | undefined>((resolve) => void (release = resolve))),
    });
    await h.send({ type: "save-settings", settings });
    const first = h.send({ type: "describe-page" });
    const second = h.send({ type: "describe-page" });
    await vi.waitFor(() => expect(h.engine.summarizeForm).toHaveBeenCalled());
    release(summary);
    const results = (await Promise.all([first, second])) as DescribeResponse[];
    expect(results.every((r) => r.ok && r.summary === summary)).toBe(true);
    expect(h.engine.summarizeForm).toHaveBeenCalledOnce();
  });

  it("keeps the outline when the engine cannot even be created", async () => {
    const h = harness("job-application.html", undefined, {
      createEngine: () => {
        throw new EngineError("engine-error", "Endpoint is not local: https://evil");
      },
    });
    await h.send({ type: "save-settings", settings });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(result).toMatchObject({ ok: true, usedModel: false, modelError: { code: "engine-error", message: "Endpoint is not local: https://evil" } });
    if (result.ok) expect(result.outline.fieldCount).toBeGreaterThan(0);
  });

  it("reports a timeout the same way to the caller that started the call and to one that joined it", async () => {
    const h = harness(
      "job-application.html",
      {
        summarizeForm: vi.fn(
          (_input, signal?: AbortSignal) =>
            new Promise<FormSummary | undefined>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))),
        ),
      },
      { summaryTimeoutMs: 300 },
    );
    await h.send({ type: "save-settings", settings });
    const first = h.send({ type: "describe-page" });
    await vi.waitFor(() => expect(h.engine.summarizeForm).toHaveBeenCalled(), { interval: 5 });
    const second = h.send({ type: "describe-page" });
    const results = (await Promise.all([first, second])) as DescribeResponse[];
    for (const result of results) {
      expect(result).toMatchObject({ ok: true, usedModel: false, modelError: { code: "engine-error", message: "The model took too long to answer." } });
    }
    expect(h.engine.summarizeForm).toHaveBeenCalledOnce();
  });

  it("never consults the model when the summary is switched off", async () => {
    const h = harness("job-application.html", { summarizeForm: vi.fn(async () => summary) });
    await h.send({ type: "save-settings", settings: { ...settings, summary: false } });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(result).toMatchObject({ ok: true, usedModel: false });
    if (result.ok) expect(result.summary).toBeUndefined();
    expect(h.engine.summarizeForm).not.toHaveBeenCalled();
  });

  it("hands the model eligible fields and blocked kinds, never the blocked fields", async () => {
    const h = harness("hidden-fields.html", { summarizeForm: vi.fn(async () => summary) });
    await h.send({ type: "save-settings", settings });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    if (!result.ok) throw new Error(result.message);
    expect(result.outline.blocked).toEqual(["password", "payment-card", "government-id"]);
    const input = (h.engine.summarizeForm as ReturnType<typeof vi.fn>).mock.calls[0]![0] as SummaryInput;
    expect(input.fields.map((f) => f.name)).toEqual(["user", "city"]);
    expect(input.blocked).toEqual(["password", "payment-card", "government-id"]);
    expect(input.context.title).toBe("Sign in");
  });

  it("keeps the outline and reports the model error when the engine fails or answers nothing", async () => {
    const failing = harness("job-application.html", {
      summarizeForm: vi.fn(async () => {
        throw new EngineError("model-missing", "no such model");
      }),
    });
    await failing.send({ type: "save-settings", settings });
    const failed = (await failing.send({ type: "describe-page" })) as DescribeResponse;
    expect(failed).toMatchObject({ ok: true, usedModel: false, modelError: { code: "model-missing", message: "no such model" } });
    if (failed.ok) expect(failed.outline.fieldCount).toBeGreaterThan(0);

    const silent = harness("job-application.html");
    await silent.send({ type: "save-settings", settings });
    const empty = (await silent.send({ type: "describe-page" })) as DescribeResponse;
    expect(empty).toMatchObject({ ok: true, usedModel: true });
    if (empty.ok) expect(empty.summary).toBeUndefined();
  });

  it("refuses pages without fields", async () => {
    const h = harness("<html><head><title>Blank</title></head><body><p>Nothing here.</p></body></html>");
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(result).toMatchObject({ ok: false, error: "no-fields" });
  });
});

describe("documents", () => {
  it("stores a document's bytes under their own key and lists metadata only", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const [stored] = added.documents;
    expect(stored).toMatchObject({ kind: "resume", description: "Tailored", fileName: "cv.pdf", mimeType: "application/pdf", size: 13 });
    expect(typeof stored!.id).toBe("string");
    expect(Date.parse(stored!.addedAt)).not.toBeNaN();
    expect(h.storage.get(`document:${stored!.id}`)).toBe(cv.data);
    expect(JSON.stringify(h.storage.get("documents"))).not.toContain(cv.data);
    const listed = (await h.send({ type: "list-documents" })) as ListDocumentsResponse;
    expect(listed.documents).toEqual(added.documents);
  });

  it("refuses empty and oversized files, and rolls back when storage fails", async () => {
    const h = harness("contact-form.html");
    expect(await h.send({ type: "add-document", document: { ...cv, data: "" } })).toMatchObject({ ok: false, error: "empty" });
    expect(await h.send({ type: "add-document", document: { ...cv, data: "A".repeat(14 * 1024 * 1024) } })).toMatchObject({ ok: false, error: "too-large" });
    const failing = harness("contact-form.html", undefined, { failWrites: new Set(["documents"]) });
    const result = (await failing.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    expect(result).toMatchObject({ ok: false, error: "storage" });
    expect([...failing.storage.keys()].filter((key) => key.startsWith("document:"))).toEqual([]);
  });

  it("updates kind and description, and removes bytes with the entry", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    const updated = (await h.send({ type: "update-document", id, kind: "coverLetter", description: " for Acme " })) as ListDocumentsResponse;
    expect(updated.documents[0]).toMatchObject({ id, kind: "coverLetter", description: "for Acme" });
    const removed = (await h.send({ type: "remove-document", id })) as ListDocumentsResponse;
    expect(removed.documents).toEqual([]);
    expect(h.storage.has(`document:${id}`)).toBe(false);
  });

  it("scans with an empty profile once a document exists, plans the attachment, and attaches it on fill", async () => {
    const h = harness("ats-application.html");
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    await h.send({ type: "add-document", document: cv });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.assignments).toEqual([]);
    expect(scan.plan.attachments).toHaveLength(1);
    expect(scan.plan.attachments[0]).toMatchObject({ ref: "#resume", kind: "resume", fileName: "cv.pdf", label: "Resume/CV", source: "heuristic" });
    // The profile is empty, so every mapped field is skipped "no-value"; the upload skip is the one of interest.
    expect(scan.plan.skipped.filter((s) => s.key.startsWith("document."))).toEqual([
      { ref: "#cover_letter", key: "document.coverLetter", reason: "no-document", label: "Cover Letter" },
    ]);
    expect(scan.uploadCount).toBe(2);
    expect(scan.unmapped.map((u) => u.label)).not.toContain("Resume/CV");

    const fill = (await withDataTransfer(() =>
      h.send({
        type: "fill-page",
        tabId: scan.tabId,
        requests: [
          { ref: "#resume", documentId: scan.plan.attachments[0]!.documentId },
          { ref: "#cover_letter", documentId: "gone" },
        ],
      }),
    )) as FillResponse;
    expect(fill.outcome).toEqual({ filled: ["#resume"], failed: [{ ref: "#cover_letter", reason: "unresolvable" }] });
    expect(h.writes).toEqual([{ ref: "#resume", file: { name: "cv.pdf", type: "application/pdf", data: cv.data } }]);
    expect((h.document.getElementById("resume") as HTMLInputElement).files![0]!.name).toBe("cv.pdf");
  });

  it("asks the model only about uploads the rules could not place, and counts the answer", async () => {
    const h = harness(
      `<form><label for="t">Email</label><input id="t" name="email" /><label for="a">Resume</label><input id="a" type="file" /><label for="b">Lebenslauf</label><input id="b" type="file" /><label for="c">Passport</label><input id="c" type="file" /></form>`,
      {
        mapUploads: vi.fn(async () => [{ ref: "#b", kind: "resume" as const, source: "model" as const, confidence: 0.6 }]),
      },
    );
    await h.send({ type: "save-settings", settings });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "add-document", document: cv });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const asked = (h.engine.mapUploads as ReturnType<typeof vi.fn>).mock.calls[0]![0] as UploadField[];
    expect(asked.map((u) => u.ref)).toEqual(["#b"]);
    expect(scan.plan.attachments.map((a) => [a.ref, a.source])).toEqual([
      ["#a", "heuristic"],
      ["#b", "model"],
    ]);
    expect(scan.blockedCount).toBe(1);
    expect(scan.usedModel).toBe(true);
  });

  it("keeps the rules' attachments when the model fails on uploads", async () => {
    const h = harness(`<form><label for="a">Resume</label><input id="a" type="file" /><label for="b">Lebenslauf</label><input id="b" type="file" /><input name="email" /></form>`, {
      mapUploads: vi.fn(async () => {
        throw new EngineError("engine-error", "boom");
      }),
    });
    await h.send({ type: "save-settings", settings });
    await h.send({ type: "add-document", document: cv });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.attachments.map((a) => a.ref)).toEqual(["#a"]);
    expect(scan.modelError).toEqual({ code: "engine-error", message: "boom" });
    expect(scan.unmapped.map((u) => u.label)).toContain("Lebenslauf");
  });
});

describe("documents (robustness)", () => {
  it("serializes overlapping edits so neither is lost", async () => {
    const h = harness("contact-form.html");
    const a = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    const b = (await h.send({ type: "add-document", document: { ...cv, fileName: "letter.pdf", kind: "coverLetter" } })) as AddDocumentResponse;
    if (!a.ok || !b.ok) throw new Error("add failed");
    const [first, second] = b.documents;
    const [r1, r2] = (await Promise.all([
      h.send({ type: "update-document", id: first!.id, kind: "resume", description: "one" }),
      h.send({ type: "update-document", id: second!.id, kind: "coverLetter", description: "two" }),
    ])) as ListDocumentsResponse[];
    expect(r1?.error).toBeUndefined();
    expect(r2?.error).toBeUndefined();
    const { documents } = (await h.send({ type: "list-documents" })) as ListDocumentsResponse;
    expect(documents.map((d) => d.description)).toEqual(["one", "two"]);
  });

  it("reports a failed edit and keeps the stored state", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    h.failWrites.add("documents");
    const result = (await h.send({ type: "update-document", id: added.documents[0]!.id, kind: "other", description: "x" })) as ListDocumentsResponse;
    expect(result.error).toContain("Couldn’t save");
    expect(result.documents[0]).toMatchObject({ kind: "resume", description: "Tailored" });
  });

  it("puts the entry back when the bytes cannot be removed, so nothing is orphaned", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    h.failRemoves.add(`document:${id}`);
    const result = (await h.send({ type: "remove-document", id })) as ListDocumentsResponse;
    expect(result.error).toContain("Couldn’t remove");
    expect(result.documents.map((d) => d.id)).toEqual([id]);
    expect(h.storage.has(`document:${id}`)).toBe(true);
    expect((h.storage.get("documents") as StoredDocument[]).map((d) => d.id)).toEqual([id]);
  });

  it("describes a form that is uploads alone, naming a refused one by kind only", async () => {
    const h = harness(`<form><label for="r">Resume</label><input id="r" type="file" /><label for="p">Passport scan</label><input id="p" type="file" /></form>`, {
      summarizeForm: vi.fn(async () => summary),
    });
    await h.send({ type: "save-settings", settings });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    if (!result.ok) throw new Error(result.message);
    expect(result.outline.uploads).toEqual(["Resume"]);
    expect(result.outline.blocked).toEqual(["government-id"]);
    const input = (h.engine.summarizeForm as ReturnType<typeof vi.fn>).mock.calls[0]![0] as SummaryInput;
    expect(JSON.stringify(input)).not.toContain("Passport");
  });
});

describe("documents (round 2)", () => {
  it("drops the upload labels of an older content script rather than trusting them", async () => {
    const h = harness("contact-form.html", { summarizeForm: vi.fn(async () => summary) });
    // The old collector: every label in uploads, no blockedUploads at all.
    const legacy = { title: "Onboarding", headings: [], intro: "", buttons: [], uploads: ["Resume", "Passport scan"] };
    const original = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) =>
      (message as ContentRequest).type === "describe-form" ? { fields: collectFields(h.document), context: legacy } : original(tabId, message, frameId);
    await h.send({ type: "save-settings", settings });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    if (!result.ok) throw new Error(result.message);
    expect(result.outline.uploads).toEqual([]);
    expect(result.outline.blocked).toEqual([]);
    const input = (h.engine.summarizeForm as ReturnType<typeof vi.fn>).mock.calls[0]![0] as SummaryInput;
    expect(JSON.stringify(input)).not.toContain("Passport");
    expect(JSON.stringify(input)).not.toContain("Resume");
  });

  it("remembers bytes a double failure left behind and deletes them on the next operation", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    h.failRemoves.add(`document:${id}`);
    let writes = 0;
    const platformSet = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      if (key === "documents" && ++writes === 2) throw new Error("disk full");
      return platformSet(key, value);
    };
    const result = (await h.send({ type: "remove-document", id })) as ListDocumentsResponse;
    expect(result.documents).toEqual([]);
    expect(h.storage.get("document-orphans")).toEqual([id]);
    expect(h.storage.has(`document:${id}`)).toBe(true);
    // Storage recovers; the next operation of any kind cleans up.
    h.failRemoves.clear();
    await h.send({ type: "list-documents" });
    expect(h.storage.has(`document:${id}`)).toBe(false);
    expect(h.storage.get("document-orphans")).toEqual([]);
  });

  it("writes nothing when even the intent cannot be recorded, and keeps every trace when every later write fails", async () => {
    const h = harness("contact-form.html", undefined, { failWrites: new Set(["document-orphans"]) });
    expect(await h.send({ type: "add-document", document: cv })).toMatchObject({ ok: false, error: "storage" });
    expect([...h.storage.keys()]).toEqual([]);

    // The intent lands, then storage dies entirely: bytes may or may not be there, and the intent says so.
    const dying = harness("contact-form.html");
    const platformSet = dying.platform.setSetting;
    dying.platform.setSetting = async (key, value) => {
      if (key !== "document-orphans") throw new Error("storage gone");
      return platformSet(key, value);
    };
    dying.platform.removeSetting = async () => {
      throw new Error("storage gone");
    };
    expect(await dying.send({ type: "add-document", document: cv })).toMatchObject({ ok: false, error: "storage" });
    expect(dying.storage.get("document-orphans")).toHaveLength(1);
  });

  it("keeps a completed add or removal when clearing the intent fails afterwards", async () => {
    const h = harness("contact-form.html");
    // The orphan list becomes unreadable after the add's own reads are done.
    let reads = 0;
    const platformGet = h.platform.getSetting;
    h.platform.getSetting = async (key, fallback) => {
      if (key === "document-orphans" && ++reads === 3) throw new Error("read failed");
      return platformGet(key, fallback);
    };
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    expect(h.storage.has(`document:${id}`)).toBe(true);
    expect((h.storage.get("documents") as StoredDocument[]).map((d) => d.id)).toEqual([id]);
    // The stale intent is cleared by the next operation, bytes untouched.
    h.platform.getSetting = platformGet;
    await h.send({ type: "list-documents" });
    expect(h.storage.get("document-orphans")).toEqual([]);
    expect(h.storage.has(`document:${id}`)).toBe(true);

    // The same for removal: read 3 of the orphan list is clearIntent's.
    reads = 0;
    h.platform.getSetting = async (key, fallback) => {
      if (key === "document-orphans" && ++reads === 3) throw new Error("read failed");
      return platformGet(key, fallback);
    };
    const removed = (await h.send({ type: "remove-document", id })) as ListDocumentsResponse;
    expect(removed.error).toBeUndefined();
    expect(removed.documents).toEqual([]);
    expect(h.storage.has(`document:${id}`)).toBe(false);
    expect(h.storage.get("documents")).toEqual([]);
  });

  it("never deletes an indexed document's bytes during a sweep, and clears the stale intent", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    // As if the worker had died after the index write and before the intent was cleared.
    h.storage.set("document-orphans", [id]);
    const listed = (await h.send({ type: "list-documents" })) as ListDocumentsResponse;
    expect(listed.documents.map((d) => d.id)).toEqual([id]);
    expect(h.storage.has(`document:${id}`)).toBe(true);
    expect(h.storage.get("document-orphans")).toEqual([]);
  });

  it("still describes an upload-only form answered by an older content script, saying nothing about its uploads", async () => {
    const h = harness("contact-form.html");
    const legacy = { title: "Documents", headings: [], intro: "", buttons: [], uploads: ["Resume"] };
    const original = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) =>
      (message as ContentRequest).type === "describe-form" ? { fields: [], context: legacy } : original(tabId, message, frameId);
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.outline.uploads).toEqual([]);
  });

  it("answers with what storage holds when a removal's rollback fails too", async () => {
    const h = harness("contact-form.html");
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const id = added.documents[0]!.id;
    h.failRemoves.add(`document:${id}`);
    // The index write that removes the entry succeeds; the restoring write does not.
    let writes = 0;
    const platformSet = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      if (key === "documents" && ++writes === 2) throw new Error("disk full");
      return platformSet(key, value);
    };
    const result = (await h.send({ type: "remove-document", id })) as ListDocumentsResponse;
    expect(result.error).toContain("Couldn’t remove");
    expect(result.documents).toEqual([]);
    expect(h.storage.has(`document:${id}`)).toBe(true);
  });

  it("remembers a failed add's bytes when they cannot be taken back out", async () => {
    const h = harness("contact-form.html", undefined, { failWrites: new Set(["documents"]) });
    const platformRemove = h.platform.removeSetting;
    h.platform.removeSetting = async () => {
      throw new Error("busy");
    };
    const result = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    expect(result).toMatchObject({ ok: false, error: "storage" });
    const orphans = h.storage.get("document-orphans") as string[];
    expect(orphans).toHaveLength(1);
    expect(h.storage.has(`document:${orphans[0]}`)).toBe(true);
    h.platform.removeSetting = platformRemove;
    h.failWrites.clear();
    await h.send({ type: "list-documents" });
    expect(h.storage.has(`document:${orphans[0]}`)).toBe(false);
  });
});

describe("saved answers", () => {
  function typeInto(document: Document, selector: string, value: string): void {
    (document.querySelector(selector) as HTMLInputElement).value = value;
  }

  async function answered(): Promise<ReturnType<typeof harness>> {
    const h = harness("screening-questions.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    typeInto(h.document, "#email", "ada@example.com");
    typeInto(h.document, "#linkedin", "https://linkedin.com/in/ada");
    typeInto(h.document, "#salary", "£90,000");
    typeInto(h.document, "#why", "Because.");
    typeInto(h.document, "#password", "hunter2");
    return h;
  }

  it("reads what the user typed, never a password, and stores only the ticked answers", async () => {
    const h = await answered();
    const read = (await h.send({ type: "read-answers" })) as ReadAnswersResponse;
    if (!read.ok) throw new Error(read.message);
    expect(read.candidates.map((c) => [c.question, c.value])).toEqual([
      ["LinkedIn profile", "https://linkedin.com/in/ada"],
      ["Desired salary", "£90,000"],
      ["Why do you want to work here?", "Because."],
    ]);
    expect(h.reads.count).toBe(1);
    expect(read.candidates.some((c) => c.ref.includes("password"))).toBe(false);
    expect(h.engine.mapFields).not.toHaveBeenCalled();
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.answers).toEqual([]);

    const chosen = read.candidates.filter((c) => c.question !== "Desired salary");
    const saved = (await h.send({ type: "save-answers", chosen })) as SaveAnswersResponse;
    expect(saved.outcome).toEqual({ answers: 1, updates: 0, keys: 1, skipped: 0 });
    expect(saved.profile.contact.linkedin).toBe("https://linkedin.com/in/ada");
    expect(saved.profile.answers).toEqual([expect.objectContaining({ question: "Why do you want to work here?", answer: "Because.", multiline: true })]);
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile).toEqual(saved.profile);
  });

  it("fills a saved answer on the next form by the rules, and shows the model the question only", async () => {
    const h = harness("job-application.html");
    await h.send({ type: "save-profile", profile: { ...profile, answers: [{ id: "a1", question: "Why do you want to work here?", answer: "Because.", multiline: true }] } });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.assignments.find((a) => a.key === "answer.a1")).toMatchObject({ value: "Because.", source: "heuristic" });
    expect(scan.unmapped.map((u) => u.label)).toEqual(["Preferred pronouns"]);
    const [, options] = (h.engine.mapFields as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options).toEqual({ answers: [{ key: "answer.a1", question: "Why do you want to work here?", multiline: true }] });
    expect(JSON.stringify(options)).not.toContain("Because.");
  });

  it("answers plainly when there is nothing to read", async () => {
    const h = harness("screening-questions.html");
    await h.send({ type: "save-profile", profile });
    const read = (await h.send({ type: "read-answers" })) as ReadAnswersResponse;
    expect(read).toMatchObject({ ok: true, candidates: [] });
    const empty = harness("<html><body><p>Nothing here</p></body></html>");
    expect(await empty.send({ type: "read-answers" })).toMatchObject({ ok: false, error: "no-fields" });
  });

  it("saves against the stored profile, not the panel's copy", async () => {
    const h = await answered();
    await h.send({ type: "save-profile", profile: { ...profile, contact: { email: "ada@example.com", phone: "123" } } });
    const chosen: AnswerCandidate[] = [
      { ref: "#salary", label: "Desired salary *", question: "Desired salary", value: "£90,000", multiline: false, target: { kind: "answer" } },
    ];
    const saved = (await h.send({ type: "save-answers", chosen })) as SaveAnswersResponse;
    expect(saved.profile.contact.phone).toBe("123");
    expect(saved.profile.answers.map((a) => a.question)).toEqual(["Desired salary"]);
    expect(await h.send({ type: "save-answers", chosen: "junk" })).toMatchObject({ profile: saved.profile });
  });
});

describe("saved answers from combobox widgets", () => {
  it("offers the choice a react-select widget shows, and plans it again from the saved answer", async () => {
    const h = harness("ats-application.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const read = (await h.send({ type: "read-answers" })) as ReadAnswersResponse;
    if (!read.ok) throw new Error(read.message);
    expect(read.candidates.map((c) => [c.question, c.value])).toEqual([["Have you previously worked at or consulted for Acme?", "No"]]);
    const saved = (await h.send({ type: "save-answers", chosen: read.candidates })) as SaveAnswersResponse;
    expect(saved.profile.answers).toEqual([expect.objectContaining({ question: "Have you previously worked at or consulted for Acme?", answer: "No" })]);
    // The widget still shows its choice, so the field is already filled and skipped; the mapping itself is by the rules.
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.skipped).toContainEqual(expect.objectContaining({ key: `answer.${saved.profile.answers[0]!.id}`, reason: "already-filled" }));
  });
});

describe("saved answers (robustness)", () => {
  it("judges and names fields by the page as it is when read, not as it was when scanned", async () => {
    const h = harness("screening-questions.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    await h.send({ type: "scan-page" });
    (h.document.querySelector("#salary") as HTMLInputElement).value = "£90,000";
    (h.document.querySelector("#source") as HTMLInputElement).value = "A friend";
    // Since the scan: one field became sensitive, another asks a different question.
    h.document.querySelector('label[for="salary"]')!.textContent = "Social Security Number";
    h.document.querySelector('label[for="source"]')!.textContent = "Who referred you?";
    const read = (await h.send({ type: "read-answers" })) as ReadAnswersResponse;
    if (!read.ok) throw new Error(read.message);
    expect(read.candidates.map((c) => [c.question, c.value])).toEqual([["Who referred you?", "A friend"]]);
  });

  it("does not offer back what the reviewed plan filled, but does offer a value the user changed", async () => {
    const h = harness("screening-questions.html");
    await h.send({ type: "save-profile", profile: { ...profile, contact: { email: "ada@example.com" }, answers: [{ id: "a1", question: "Desired salary", answer: "£80,000" }] } });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    await h.send({ type: "fill-page", tabId: scan.tabId, requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })) });
    const planned = scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value }));
    const asIs = (await h.send({ type: "read-answers", planned })) as ReadAnswersResponse;
    expect(asIs.ok && asIs.candidates).toEqual([]);
    (h.document.querySelector("#salary") as HTMLInputElement).value = "£95,000";
    const changed = (await h.send({ type: "read-answers", planned })) as ReadAnswersResponse;
    if (!changed.ok) throw new Error(changed.message);
    expect(changed.candidates).toEqual([expect.objectContaining({ question: "Desired salary", value: "£95,000", target: { kind: "update", id: "a1" } })]);
  });

  it("serializes saves, so two at once both land", async () => {
    const h = harness("screening-questions.html");
    await h.send({ type: "save-profile", profile });
    const candidate = (question: string, value: string): AnswerCandidate => ({ ref: `#${question}`, label: question, question, value, multiline: false, target: { kind: "answer" } });
    await Promise.all([
      h.send({ type: "save-answers", chosen: [candidate("Desired salary", "£90,000")] }),
      h.send({ type: "save-answers", chosen: [candidate("Notice period", "One month")] }),
    ]);
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.answers.map((a) => a.question).sort()).toEqual(["Desired salary", "Notice period"]);
  });
});

describe("saved answers after a fill", () => {
  it("does not offer back a select the fill chose, but offers a value the user typed where the fill was not applied", async () => {
    const h = harness("job-application.html");
    await h.send({ type: "save-profile", profile: { ...profile, education: [{ degree: "Master's degree" }] } });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const degree = scan.plan.assignments.find((a) => a.key === "education.degree" && a.value === "ma")!;
    const fill = (await h.send({ type: "fill-page", tabId: scan.tabId, requests: [{ ref: degree.ref, value: degree.value }] })) as FillResponse;
    expect(fill.outcome.filled).toEqual([degree.ref]);
    // The panel sends what was written, as the user sees it (the option's label).
    const planned = [{ ref: degree.ref, value: degree.display }];
    (h.document.querySelector('[name="pronouns"]') as HTMLInputElement).value = "she/her";
    const read = (await h.send({ type: "read-answers", planned })) as ReadAnswersResponse;
    if (!read.ok) throw new Error(read.message);
    expect(read.candidates.map((c) => [c.question, c.value])).toEqual([["Preferred pronouns", "she/her"]]);
  });
});

describe("backup and import", () => {
  const EXPORT_PASSPHRASE = "an export passphrase";

  async function stocked(): Promise<Harness> {
    const h = harness("contact-form.html");
    await h.send({ type: "save-settings", settings });
    await h.send({ type: "save-profile", profile: { ...profile, answers: [{ id: "a1", question: "Desired salary", answer: "£90,000" }] } });
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    return h;
  }

  async function exported(h: Harness, message: object): Promise<Extract<ExportProfileResponse, { ok: true }>> {
    const response = (await h.send({ type: "export-profile", ...message })) as ExportProfileResponse;
    if (!response.ok) throw new Error(response.message);
    return response;
  }

  async function proposal(h: Harness, message: object): Promise<Extract<ReadImportResponse, { ok: true }>> {
    const response = (await h.send({ type: "read-import", ...message })) as ReadImportResponse;
    if (!response.ok) throw new Error(response.message);
    return response;
  }

  function expectNoModel(h: Harness): void {
    expect(h.engine.mapFields).not.toHaveBeenCalled();
    expect(h.engine.mapUploads).not.toHaveBeenCalled();
    expect(h.engine.summarizeForm).not.toHaveBeenCalled();
  }

  it("exports the profile alone by default, named by the date, and asks the page nothing", async () => {
    const h = await stocked();
    const file = await exported(h, { includeDocuments: false });
    expect(file.fileName).toMatch(/^offline-autofill-\d{4}-\d{2}-\d{2}\.json$/);
    const parsed = JSON.parse(file.text) as Record<string, unknown>;
    expect(parsed).toMatchObject({ format: "offline-autofill-backup", version: 1, profile: { identity: { firstName: "Ada" }, answers: [{ question: "Desired salary" }] } });
    expect("documents" in parsed).toBe(false);
    expect(file.text).not.toContain("cv.pdf");
    expect(h.reads.count).toBe(0);
    expect(h.writes).toEqual([]);
    expectNoModel(h);
  });

  it("round-trips a protected backup with documents into another browser, through review", async () => {
    const h = await stocked();
    const file = await exported(h, { includeDocuments: true, passphrase: EXPORT_PASSPHRASE });
    for (const secret of ['"Ada"', "Lovelace", "ada@example.com", "£90,000", "cv.pdf", cv.data, EXPORT_PASSPHRASE]) {
      expect(file.text).not.toContain(secret);
    }
    // The passphrase is used for the file and kept nowhere.
    expect(JSON.stringify([...h.storage, ...h.session])).not.toContain(EXPORT_PASSPHRASE);

    const other = harness("contact-form.html");
    expect(await other.send({ type: "read-import", text: file.text, fileName: file.fileName })).toMatchObject({ ok: false, error: "needs-passphrase" });
    expect(await other.send({ type: "read-import", text: file.text, fileName: file.fileName, passphrase: "not the one" })).toMatchObject({ ok: false, error: "wrong-passphrase" });
    const read = await proposal(other, { text: file.text, fileName: file.fileName, passphrase: EXPORT_PASSPHRASE });
    expect(read.source).toBe("backup");
    expect(read.items.map((item) => item.id)).toEqual([
      "field:identity.firstName",
      "field:identity.lastName",
      "field:contact.email",
      "entry:address:0",
      "answer:0",
      "document:0",
    ]);
    // Reading wrote nothing.
    expect(other.storage.has(PROFILE_KEY)).toBe(false);
    expect(other.storage.has(DOCUMENTS_KEY)).toBe(false);

    const applied = (await other.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, outcome: { added: 5, changed: 0, skipped: 0, documents: 1 } });
    const { profile: stored } = (await other.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored).toMatchObject({ identity: { firstName: "Ada", lastName: "Lovelace" }, answers: [{ question: "Desired salary", answer: "£90,000" }] });
    const { documents } = (await other.send({ type: "list-documents" })) as ListDocumentsResponse;
    expect(documents).toEqual([expect.objectContaining({ fileName: "cv.pdf", kind: "resume", description: "Tailored" })]);
    expect(other.storage.get(documentDataKey(documents[0]!.id))).toBe(cv.data);
    expect(other.storage.get(DOCUMENT_ORPHANS_KEY)).toEqual([]);

    // The same file again proposes nothing: every entry and the document are already there.
    expect((await proposal(other, { text: file.text, fileName: file.fileName, passphrase: EXPORT_PASSPHRASE })).items).toEqual([]);
    expectNoModel(h);
    expectNoModel(other);
  });

  it("refuses an export passphrase shorter than eight characters, and writes nothing", async () => {
    const h = await stocked();
    const before = new Map(h.storage);
    expect(await h.send({ type: "export-profile", includeDocuments: false, passphrase: "short" })).toMatchObject({ ok: false, error: "weak-passphrase" });
    expect(h.storage).toEqual(before);
  });

  it("never writes a file import would refuse for its size", async () => {
    const h = harness("contact-form.html");
    // Five documents at the 10 MB cap: over 60 MB once base64.
    const big = btoa("x".repeat(3 * 1024)).repeat(1024 * 10 / 3);
    const index = Array.from({ length: 5 }, (_, n) => ({ id: `d${n}`, kind: "resume", description: "", fileName: `cv${n}.pdf`, mimeType: "application/pdf", size: (big.length * 3) / 4, addedAt: "2026-01-01T00:00:00.000Z" }));
    h.storage.set(DOCUMENTS_KEY, index);
    for (const entry of index) h.storage.set(documentDataKey(entry.id), big);
    await h.send({ type: "save-profile", profile });
    expect(await h.send({ type: "export-profile", includeDocuments: true })).toMatchObject({ ok: false, error: "too-large" });
    expect(await h.send({ type: "export-profile", includeDocuments: false })).toMatchObject({ ok: true });
  });

  it("proposes a JSON Resume and a vCard against the stored profile, and merges only what is ticked", async () => {
    const h = await stocked();
    const resume = await proposal(h, { text: transferFixture("resume.json"), fileName: "resume.json" });
    expect(resume.source).toBe("json-resume");
    const lastName = resume.items.find((item) => item.id === "field:identity.lastName");
    expect(lastName).toMatchObject({ value: "Ashby", current: "Lovelace" });
    const chosen = resume.items.filter((item) => item.kind === "entry" && item.section === "employment");
    const applied = (await h.send({ type: "apply-import", chosen })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, outcome: { added: 3, changed: 0, documents: 0 } });
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.identity).toEqual({ firstName: "Ada", lastName: "Lovelace" });
    expect(stored.employment.map((job) => job.employer)).toEqual(["Halden Cartography", "Brightwater Analytics", "Corner Bookshop"]);

    const card = await proposal(h, { text: transferFixture("card-3.vcf"), fileName: "rowan.vcf" });
    expect(card.source).toBe("vcard");
    // Halden Cartography is stored now: the card's job says nothing new... except its title.
    expect(card.items.filter((item) => item.kind === "entry" && item.section === "employment")).toHaveLength(1);
    expectNoModel(h);
  });

  it("fills in the same job, school, and address from a resume rather than adding them twice", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile: JSON.parse(transferFixture("backup.json")).profile });
    const resume = await proposal(h, { text: transferFixture("resume.json"), fileName: "resume.json" });
    expect(resume.items.filter((item) => item.kind === "fill").map((item) => item.id)).toEqual(["fill:address:0", "fill:education:0", "fill:employment:0"]);
    const applied = (await h.send({ type: "apply-import", chosen: resume.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true });
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.address).toHaveLength(1);
    expect(stored.education).toHaveLength(1);
    expect(stored.employment.map((job) => job.employer)).toEqual(["Halden Cartography", "Brightwater Analytics", "Corner Bookshop"]);
    // Filled in, never overwritten: the stored description stands.
    expect(stored.employment[0]).toMatchObject({ location: "London", description: "Owns the map data pipeline." });
    expectNoModel(h);
  });

  it("tells an empty file from one the profile already holds, and lists over-long values left out", async () => {
    const h = await stocked();
    const before = new Map(h.storage);
    expect(await proposal(h, { text: "BEGIN:VCARD\r\nVERSION:3.0\r\nEND:VCARD\r\n", fileName: "empty.vcf" })).toMatchObject({ items: [], empty: true, tooLong: [] });
    const long = await proposal(h, { text: `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nNOTE:x\r\nURL:https://example.com/${"x".repeat(1_000)}\r\nEND:VCARD\r\n`, fileName: "long.vcf" });
    expect(long).toMatchObject({ empty: false, tooLong: ["Website"] });
    expect(long.items.some((item) => item.kind === "field" && item.key === "contact.website")).toBe(false);
    expect(h.storage).toEqual(before);
  });

  it("answers what it cannot read with a code, and writes nothing", async () => {
    const h = await stocked();
    const before = new Map(h.storage);
    expect(await h.send({ type: "read-import", text: "hello", fileName: "notes.txt" })).toMatchObject({ ok: false, error: "unrecognized" });
    expect(await h.send({ type: "read-import", text: "{ broken", fileName: "backup.json" })).toMatchObject({ ok: false, error: "damaged" });
    expect(await h.send({ type: "read-import", text: '{"format":"offline-autofill-backup","version":9,"profile":{}}', fileName: "b.json" })).toMatchObject({ ok: false, error: "newer-version" });
    expect(await h.send({ type: "read-import", fileName: "missing.json" })).toMatchObject({ ok: false, error: "unrecognized" });
    expect(h.storage).toEqual(before);
  });

  it("skips a document already stored, by its bytes, and one the file damaged", async () => {
    const h = await stocked();
    const file = await exported(h, { includeDocuments: true });
    expect((await proposal(h, { text: file.text, fileName: file.fileName })).items).toEqual([]);
    const forged = [
      { id: "document:0", kind: "document", document: { ...cv, id: "x", size: 13, addedAt: "2026-01-01T00:00:00.000Z" } },
      { id: "document:1", kind: "document", document: { ...cv, id: "y", fileName: "broken.pdf", data: "not base64!" } },
    ];
    const applied = (await h.send({ type: "apply-import", chosen: forged })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, outcome: { documents: 0, skipped: 2 } });
    expect(((await h.send({ type: "list-documents" })) as ListDocumentsResponse).documents).toHaveLength(1);
  });

  it("keeps the merged profile and leaves no bytes behind when the documents cannot be stored", async () => {
    const source = await stocked();
    const file = await exported(source, { includeDocuments: true });
    const h = harness("contact-form.html");
    const read = await proposal(h, { text: file.text, fileName: file.fileName });
    h.failWrites.add(DOCUMENTS_KEY);
    const applied = (await h.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, outcome: { documents: 0 }, documents: [] });
    expect(applied.ok && applied.error).toMatch(/^Couldn’t store the documents/);
    expect((h.storage.get(PROFILE_KEY) as { identity: unknown }).identity).toEqual({ firstName: "Ada", lastName: "Lovelace" });
    expect([...h.storage.keys()].filter((key) => key.startsWith("document:"))).toEqual([]);
    expect(h.storage.get(DOCUMENT_ORPHANS_KEY)).toEqual([]);
  });

  it("answers ok with the merged profile when storing the documents throws after the profile was written", async () => {
    const source = await stocked();
    const file = await exported(source, { includeDocuments: true });
    const h = harness("contact-form.html");
    const read = await proposal(h, { text: file.text, fileName: file.fileName });
    // The orphan list cannot be read: the document step throws (in the sweep) rather than answering.
    const get = h.platform.getSetting;
    h.platform.getSetting = async (key, fallback) => {
      if (key === DOCUMENT_ORPHANS_KEY) throw new Error("storage busy");
      return get(key, fallback);
    };
    const applied = (await h.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, profile: { identity: { firstName: "Ada", lastName: "Lovelace" } }, outcome: { documents: 0 } });
    expect(applied.ok && applied.error).toMatch(/^Couldn’t store the documents/);
    expect(applied.ok && "documents" in applied).toBe(false);
    expect((h.storage.get(PROFILE_KEY) as { identity: unknown }).identity).toEqual({ firstName: "Ada", lastName: "Lovelace" });
    expect([...h.storage.keys()].filter((key) => key.startsWith("document:"))).toEqual([]);
    // A retry finds the profile part already there, and only the documents left to do.
    h.platform.getSetting = get;
    const again = await proposal(h, { text: file.text, fileName: file.fileName });
    expect(again.items.map((item) => item.kind)).toEqual(["document"]);
  });

  it("answers ok and says it locked when the lock lands between the profile and the documents, and the unlock shows the merged profile", async () => {
    const source = await stocked();
    const file = await exported(source, { includeDocuments: true });
    const h = harness("contact-form.html");
    await h.send({ type: "vault-enable", passphrase: "correct horse" });
    const read = await proposal(h, { text: file.text, fileName: file.fileName });
    const write = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      await write(key, value);
      if (key === PROFILE_KEY) {
        // The lock lands as soon as the profile is written.
        h.session.delete(VAULT_SESSION_KEY);
      }
    };
    const applied = (await h.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, lockedAfterProfile: true, outcome: { documents: 0 } });
    expect(applied.ok && applied.error).toMatch(/locked/);
    expect(applied.ok && "documents" in applied).toBe(false);
    h.platform.setSetting = write;
    expect(await h.send({ type: "get-profile" })).toEqual({ locked: true });
    await h.send({ type: "vault-unlock", passphrase: "correct horse" });
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.identity).toMatchObject({ firstName: "Ada", lastName: "Lovelace" });
    expect(await h.send({ type: "list-documents" })).toMatchObject({ documents: [] });
  });

  it("answers locked, not ok, when the lock lands before anything was written", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "vault-enable", passphrase: "correct horse" });
    const read = await proposal(h, { text: transferFixture("backup.json"), fileName: "backup.json" });
    // Only the document is chosen, so the profile is not written; the lock lands at the documents.
    const chosen = read.items.filter((item) => item.kind === "document");
    expect(chosen).toHaveLength(1);
    const get = h.platform.getSetting;
    h.platform.getSetting = async (key, fallback) => {
      if (key === DOCUMENT_ORPHANS_KEY) h.session.delete(VAULT_SESSION_KEY);
      return get(key, fallback);
    };
    expect(await h.send({ type: "apply-import", chosen })).toEqual({ locked: true });
  });

  it("leaves out a document whose bytes are missing or damaged, and says how many", async () => {
    const h = await stocked();
    const second = (await h.send({ type: "add-document", document: { ...cv, fileName: "cover.pdf", kind: "cover-letter" } })) as AddDocumentResponse;
    if (!second.ok) throw new Error(second.message);
    const keys = [...h.storage.keys()].filter((key) => key.startsWith("document:"));
    expect(keys).toHaveLength(2);
    h.storage.delete(keys[0]!);
    const one = await exported(h, { includeDocuments: true });
    expect(one.leftOut).toBe(1);
    expect((JSON.parse(one.text) as { documents: unknown[] }).documents).toHaveLength(1);
    h.storage.set(keys[1]!, "not base64!");
    const none = await exported(h, { includeDocuments: true });
    expect(none.leftOut).toBe(2);
    expect((JSON.parse(none.text) as { documents: unknown[] }).documents).toEqual([]);
    // Without documents, nothing is left out.
    expect("leftOut" in (await exported(h, { includeDocuments: false }))).toBe(false);
  });

  it("leaves out a sealed document that cannot be opened, rather than failing the whole export", async () => {
    const h = await stocked();
    const second = (await h.send({ type: "add-document", document: { ...cv, fileName: "cover.pdf", kind: "cover-letter" } })) as AddDocumentResponse;
    if (!second.ok) throw new Error(second.message);
    await h.send({ type: "vault-enable", passphrase: "correct horse" });
    const keys = [...h.storage.keys()].filter((key) => key.startsWith("document:"));
    // One record sealed under the other's key: its tag no longer checks out.
    h.storage.set(keys[0]!, h.storage.get(keys[1]!));
    const file = await exported(h, { includeDocuments: true });
    expect(file.leftOut).toBe(1);
    expect((JSON.parse(file.text) as { documents: unknown[] }).documents).toHaveLength(1);
  });

  it("answers a storage failure during the export's reads, never nothing", async () => {
    const h = await stocked();
    const get = h.platform.getSetting;
    h.platform.getSetting = async (key, fallback) => {
      if (key === DOCUMENTS_KEY) throw new Error("disk on fire");
      return get(key, fallback);
    };
    expect(await h.send({ type: "export-profile", includeDocuments: true })).toEqual({
      ok: false,
      error: "storage",
      message: "Couldn’t read your profile to export it: disk on fire",
    });
    h.platform.getSetting = get;
  });

  it("serializes imports with every other profile write, so two at once both land", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    const field = (key: string, value: string) => ({ id: `field:${key}`, kind: "field", key, value });
    await Promise.all([
      h.send({ type: "apply-import", chosen: [field("contact.website", "https://ada.example")] }),
      h.send({ type: "apply-import", chosen: [field("contact.github", "https://github.com/ada")] }),
      h.send({ type: "save-answers", chosen: [{ ref: "#q", label: "Notice period", question: "Notice period", value: "One month", multiline: false, target: { kind: "answer" } }] }),
    ]);
    const { profile: stored } = (await h.send({ type: "get-profile" })) as GetProfileResponse;
    expect(stored.contact).toMatchObject({ website: "https://ada.example", github: "https://github.com/ada" });
    expect(stored.answers.map((a) => a.question)).toEqual(["Notice period"]);
  });

  it("imports into an encrypted store without writing anything in the clear, and exports from it plain only when asked", async () => {
    const h = await stocked();
    await h.send({ type: "vault-enable", passphrase: "correct horse" });
    const read = await proposal(h, { text: transferFixture("backup-protected.json"), fileName: "b.json", passphrase: "correct horse battery" });
    const applied = (await h.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied).toMatchObject({ ok: true, outcome: { documents: 1 } });
    for (const [key, value] of h.storage) {
      if (![SETTINGS_KEY, VAULT_KEY, DOCUMENT_ORPHANS_KEY].includes(key)) expect(isEnvelope(value), key).toBe(true);
    }
    const raw = JSON.stringify([...h.storage].filter(([key, value]) => key !== VAULT_KEY && !isEnvelope(value)));
    for (const secret of ["Rowan", "Ashby", "rowan-ashby-resume.pdf", "correct horse battery"]) {
      expect(raw).not.toContain(secret);
    }
    const plain = await exported(h, { includeDocuments: true });
    expect(plain.text).toContain("rowan-ashby-resume.pdf");
    const sealed = await exported(h, { includeDocuments: true, passphrase: EXPORT_PASSPHRASE });
    expect(sealed.text).not.toContain("rowan-ashby-resume.pdf");
  });
});

describe("profile saves from more than one panel", () => {
  /** What a panel holds: the profile as it loaded it (its base), which its editor then changes. */
  async function opened(h: Harness): Promise<Profile> {
    return ((await h.send({ type: "get-profile" })) as GetProfileResponse).profile;
  }

  it("keeps an import made in another panel when a panel opened before it saves a change of its own", async () => {
    const h = harness("contact-form.html");
    // The phone is the file's own, so the import leaves it to the panel that changes it.
    await h.send({ type: "save-profile", profile: { ...profile, contact: { email: "ada@example.com", phone: "+44 20 7946 0321" } } });
    // Panel 2 opens the profile, clean.
    const base = await opened(h);
    // Panel 1 imports a JSON Resume, every item ticked.
    const read = (await h.send({ type: "read-import", text: transferFixture("resume.json"), fileName: "resume.json" })) as Extract<ReadImportResponse, { ok: true }>;
    expect(read.items.length).toBeGreaterThan(5);
    expect(read.items.some((item) => item.id === "field:contact.phone")).toBe(false);
    const applied = (await h.send({ type: "apply-import", chosen: read.items })) as ApplyImportResponse;
    expect(applied.ok).toBe(true);
    const afterImport = await opened(h);
    // Panel 2 changes the phone and saves what it holds.
    const edited = { ...base, contact: { ...base.contact, phone: "+44 20 7946 0999" } };
    const saved = (await h.send({ type: "save-profile", profile: edited, base })) as SaveProfileResponse;
    expect("conflict" in saved).toBe(false);
    const stored = await opened(h);
    expect(stored.contact.phone).toBe("+44 20 7946 0999");
    expect(stored).toEqual({ ...afterImport, contact: { ...afterImport.contact, phone: "+44 20 7946 0999" } });
    expect(saved.profile).toEqual(stored);
  });

  it("keeps both when two panels save different fields from the same start", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    const base = await opened(h);
    await h.send({ type: "save-profile", profile: { ...base, contact: { ...base.contact, website: "https://ada.example" } }, base });
    await h.send({ type: "save-profile", profile: { ...base, identity: { ...base.identity, middleName: "King" } }, base });
    const stored = await opened(h);
    expect(stored.contact.website).toBe("https://ada.example");
    expect(stored.identity.middleName).toBe("King");
  });

  it("refuses a save whose changed part was changed elsewhere too, writing nothing and answering the stored profile", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile: { ...profile, employment: [{ employer: "Analytical Engines" }] } });
    const base = await opened(h);
    const theirs = { ...base, employment: [...base.employment, { employer: "Difference Works" }] };
    await h.send({ type: "save-profile", profile: theirs, base });
    const answer = (await h.send({ type: "save-profile", profile: { ...base, employment: [{ employer: "Analytical Engines", title: "Analyst" }] }, base })) as SaveProfileResponse;
    expect(answer).toEqual({ conflict: true, profile: normalizeProfile(theirs), parts: ["employment"] });
    expect((await opened(h)).employment).toEqual(theirs.employment);
  });

  it("answers locked before reading anything", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "vault-enable", passphrase: "correct horse" });
    await h.send({ type: "vault-lock" });
    expect(await h.send({ type: "save-profile", profile, base: profile })).toEqual({ locked: true });
  });
});

describe("frames", () => {
  // A careers page: the job description in the top frame, the application
  // form embedded from the applicant tracking system in a frame of its own.
  const careers =
    '<html><head><title>Careers at Acme</title></head><body><h1>Staff Software Engineer</h1><p>Lead the dashboard team.</p>' +
    '<button type="button">Share</button><iframe src="https://ats.example/embed/job_app?for=acme"></iframe></body></html>';

  function inFrame(h: Harness, ref: string): HTMLInputElement {
    const { frameId, ref: local } = splitRef(ref);
    const target = frameId === 0 ? h.document : h.frames.get(frameId)!;
    return target.querySelector(local) as HTMLInputElement;
  }

  it("finds the application form inside an embedded frame and fills it there", async () => {
    const h = harness(careers, undefined, { frames: { 42: "job-application.html" } });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.fieldCount).toBeGreaterThan(0);
    expect(scan.plan.assignments.length).toBeGreaterThan(0);
    expect(scan.plan.assignments.every((a) => a.ref.startsWith("42@"))).toBe(true);
    expect(scan.unmapped.every((u) => u.ref.startsWith("42@"))).toBe(true);
    // The page's order covers every row offered and every row left, so an assigned row can take its place.
    const order = new Map(scan.order.map((ref, index) => [ref, index]));
    for (const row of [...scan.plan.assignments, ...scan.plan.attachments, ...scan.unmapped]) expect(order.has(row.ref)).toBe(true);
    const positions = scan.plan.assignments.map((a) => order.get(a.ref)!);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    const first = scan.plan.assignments.find((a) => a.key === "identity.firstName")!;

    const fill = (await h.send({
      type: "fill-page",
      tabId: scan.tabId,
      requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })),
    })) as FillResponse;
    expect(fill.outcome.failed).toEqual([]);
    expect(fill.outcome.filled).toEqual(scan.plan.assignments.map((a) => a.ref));
    expect(inFrame(h, first.ref).value).toBe("Ada");
    // The frame's document was written with its own refs, not the qualified ones.
    expect(h.writes.every((w) => !w.ref.includes("@"))).toBe(true);
    expect(h.document.querySelector("input")).toBeNull();
  });

  it("describes the page from all of its frames without a frame ref reaching the model", async () => {
    const h = harness(careers, { summarizeForm: vi.fn(async () => summary) }, { frames: { 42: "job-application.html" } });
    await h.send({ type: "save-settings", settings });
    const result = (await h.send({ type: "describe-page" })) as DescribeResponse;
    if (!result.ok) throw new Error(result.message);
    expect(result.outline.sections).toEqual(["About you", "Education", "Work history", "Anything else"]);
    expect(result.outline.submit).toBe("Submit application");
    expect(result.summary).toEqual(summary);
    const [input] = (h.engine.summarizeForm as ReturnType<typeof vi.fn>).mock.calls[0]! as [SummaryInput];
    expect(input.context.title).toBe("Careers at Acme");
    expect(input.context.headings.slice(0, 2)).toEqual(["Staff Software Engineer", "Application form"]);
    expect(input.context.intro.startsWith("Lead the dashboard team.")).toBe(true);
    expect(input.context.buttons).toContain("Share");
    const prompt = buildSummaryPrompt(input);
    expect(`${prompt.system}\n${prompt.user}`).not.toContain("42@");
  });

  it("reads answers typed inside a frame", async () => {
    const h = harness(careers, undefined, { frames: { 42: "screening-questions.html" } });
    await h.send({ type: "save-profile", profile });
    (h.frames.get(42)!.querySelector("#linkedin") as HTMLInputElement).value = "https://linkedin.com/in/ada";
    const read = (await h.send({ type: "read-answers" })) as ReadAnswersResponse;
    if (!read.ok) throw new Error(read.message);
    expect(read.candidates.map((c) => [c.ref, c.question, c.value])).toEqual([["42@#linkedin", "LinkedIn profile", "https://linkedin.com/in/ada"]]);
  });

  it("fills a page split across frames in one request, top frame first", async () => {
    const h = harness("contact-form.html", undefined, { frames: { 42: "job-application.html" } });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const refs = scan.plan.assignments.map((a) => a.ref);
    expect(refs).toContain("#given");
    expect(refs.some((ref) => ref.startsWith("42@"))).toBe(true);
    expect(refs.findIndex((ref) => ref.startsWith("42@"))).toBeGreaterThan(refs.indexOf("#given"));

    const fill = (await h.send({
      type: "fill-page",
      tabId: scan.tabId,
      requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })),
    })) as FillResponse;
    expect(fill.outcome.failed).toEqual([]);
    expect(fill.outcome.filled).toEqual(refs);
    expect((h.document.getElementById("given") as HTMLInputElement).value).toBe("Ada");
    const embedded = scan.plan.assignments.find((a) => a.ref.startsWith("42@") && a.key === "identity.firstName")!;
    expect(inFrame(h, embedded.ref).value).toBe("Ada");
  });

  it("skips a frame that never answers and fails only the writes aimed at it", async () => {
    const h = harness(careers, undefined, { frames: { 42: "job-application.html" }, deadFrames: [9] });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const [first] = scan.plan.assignments;
    const fill = (await h.send({
      type: "fill-page",
      tabId: scan.tabId,
      requests: [
        { ref: first!.ref, value: first!.value },
        { ref: "9@#gone", value: "x" },
      ],
    })) as FillResponse;
    expect(fill.outcome.filled).toEqual([first!.ref]);
    expect(fill.outcome.failed).toEqual([{ ref: "9@#gone", reason: "unresolvable" }]);
  });

  it("still finds the form when only the embedded frame answers, and gives up when none does", async () => {
    const embedOnly = harness(careers, undefined, { frames: { 42: "job-application.html" }, deadFrames: [0] });
    await embedOnly.send({ type: "save-profile", profile });
    await embedOnly.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    expect(await embedOnly.send({ type: "scan-page" })).toMatchObject({ ok: true });

    const none = harness(careers, undefined, { deadFrames: [0] });
    await none.send({ type: "save-profile", profile });
    expect(await none.send({ type: "scan-page" })).toMatchObject({ ok: false, error: "page-unsupported" });
    expect(await none.send({ type: "describe-page" })).toMatchObject({ ok: false, error: "page-unsupported" });
    expect(await none.send({ type: "read-answers" })).toMatchObject({ ok: false, error: "page-unsupported" });
  });
});

describe("fields assigned by hand and remembered per site", () => {
  async function scanned(h: Harness): Promise<Extract<ScanResponse, { ok: true }>> {
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    return scan;
  }

  async function ready(fixture: string, engine?: Partial<EngineClient>, options: HarnessOptions = {}): Promise<Harness> {
    const h = harness(fixture, engine, options);
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: engine !== undefined } });
    return h;
  }

  it("offers a field nobody could map the keys it may take, plans the one the user picks, and recalls it on the next scan before the rules and the model", async () => {
    const h = await ready("job-application.html", {});
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    expect(pronouns.choices).toEqual(
      expect.arrayContaining([
        { key: "identity.lastName", entry: 0, label: "Last name", group: "Identity" },
        { key: "address.city", entry: 0, label: "City", group: "Address" },
      ]),
    );
    // Only keys the profile has a value for.
    expect(pronouns.choices.some((c) => c.key === "contact.phone")).toBe(false);

    const assigned = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    if (!assigned.ok) throw new Error(assigned.message);
    expect(assigned.remembered).toBe(true);
    expect(assigned.plan.assignments).toEqual([
      expect.objectContaining({ ref: pronouns.ref, key: "identity.lastName", value: "Lovelace", source: "user", label: "Preferred pronouns" }),
    ]);

    // Stored: the site, the field's signature, the key. Never a value.
    const stored = JSON.stringify(h.storage.get(SITE_MAPPINGS_KEY));
    expect(stored).toContain("jobs.example.com");
    expect(stored).toContain("identity.lastName");
    expect(stored).not.toContain("Lovelace");
    expect(stored).not.toContain(pronouns.ref);

    (h.engine.mapFields as ReturnType<typeof vi.fn>).mockClear();
    const again = await scanned(h);
    expect(again.plan.assignments.find((a) => a.ref === pronouns.ref)).toMatchObject({ value: "Lovelace", source: "user" });
    expect(again.unmapped.map((u) => u.label)).not.toContain("Preferred pronouns");
    const offered = (h.engine.mapFields as ReturnType<typeof vi.fn>).mock.calls[0]![0] as CollectedField[];
    expect(offered.map((f) => f.name)).toEqual(["motivation"]);
  });

  it("refuses a key the field would never take, and asks for a new scan when the scan is gone", async () => {
    const h = await ready("job-application.html");
    const scan = await scanned(h);
    const motivation = scan.unmapped.find((u) => u.label === "Why do you want to work here?")!;
    const refused = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: motivation.ref, key: "address.city", entry: 0 })) as AssignFieldResponse;
    expect(refused).toMatchObject({ ok: false, error: "not-assignable" });
    const kind = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: motivation.ref, key: "resume", entry: 0 })) as AssignFieldResponse;
    expect(kind).toMatchObject({ ok: false, error: "not-assignable" });
    const otherTab = (await h.send({ type: "assign-field", tabId: 99, ref: motivation.ref, key: "address.city", entry: 0 })) as AssignFieldResponse;
    expect(otherTab).toMatchObject({ ok: false, error: "scan-expired" });
    const unknown = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: "#nope", key: "address.city", entry: 0 })) as AssignFieldResponse;
    expect(unknown).toMatchObject({ ok: false, error: "scan-expired" });
    expect(h.storage.has(SITE_MAPPINGS_KEY)).toBe(false);
  });

  it("never lets a hand-picked key reach a blocked field", async () => {
    const h = await ready('<form><label>Password <input type="password" name="pw"></label><label>Nickname <input name="nick"></label></form>');
    const scan = await scanned(h);
    const blocked = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: "form > label:nth-of-type(1) > input", key: "identity.firstName", entry: 0 })) as AssignFieldResponse;
    expect(blocked.ok).toBe(false);
  });

  it("remembers the model's mappings the user kept and filled, not the ones left unticked, and skips the model for them next time", async () => {
    const h = await ready("job-application.html", {
      mapFields: vi.fn(async (fields: CollectedField[]) =>
        fields.map((field): FieldMapping => ({ ref: field.ref, key: field.name === "pronouns" ? "identity.lastName" : "answer.none", entry: 0, source: "model", confidence: 0.6 })),
      ),
    });
    const scan = await scanned(h);
    const kept = scan.plan.assignments.find((a) => a.source === "model")!;
    expect(kept.value).toBe("Lovelace");
    const rules = scan.plan.assignments.filter((a) => a.source === "heuristic");
    await h.send({ type: "fill-page", tabId: scan.tabId, requests: [kept, ...rules].map((a) => ({ ref: a.ref, value: a.value })) });

    const stored = JSON.stringify(h.storage.get(SITE_MAPPINGS_KEY));
    expect(stored).toContain('"source":"model"');
    // The rules' own mappings are never remembered: a fix to the rules takes effect.
    expect((h.storage.get(SITE_MAPPINGS_KEY) as { sites: Record<string, { entries: unknown[] }> }).sites["jobs.example.com"]!.entries).toHaveLength(1);

    (h.engine.mapFields as ReturnType<typeof vi.fn>).mockClear();
    const again = await scanned(h);
    // Recalled for the field, which now holds the fill's value and so is skipped rather than planned again.
    expect(again.plan.skipped.find((skip) => skip.ref === kept.ref)).toMatchObject({ key: "identity.lastName", reason: "already-filled" });
    const offered = (h.engine.mapFields as ReturnType<typeof vi.fn>).mock.calls[0]![0] as CollectedField[];
    expect(offered.map((f) => f.name)).toEqual(["motivation"]);
  });

  it("remembers nothing from a fill that left the model's mapping unticked", async () => {
    const h = await ready("job-application.html", {
      mapFields: vi.fn(async (fields: CollectedField[]) =>
        fields.filter((f) => f.name === "pronouns").map((field): FieldMapping => ({ ref: field.ref, key: "identity.lastName", entry: 0, source: "model", confidence: 0.6 })),
      ),
    });
    const scan = await scanned(h);
    const rules = scan.plan.assignments.filter((a) => a.source === "heuristic");
    await h.send({ type: "fill-page", tabId: scan.tabId, requests: rules.map((a) => ({ ref: a.ref, value: a.value })) });
    expect(h.storage.has(SITE_MAPPINGS_KEY)).toBe(false);
  });

  it("assigns a document kind to an upload nobody could place", async () => {
    const h = await ready('<form><label>Pronouns <input name="pronouns"></label><label>Supporting file <input type="file" name="extra"></label></form>');
    await h.send({ type: "add-document", document: cv });
    const scan = await scanned(h);
    const extra = scan.unmapped.find((u) => u.label === "Supporting file")!;
    expect(extra.choices).toEqual([{ key: "resume", entry: 0, label: "Resume / CV", group: "Documents" }]);
    const assigned = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: extra.ref, key: "resume", entry: 0 })) as AssignFieldResponse;
    if (!assigned.ok) throw new Error(assigned.message);
    expect(assigned.plan.attachments).toEqual([expect.objectContaining({ ref: extra.ref, kind: "resume", fileName: "cv.pdf", source: "user" })]);
    const refused = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: extra.ref, key: "contact.email", entry: 0 })) as AssignFieldResponse;
    expect(refused).toMatchObject({ ok: false, error: "not-assignable" });

    const again = await scanned(h);
    expect(again.plan.attachments.find((a) => a.ref === extra.ref)).toMatchObject({ kind: "resume", source: "user" });
  });

  it("keeps an embedded form's fields under the frame's own host, and remembers nothing for a page without one", async () => {
    const h = await ready('<html><body><h1>Careers</h1><iframe src="https://ats.example/job"></iframe></body></html>', undefined, {
      frames: { 42: "job-application.html" },
    });
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 });
    expect(Object.keys((h.storage.get(SITE_MAPPINGS_KEY) as { sites: object }).sites)).toEqual(["ats.example"]);

    const local = await ready("job-application.html", undefined, { hosts: { 0: "" } });
    const localScan = await scanned(local);
    const field = localScan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    const assigned = (await local.send({ type: "assign-field", tabId: localScan.tabId, ref: field.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    expect(assigned).toMatchObject({ ok: true, remembered: false });
    expect(local.storage.has(SITE_MAPPINGS_KEY)).toBe(false);
  });

  it("lists the remembered sites and forgets one or all", async () => {
    const h = await ready("job-application.html");
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 });
    const listed = (await h.send({ type: "list-site-mappings" })) as SiteMappingsResponse;
    expect(listed.sites).toEqual([{ host: "jobs.example.com", fields: 1, updated: expect.any(Number) }]);
    const other = (await h.send({ type: "clear-site-mappings", host: "other.example" })) as SiteMappingsResponse;
    expect(other.sites).toHaveLength(1);
    const cleared = (await h.send({ type: "clear-site-mappings", host: "jobs.example.com" })) as SiteMappingsResponse;
    expect(cleared.sites).toEqual([]);
    const again = await scanned(h);
    expect(again.unmapped.map((u) => u.label)).toContain("Preferred pronouns");
    await h.send({ type: "assign-field", tabId: again.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 });
    expect(((await h.send({ type: "clear-site-mappings" })) as SiteMappingsResponse).sites).toEqual([]);
  });

  it("still fills a hand-picked field when the choice cannot be stored", async () => {
    const h = await ready("job-application.html", undefined, { failWrites: new Set([SITE_MAPPINGS_KEY]) });
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    const assigned = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    expect(assigned).toMatchObject({ ok: true, remembered: false });
    expect(assigned.ok && assigned.plan.assignments[0]?.value).toBe("Lovelace");
  });

  it("forgets a remembered model mapping the user unticked, so the model is asked again, but keeps the user's own choices", async () => {
    const model = vi.fn(async (fields: CollectedField[]) =>
      fields.filter((f) => f.name === "pronouns").map((field): FieldMapping => ({ ref: field.ref, key: "identity.lastName", entry: 0, source: "model", confidence: 0.6 })),
    );
    const h = await ready("job-application.html", { mapFields: model });
    const first = await scanned(h);
    const kept = first.plan.assignments.find((a) => a.source === "model")!;
    await h.send({ type: "fill-page", tabId: first.tabId, requests: [{ ref: kept.ref, value: kept.value }] });
    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "";
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });

    const second = await scanned(h);
    expect(second.plan.assignments.find((a) => a.ref === kept.ref)?.source).toBe("model");
    // Unticked at the fill: the recalled model mapping is forgotten.
    await h.send({ type: "fill-page", tabId: second.tabId, requests: [] });
    const third = await scanned(h);
    expect(third.unmapped.map((u) => u.label)).toContain("Preferred pronouns");

    // A choice of the user's own survives an unticked fill.
    await h.send({ type: "assign-field", tabId: third.tabId, ref: kept.ref, key: "identity.firstName", entry: 0 });
    const fourth = await scanned(h);
    await h.send({ type: "fill-page", tabId: fourth.tabId, requests: [] });
    expect((await scanned(h)).plan.assignments.find((a) => a.ref === kept.ref)?.source).toBe("user");
  });

  it("lets a remembered key whose value left the profile give way to the rules, and keeps the entry for when it returns", async () => {
    const h = await ready("job-application.html");
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 });
    await h.send({ type: "save-profile", profile: { ...profile, identity: { firstName: "Ada" } } });
    const without = await scanned(h);
    expect(without.unmapped.map((u) => u.label)).toContain("Preferred pronouns");
    expect(without.plan.skipped.some((s) => s.ref === pronouns.ref)).toBe(false);
    expect(JSON.stringify(h.storage.get(SITE_MAPPINGS_KEY))).toContain("identity.lastName");
    // Nor can a key without a value be assigned.
    const refused = (await h.send({ type: "assign-field", tabId: without.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    expect(refused).toMatchObject({ ok: false, error: "not-assignable" });
    await h.send({ type: "save-profile", profile });
    expect((await scanned(h)).plan.assignments.find((a) => a.ref === pronouns.ref)?.source).toBe("user");
  });

  it("numbers identical fields across frames of one host, so a choice in one frame stays there", async () => {
    const h = await ready("job-application.html", undefined, { frames: { 42: "job-application.html" }, hosts: { 0: "jobs.example.com", 42: "jobs.example.com" } });
    const scan = await scanned(h);
    const inFrame = scan.unmapped.find((u) => u.label === "Preferred pronouns" && u.ref.startsWith("42@"))!;
    await h.send({ type: "assign-field", tabId: scan.tabId, ref: inFrame.ref, key: "identity.lastName", entry: 0 });
    const again = await scanned(h);
    expect(again.plan.assignments.filter((a) => a.source === "user").map((a) => a.ref)).toEqual([inFrame.ref]);
    expect(again.unmapped.some((u) => u.label === "Preferred pronouns" && !u.ref.startsWith("42@"))).toBe(true);
  });

  it("plans an assignment against the page as it is now, not as it was scanned", async () => {
    const h = await ready("job-application.html");
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "she/her";
    const assigned = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    if (!assigned.ok) throw new Error(assigned.message);
    expect(assigned.plan.assignments).toEqual([]);
    expect(assigned.plan.skipped).toEqual([expect.objectContaining({ ref: pronouns.ref, reason: "already-filled" })]);
    expect(assigned.remembered).toBe(false);
    expect(h.storage.has(SITE_MAPPINGS_KEY)).toBe(false);
    h.document.querySelector("[name=pronouns]")!.remove();
    const gone = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    expect(gone).toMatchObject({ ok: false, error: "scan-expired" });
  });

  it("refuses a document kind the user has no document of", async () => {
    const h = await ready('<form><label>Pronouns <input name="pronouns"></label><label>Supporting file <input type="file" name="extra"></label></form>');
    await h.send({ type: "add-document", document: cv });
    const scan = await scanned(h);
    const extra = scan.unmapped.find((u) => u.label === "Supporting file")!;
    const refused = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: extra.ref, key: "portfolio", entry: 0 })) as AssignFieldResponse;
    expect(refused).toMatchObject({ ok: false, error: "not-assignable" });
  });

  it("offers an upload only kinds with a document it accepts", async () => {
    const h = await ready('<form><label>Pronouns <input name="pronouns"></label><label>Supporting file <input type="file" name="extra" accept=".docx"></label></form>');
    await h.send({ type: "add-document", document: cv });
    const scan = await scanned(h);
    const extra = scan.unmapped.find((u) => u.label === "Supporting file")!;
    expect(extra.choices).toEqual([]);
    expect(await h.send({ type: "assign-field", tabId: scan.tabId, ref: extra.ref, key: "resume", entry: 0 })).toMatchObject({ ok: false, error: "not-assignable" });
  });

  it("keeps a remembered model mapping the fill never offered, or that a later fill of the same scan left out", async () => {
    const model = vi.fn(async (fields: CollectedField[]) =>
      fields.filter((f) => f.name === "pronouns").map((field): FieldMapping => ({ ref: field.ref, key: "identity.lastName", entry: 0, source: "model", confidence: 0.6 })),
    );
    const h = await ready("job-application.html", { mapFields: model });
    const first = await scanned(h);
    const kept = first.plan.assignments.find((a) => a.source === "model")!;
    await h.send({ type: "fill-page", tabId: first.tabId, requests: [{ ref: kept.ref, value: kept.value }] });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });

    // The field still holds the fill's value: the plan skips it, so leaving it out of the fill refuses nothing.
    const second = await scanned(h);
    expect(second.plan.skipped.find((skip) => skip.ref === kept.ref)).toMatchObject({ reason: "already-filled" });
    const rules = second.plan.assignments.filter((a) => a.source === "heuristic");
    await h.send({ type: "fill-page", tabId: second.tabId, requests: rules.map((a) => ({ ref: a.ref, value: a.value })) });

    // Offered and filled, then left out of a second fill of the same scan: written before, not refused.
    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "";
    const third = await scanned(h);
    const row = third.plan.assignments.find((a) => a.ref === kept.ref)!;
    expect(row.source).toBe("model");
    await h.send({ type: "fill-page", tabId: third.tabId, requests: [{ ref: row.ref, value: row.value }] });
    await h.send({ type: "fill-page", tabId: third.tabId, requests: [] });

    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "";
    expect((await scanned(h)).plan.assignments.find((a) => a.ref === kept.ref)?.source).toBe("model");
  });

  it("learns again a remembered model mapping the first fill left out and a later fill of the scan wrote", async () => {
    const model = vi.fn(async (fields: CollectedField[]) =>
      fields.filter((f) => f.name === "pronouns").map((field): FieldMapping => ({ ref: field.ref, key: "identity.lastName", entry: 0, source: "model", confidence: 0.6 })),
    );
    const h = await ready("job-application.html", { mapFields: model });
    const first = await scanned(h);
    const kept = first.plan.assignments.find((a) => a.source === "model")!;
    await h.send({ type: "fill-page", tabId: first.tabId, requests: [{ ref: kept.ref, value: kept.value }] });
    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "";
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });

    const second = await scanned(h);
    const row = second.plan.assignments.find((a) => a.ref === kept.ref)!;
    await h.send({ type: "fill-page", tabId: second.tabId, requests: [] });
    await h.send({ type: "fill-page", tabId: second.tabId, requests: [{ ref: row.ref, value: row.value }] });

    h.document.querySelector<HTMLInputElement>("[name=pronouns]")!.value = "";
    expect((await scanned(h)).plan.assignments.find((a) => a.ref === kept.ref)?.source).toBe("model");
  });

  it("learns the kind of the document the user attached in place of the model's", async () => {
    const h = await ready('<form><label>Pronouns <input name="pronouns"></label><label>Additional document <input type="file" name="extra"></label></form>', {
      mapUploads: vi.fn(async (uploads: UploadField[]) => uploads.map((upload) => ({ ref: upload.ref, kind: "coverLetter" as const, source: "model" as const, confidence: 0.6 }))),
    });
    await h.send({ type: "add-document", document: cv });
    await h.send({ type: "add-document", document: { ...cv, kind: "coverLetter", fileName: "letter.pdf" } });
    const scan = await scanned(h);
    const row = scan.plan.attachments[0]!;
    expect(row).toMatchObject({ kind: "coverLetter", source: "model" });
    const resume = row.choices.find((choice) => choice.kind === "resume")!;
    const fill = (await withDataTransfer(() => h.send({ type: "fill-page", tabId: scan.tabId, requests: [{ ref: row.ref, documentId: resume.documentId }] }))) as FillResponse;
    expect(fill.outcome.filled).toEqual([row.ref]);

    await h.send({ type: "save-settings", settings: { ...settings, useModel: false, overwrite: true } });
    expect((await scanned(h)).plan.attachments[0]).toMatchObject({ kind: "resume", source: "user" });
  });

  it("asks for a new scan when the page put another control at the scanned ref", async () => {
    const h = await ready('<form><label>Pronouns <input name="pronouns"></label><label>Supporting file <input type="file" name="extra"></label></form>');
    await h.send({ type: "add-document", document: cv });
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns" || u.label === "Pronouns")!;
    const extra = scan.unmapped.find((u) => u.label === "Supporting file")!;
    // A step of a single-page form replaced in place: same selector path, another control.
    h.document.querySelector("form")!.innerHTML = '<label>Previous employer <input name="employer_prev"></label><label>Portfolio <input type="file" name="work"></label>';
    for (const [ref, key] of [[pronouns.ref, "identity.lastName"], [extra.ref, "resume"]] as const) {
      expect(await h.send({ type: "assign-field", tabId: scan.tabId, ref, key, entry: 0 })).toMatchObject({ ok: false, error: "scan-expired" });
    }
    expect(h.storage.has(SITE_MAPPINGS_KEY)).toBe(false);
  });

  it("forgets nothing when asked to forget a host that is not a string", async () => {
    const h = await ready("job-application.html");
    const scan = await scanned(h);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 });
    const kept = (await h.send({ type: "clear-site-mappings", host: null })) as SiteMappingsResponse;
    expect(kept.sites).toHaveLength(1);
  });
});


describe("highlighting a review row's control", () => {
  const page = '<form><label>Referral code <input id="code"></label></form>';
  const outlined = (document: Document) => document.querySelectorAll(`[${HIGHLIGHT_ATTRIBUTE}]`).length;

  it("outlines the control in its own frame, one at a time, and clears it", async () => {
    const h = harness(page, undefined, { frames: { 42: "job-application.html" } });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const framed = scan.plan.assignments.find((a) => a.ref.startsWith("42@"))!;
    const frame = h.frames.get(42)!;

    expect(await h.send({ type: "highlight-field", tabId: scan.tabId, ref: framed.ref, scroll: false })).toEqual({ found: true });
    expect(outlined(frame)).toBe(1);
    expect(await h.send({ type: "highlight-field", tabId: scan.tabId, ref: "#code", scroll: true })).toEqual({ found: true });
    expect(outlined(frame)).toBe(0);
    expect(outlined(h.document)).toBe(1);

    await h.send({ type: "clear-highlight", tabId: scan.tabId });
    expect(outlined(h.document)).toBe(0);
  });

  it("sends the page only the ref, without its frame, and finds nothing for a ref that names nothing", async () => {
    const h = harness(page, undefined, { frames: { 42: "job-application.html" } });
    const sent: unknown[] = [];
    const original = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) => {
      sent.push({ frameId, message });
      return original(tabId, message, frameId);
    };
    expect(await h.send({ type: "highlight-field", tabId: 7, ref: "42@#nothing", scroll: false })).toEqual({ found: false });
    expect(sent).toEqual([{ frameId: 42, message: { type: "highlight", ref: "#nothing", scroll: false } }]);
  });

  it("clears every frame when it does not know where the outline is, as after a worker restart", async () => {
    const h = harness(page, undefined, { frames: { 42: "job-application.html" } });
    let injected = 0;
    h.platform.injectContentScript = async () => {
      injected++;
    };
    // Drawn by a worker that has since restarted: this one has no record of it.
    await h.platform.sendTabMessage(7, { type: "highlight", ref: '[name="applicant_first"]', scroll: false }, 42);
    expect(outlined(h.frames.get(42)!)).toBe(1);
    await h.send({ type: "clear-highlight", tabId: 7 });
    expect(outlined(h.frames.get(42)!)).toBe(0);
    expect(injected).toBe(0);
  });

  it("leaves no outline when a clear lands while a highlight waits for another frame to clear", async () => {
    const h = harness(page, undefined, { frames: { 42: "job-application.html" } });
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const framed = scan.plan.assignments.find((a) => a.ref.startsWith("42@"))!;
    await h.send({ type: "highlight-field", tabId: scan.tabId, ref: framed.ref, scroll: false });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = h.platform.sendTabMessage;
    let held = false;
    h.platform.sendTabMessage = async (tabId, message, frameId) => {
      if (!held && (message as ContentRequest).type === "clear-highlight" && frameId === 42) {
        held = true;
        await gate;
      }
      return original(tabId, message, frameId);
    };
    const pending = h.send({ type: "highlight-field", tabId: scan.tabId, ref: "#code", scroll: false });
    await Promise.resolve();
    const cleared = h.send({ type: "clear-highlight", tabId: scan.tabId });
    release();
    await Promise.all([pending, cleared]);
    expect(outlined(h.frames.get(42)!)).toBe(0);
    expect(outlined(h.document)).toBe(0);
  });

  it("leaves no outline when a clear overtakes a highlight still on its way", async () => {
    const h = harness(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) => {
      if ((message as ContentRequest).type === "highlight") await gate;
      return original(tabId, message, frameId);
    };
    const pending = h.send({ type: "highlight-field", tabId: 7, ref: "#code", scroll: false });
    await h.send({ type: "clear-highlight", tabId: 7 });
    release();
    expect(await pending).toEqual({ found: false });
    expect(outlined(h.document)).toBe(0);
  });

  it("finds nothing in a frame that does not answer", async () => {
    const h = harness(page, undefined, { deadFrames: [9] });
    expect(await h.send({ type: "highlight-field", tabId: 7, ref: "9@#code", scroll: true })).toEqual({ found: false });
  });
});

describe("encryption at rest", () => {
  const PASSPHRASE = "correct horse";
  const MINUTE = 60_000;

  /** A profile, a document, and a remembered site, all stored plain, as before encryption is turned on. */
  async function stocked(): Promise<{ h: Harness; scan: Extract<ScanResponse, { ok: true }>; documentId: string }> {
    const h = harness("job-application.html");
    await h.send({ type: "save-profile", profile });
    await h.send({ type: "save-settings", settings: { ...settings, useModel: false } });
    const added = (await h.send({ type: "add-document", document: cv })) as AddDocumentResponse;
    if (!added.ok) throw new Error(added.message);
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const pronouns = scan.unmapped.find((u) => u.label === "Preferred pronouns")!;
    const assigned = (await h.send({ type: "assign-field", tabId: scan.tabId, ref: pronouns.ref, key: "identity.lastName", entry: 0 })) as AssignFieldResponse;
    expect(assigned).toMatchObject({ ok: true, remembered: true });
    expect(h.storage.has(SITE_MAPPINGS_KEY)).toBe(true);
    return { h, scan, documentId: added.documents[0]!.id };
  }

  /** What must never be found in storage while encryption is on: values, document names and bytes, the remembered site. */
  const SECRETS = ["Ada", "Lovelace", "ada@example.com", "St James", "London", "cv.pdf", "Tailored", cv.data, "jobs.example.com", "identity.lastName"];

  function expectSealed(h: Harness): void {
    const clear = new Set([SETTINGS_KEY, VAULT_KEY, "document-orphans", REVIEW_PROMPT_KEY]);
    for (const [key, value] of h.storage) {
      if (!clear.has(key)) expect(isEnvelope(value), key).toBe(true);
    }
    // The vault record is base64 of fixed sizes, with no room for anything else.
    expect(isVaultRecord(h.storage.get(VAULT_KEY))).toBe(true);
    // Ciphertext is left out of the search: random base64 holds a short word like "Ada" now and then.
    const raw = JSON.stringify([...h.storage].filter(([key, value]) => key !== VAULT_KEY && !isEnvelope(value)));
    for (const secret of [...SECRETS, PASSPHRASE]) {
      expect(raw).not.toContain(secret);
    }
    expect(JSON.stringify([...h.session])).not.toContain(PASSPHRASE);
  }

  async function vault(h: Harness, message: object): Promise<VaultResponse> {
    return (await h.send(message)) as VaultResponse;
  }

  it("turns on by sealing the profile, the documents, and the remembered sites, and keeps working unlocked", async () => {
    const { h } = await stocked();
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ ok: true, state: "off" });
    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked" });
    expectSealed(h);
    expect(h.storage.has(VAULT_KEY)).toBe(true);
    expect(h.session.has(VAULT_SESSION_KEY)).toBe(true);

    // Unlocked, everything works as before, and what is written is sealed.
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada" });
    const scan = (await withDataTransfer(() => h.send({ type: "scan-page" }))) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.assignments.find((a) => a.label === "Preferred pronouns")).toMatchObject({ value: "Lovelace", source: "user" });
    const fill = (await withDataTransfer(() =>
      h.send({
        type: "fill-page",
        tabId: scan.tabId,
        requests: [...scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })), ...scan.plan.attachments.map((a) => ({ ref: a.ref, documentId: a.documentId }))],
      }),
    )) as FillResponse;
    expect(fill.outcome.filled.length).toBeGreaterThan(0);
    await h.send({ type: "save-profile", profile: { ...profile, contact: { email: "ada@example.com", phone: "+44 20 7946 0000" } } });
    await h.send({ type: "add-document", document: { ...cv, fileName: "letter.pdf", kind: "cover-letter" } });
    expectSealed(h);
    expect(JSON.stringify([...h.storage])).not.toContain("letter.pdf");
    expect(JSON.stringify([...h.storage])).not.toContain("20 7946");

    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: false, error: "wrong-state", state: "unlocked" });
  });

  it("refuses a passphrase shorter than eight characters, and stays off", async () => {
    const { h } = await stocked();
    expect(await vault(h, { type: "vault-enable", passphrase: "short" })).toMatchObject({ ok: false, error: "weak-passphrase", state: "off" });
    expect(await vault(h, { type: "vault-enable" })).toMatchObject({ ok: false, error: "weak-passphrase", state: "off" });
    expect(h.storage.has(VAULT_KEY)).toBe(false);
    expect(h.storage.get(PROFILE_KEY)).toMatchObject({ identity: { firstName: "Ada" } });
  });

  it("answers every protected request with the one locked answer while locked, and touches neither the page nor storage", async () => {
    const { h, scan, documentId } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    expect(await vault(h, { type: "vault-lock" })).toMatchObject({ ok: true, state: "locked" });
    expect(h.session.has(VAULT_SESSION_KEY)).toBe(false);
    const before = new Map(h.storage);
    const ref = scan.plan.assignments[0]!.ref;
    const requests = [
      { type: "get-profile" },
      { type: "save-profile", profile },
      { type: "list-documents" },
      { type: "add-document", document: cv },
      { type: "update-document", id: documentId, kind: "resume", description: "x" },
      { type: "remove-document", id: documentId },
      { type: "scan-page" },
      { type: "fill-page", tabId: scan.tabId, requests: [{ ref, value: "Ada" }, { ref: "#cv", documentId }] },
      { type: "read-answers", planned: [] },
      { type: "save-answers", chosen: [] },
      { type: "assign-field", tabId: scan.tabId, ref, key: "identity.firstName", entry: 0 },
      { type: "list-site-mappings" },
      { type: "clear-site-mappings" },
      { type: "clear-site-mappings", host: "jobs.example.com" },
      { type: "export-profile", includeDocuments: true },
      { type: "export-profile", includeDocuments: false, passphrase: "an export passphrase" },
      { type: "read-import", text: transferFixture("backup.json"), fileName: "backup.json" },
      { type: "read-import", text: "not even a file", fileName: "x.txt" },
      { type: "apply-import", chosen: [{ id: "field:contact.website", kind: "field", key: "contact.website", value: "https://ada.example" }] },
    ];
    for (const request of requests) {
      expect(await h.send(request), request.type).toEqual({ locked: true });
    }
    expect(h.writes).toEqual([]);
    expect(h.reads.count).toBe(0);
    expect(h.storage).toEqual(before);

    // What needs no protected data still answers.
    expect(await h.send({ type: "get-settings" })).toMatchObject({ settings: { useModel: false } });
    expect(await h.send({ type: "describe-page" })).toMatchObject({ ok: true });
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ ok: true, state: "locked" });
  });

  it("unlocks with the right passphrase only, and serves the stored data again", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    await vault(h, { type: "vault-lock" });
    expect(await vault(h, { type: "vault-unlock", passphrase: "wrong horse" })).toEqual({
      ok: false,
      error: "wrong-passphrase",
      message: "That passphrase is not right.",
      state: "locked",
      locksAt: null,
      autoLockMinutes: 15,
      unfinished: null,
      erasures: 0,
    });
    expect(await vault(h, { type: "vault-unlock", passphrase: 42 })).toMatchObject({ ok: false, error: "wrong-passphrase" });
    expect(await h.send({ type: "get-profile" })).toEqual({ locked: true });
    expect(await vault(h, { type: "vault-unlock", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked" });
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada", lastName: "Lovelace" });
    expect(((await h.send({ type: "list-documents" })) as ListDocumentsResponse).documents).toEqual([expect.objectContaining({ fileName: "cv.pdf", description: "Tailored" })]);
    expect(((await h.send({ type: "list-site-mappings" })) as SiteMappingsResponse).sites).toEqual([expect.objectContaining({ host: "jobs.example.com" })]);
  });

  it("stays unlocked across a worker restart, and is locked once the browser has closed", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    const restarted = harness("job-application.html", undefined, { storage: h.storage, session: h.session });
    expect(((await restarted.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada" });
    const reopened = harness("job-application.html", undefined, { storage: h.storage });
    expect(await vault(reopened, { type: "vault-status" })).toMatchObject({ ok: true, state: "locked" });
    expect(await reopened.send({ type: "get-profile" })).toEqual({ locked: true });
  });

  it("locks itself after the auto-lock time without use, and never with the setting at 0", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    h.clock.now += 14 * MINUTE;
    expect(await h.send({ type: "get-profile" })).toHaveProperty("profile");
    h.clock.now += 14 * MINUTE;
    expect(await h.send({ type: "list-documents" })).toHaveProperty("documents");
    h.clock.now += 15 * MINUTE;
    expect(await h.send({ type: "scan-page" })).toEqual({ locked: true });
    expect(h.session.has(VAULT_SESSION_KEY)).toBe(false);
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ ok: true, state: "locked" });

    // The setting stays readable while locked, and applies at the next use.
    expect(await vault(h, { type: "set-auto-lock", minutes: 0 })).toMatchObject({ ok: true, state: "locked", autoLockMinutes: 0 });
    await vault(h, { type: "vault-unlock", passphrase: PASSPHRASE });
    h.clock.now += 1_000 * MINUTE;
    expect(await h.send({ type: "get-profile" })).toHaveProperty("profile");
  });

  it("reads a half-migrated store, some records plain and some sealed", async () => {
    const { h } = await stocked();
    const plainProfile = h.storage.get(PROFILE_KEY);
    const plainIndex = h.storage.get(DOCUMENTS_KEY);
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    // As a migration cut short would leave it: the profile and the index still plain, the bytes and sites sealed.
    h.storage.set(PROFILE_KEY, plainProfile);
    h.storage.set(DOCUMENTS_KEY, plainIndex);
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada" });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    expect(scan.plan.assignments.find((a) => a.label === "Preferred pronouns")).toMatchObject({ value: "Lovelace" });
    expect(scan.plan.attachments).toEqual([expect.objectContaining({ fileName: "cv.pdf" })]);
    // The next write of a record seals it.
    await h.send({ type: "save-profile", profile });
    expect(isEnvelope(h.storage.get(PROFILE_KEY))).toBe(true);
  });

  it("turns off by putting every record back as it was, with the passphrase only", async () => {
    const { h } = await stocked();
    const original = new Map(h.storage);
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    await vault(h, { type: "vault-lock" });
    expect(await vault(h, { type: "vault-disable", passphrase: "wrong horse" })).toMatchObject({ ok: false, error: "wrong-passphrase", state: "locked" });
    expectSealed(h);
    expect(await vault(h, { type: "vault-disable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "off" });
    expect(h.storage).toEqual(original);
    expect(h.session.size).toBe(0);
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada" });
  });

  it("changes the passphrase, keeping every record as it was sealed", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    const sealedProfile = h.storage.get(PROFILE_KEY);
    expect(await vault(h, { type: "vault-change", current: "wrong horse", next: "battery staple" })).toMatchObject({ ok: false, error: "wrong-passphrase" });
    expect(await vault(h, { type: "vault-change", current: PASSPHRASE, next: "short" })).toMatchObject({ ok: false, error: "weak-passphrase" });
    expect(await vault(h, { type: "vault-change", current: PASSPHRASE, next: "battery staple" })).toMatchObject({ ok: true, state: "unlocked" });
    expect(h.storage.get(PROFILE_KEY)).toBe(sealedProfile);
    expect(JSON.stringify([...h.storage])).not.toContain("battery staple");
    await vault(h, { type: "vault-lock" });
    expect(await vault(h, { type: "vault-unlock", passphrase: PASSPHRASE })).toMatchObject({ ok: false, error: "wrong-passphrase" });
    expect(await vault(h, { type: "vault-unlock", passphrase: "battery staple" })).toMatchObject({ ok: true, state: "unlocked" });
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Ada" });
  });

  it("erases the profile, documents, and remembered sites without the passphrase, keeping settings", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    await vault(h, { type: "vault-lock" });
    expect(await vault(h, { type: "vault-reset" })).toMatchObject({ ok: true, state: "off", erasures: 1 });
    // Only the settings and the erase count stay: a number, which tells every open panel to drop unsaved edits.
    expect([...h.storage.keys()].sort()).toEqual([SETTINGS_KEY, VAULT_ERASURES_KEY].sort());
    expect(h.storage.get(VAULT_ERASURES_KEY)).toBe(1);
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ ok: true, state: "off", erasures: 1 });
    expect(h.session.size).toBe(0);
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile).toMatchObject({ identity: {}, contact: {} });
    expect(await h.send({ type: "list-documents" })).toEqual({ documents: [] });
    expect(await h.send({ type: "list-site-mappings" })).toEqual({ sites: [] });
    expect(await vault(h, { type: "vault-reset" })).toMatchObject({ ok: false, error: "wrong-state", state: "off" });
  });

  /** Sends `message` from inside the next storage write of `key` (mid-migration), once; the answer arrives with the returned promise. */
  function sendDuring(h: Harness, key: string, message: object): { answer: () => Promise<unknown> } {
    const write = h.platform.setSetting;
    let answer: Promise<unknown> | undefined;
    h.platform.setSetting = async (storageKey, value) => {
      if (storageKey === key && !answer) {
        answer = h.send(message);
      }
      return write(storageKey, value);
    };
    return { answer: () => answer ?? Promise.reject(new Error(`no write of ${key}`)) };
  }

  /**
   * Holds a save's write of the profile while `migration` starts, and lets
   * it go when the migration reads the profile, or after a moment when the
   * migration is waiting its turn. Without the locks the migration reads the
   * old profile, the save lands, and the migration writes the old one back.
   */
  function migrateDuringSave(h: Harness, held: (value: unknown) => boolean, migration: object): { migrated: () => Promise<VaultResponse> } {
    const write = h.platform.setSetting;
    const read = h.platform.getSetting;
    let release: () => void = () => undefined;
    let migrating: Promise<VaultResponse> | undefined;
    h.platform.setSetting = async (key, value) => {
      if (key === PROFILE_KEY && !migrating && held(value)) {
        const go = new Promise<void>((resolve) => (release = resolve));
        migrating = vault(h, migration);
        setTimeout(release, 50);
        await go;
      }
      return write(key, value);
    };
    h.platform.getSetting = (async (key: string, fallback: unknown) => {
      const value = await read(key, fallback);
      if (key === PROFILE_KEY && migrating) release();
      return value;
    }) as Platform["getSetting"];
    return { migrated: () => migrating ?? Promise.reject(new Error("no save was held")) };
  }

  it("starts no turn-on while a save is being written: the save lands first, and is sealed", async () => {
    const { h } = await stocked();
    const edited = { ...profile, identity: { firstName: "Augusta", lastName: "King" } };
    const run = migrateDuringSave(h, (value) => !isEnvelope(value), { type: "vault-enable", passphrase: PASSPHRASE });
    expect(await h.send({ type: "save-profile", profile: edited })).toMatchObject({ profile: { identity: { firstName: "Augusta" } } });
    expect(await run.migrated()).toMatchObject({ ok: true, state: "unlocked" });
    expectSealed(h);
    expect(JSON.stringify([...h.storage])).not.toContain("Augusta");
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Augusta" });
  });

  it("starts no turn-off while a save is being written: the save lands first, and is stored plain", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    const edited = { ...profile, identity: { firstName: "Augusta", lastName: "King" } };
    const run = migrateDuringSave(h, isEnvelope, { type: "vault-disable", passphrase: PASSPHRASE });
    expect(await h.send({ type: "save-profile", profile: edited })).toMatchObject({ profile: { identity: { firstName: "Augusta" } } });
    expect(await run.migrated()).toMatchObject({ ok: true, state: "off" });
    expect(h.storage.get(PROFILE_KEY)).toMatchObject({ identity: { firstName: "Augusta" } });
    for (const value of h.storage.values()) expect(isEnvelope(value)).toBe(false);
  });

  it("lets no save land inside a turn-on: it waits, and is sealed", async () => {
    const { h } = await stocked();
    const edited = { ...profile, identity: { firstName: "Augusta", lastName: "King" } };
    // Sent as the migration starts, before the vault record is written.
    const save = sendDuring(h, "vault-migration", { type: "save-profile", profile: edited });
    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked" });
    expect(await save.answer()).toMatchObject({ profile: { identity: { firstName: "Augusta" } } });
    expectSealed(h);
    expect(JSON.stringify([...h.storage])).not.toContain("Augusta");
    expect(((await h.send({ type: "get-profile" })) as GetProfileResponse).profile.identity).toMatchObject({ firstName: "Augusta" });
  });

  it("lets no save land inside a turn-off: it waits, and is stored plain", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    const edited = { ...profile, identity: { firstName: "Augusta", lastName: "King" } };
    // Sent the moment the profile is written back plain, with the vault record still there.
    const save = sendDuring(h, PROFILE_KEY, { type: "save-profile", profile: edited });
    expect(await vault(h, { type: "vault-disable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "off" });
    expect(await save.answer()).toMatchObject({ profile: { identity: { firstName: "Augusta" } } });
    expect(h.storage.get(PROFILE_KEY)).toMatchObject({ identity: { firstName: "Augusta" } });
    for (const value of h.storage.values()) expect(isEnvelope(value)).toBe(false);
  });

  it("answers a fill with what it wrote when a lock lands while the page is being written", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    const ask = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) => {
      if ((message as ContentRequest).type === "apply-fill") await vault(h, { type: "vault-lock" });
      return ask(tabId, message, frameId);
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fill = (await h.send({ type: "fill-page", tabId: scan.tabId, requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })) })) as FillResponse;
    expect(fill.outcome.filled.length).toBe(scan.plan.assignments.length);
    expect(await h.send({ type: "get-profile" })).toEqual({ locked: true });
    // A lock is expected mid-fill: nothing to report.
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("answers a fill with what it wrote when remembering its fields fails for another reason, and reports that failure", async () => {
    const { h } = await stocked();
    const scan = (await h.send({ type: "scan-page" })) as ScanResponse;
    if (!scan.ok) throw new Error(scan.message);
    let broken = false;
    const ask = h.platform.sendTabMessage;
    h.platform.sendTabMessage = async (tabId, message, frameId) => {
      if ((message as ContentRequest).type === "apply-fill") broken = true;
      return ask(tabId, message, frameId);
    };
    const read = h.platform.getSetting;
    h.platform.getSetting = (async (key: string, fallback: unknown) => {
      if (broken && key === DOCUMENTS_KEY) throw new Error("storage went away");
      return read(key, fallback);
    }) as Platform["getSetting"];
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fill = (await h.send({ type: "fill-page", tabId: scan.tabId, requests: scan.plan.assignments.map((a) => ({ ref: a.ref, value: a.value })) })) as FillResponse;
    expect(fill.outcome.filled.length).toBe(scan.plan.assignments.length);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("couldn’t remember"), expect.objectContaining({ message: "storage went away" }));
    errors.mockRestore();
  });

  it("finishes a turn-on a restart cut short when the passphrase is next given", async () => {
    const { h } = await stocked();
    const plainProfile = h.storage.get(PROFILE_KEY);
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    h.storage.set("vault-migration", "seal");
    h.storage.set(PROFILE_KEY, plainProfile);
    const reopened = harness("job-application.html", undefined, { storage: h.storage });
    expect(await vault(reopened, { type: "vault-unlock", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked" });
    expectSealed(reopened);
    expect(reopened.storage.has("vault-migration")).toBe(false);
  });

  it("says when it will lock: each use moves that later, asking does not, and nothing while it cannot lock on time", async () => {
    const { h } = await stocked();
    const start = h.clock.now;
    expect(await vault(h, { type: "vault-status" })).toEqual({ ok: true, state: "off", locksAt: null, autoLockMinutes: 15, unfinished: null, erasures: 0 });
    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked", locksAt: start + 15 * MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.send({ type: "get-profile" });
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ state: "unlocked", locksAt: start + 20 * MINUTE });
    // A panel asking over and over never keeps the vault open.
    h.clock.now += 14 * MINUTE;
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ state: "unlocked", locksAt: start + 20 * MINUTE });
    h.clock.now += 1 * MINUTE;
    expect(await vault(h, { type: "vault-status" })).toEqual({ ok: true, state: "locked", locksAt: null, autoLockMinutes: 15, unfinished: null, erasures: 0 });
    expect(h.session.has(VAULT_SESSION_KEY)).toBe(false);
    await vault(h, { type: "vault-unlock", passphrase: PASSPHRASE });
    expect(await vault(h, { type: "set-auto-lock", minutes: 0 })).toMatchObject({ ok: true, state: "unlocked", locksAt: null, autoLockMinutes: 0 });
    expect(await vault(h, { type: "set-auto-lock", minutes: 60 })).toMatchObject({ ok: true, state: "unlocked", locksAt: h.clock.now + 60 * MINUTE });
  });

  it("changes the auto-lock only through its own request, so a panel's older settings cannot undo it", async () => {
    const h = harness("job-application.html");
    expect(await vault(h, { type: "set-auto-lock", minutes: 60 })).toMatchObject({ ok: true, state: "off", autoLockMinutes: 60 });
    // Another window saves the model settings it loaded before, still saying 15.
    expect(await h.send({ type: "save-settings", settings: { ...settings, useModel: false, autoLockMinutes: 15 } })).toMatchObject({
      settings: { useModel: false, autoLockMinutes: 60 },
    });
    expect(await h.send({ type: "get-settings" })).toMatchObject({ settings: { useModel: false, autoLockMinutes: 60 } });
    // Only the offered choices are kept; anything else is the 15-minute default, never 0 (never).
    expect(await vault(h, { type: "set-auto-lock", minutes: -5 })).toMatchObject({ autoLockMinutes: 15 });
    expect(await vault(h, { type: "set-auto-lock", minutes: 0 })).toMatchObject({ autoLockMinutes: 0 });
    expect(await vault(h, { type: "set-auto-lock", minutes: 7.5 })).toMatchObject({ autoLockMinutes: 15 });
    expect(await vault(h, { type: "set-auto-lock", minutes: 99_999 })).toMatchObject({ autoLockMinutes: 15 });
    expect(await vault(h, { type: "set-auto-lock", minutes: "soon" })).toMatchObject({ autoLockMinutes: 15 });
    expect(await h.send({ type: "get-settings" })).toMatchObject({ settings: { autoLockMinutes: 15 } });
  });

  /** Fails the next `times` writes of `key` that `when` accepts, as a full or failing disk would. */
  function failWrites(h: Harness, key: string, times: number, when: (value: unknown) => boolean): void {
    const write = h.platform.setSetting;
    let left = times;
    h.platform.setSetting = async (storageKey, value) => {
      if (storageKey === key && left > 0 && when(value)) {
        left--;
        throw new Error("disk full");
      }
      return write(storageKey, value);
    };
  }

  it("tries a turn-on that fails partway once more before answering", async () => {
    const { h } = await stocked();
    failWrites(h, DOCUMENTS_KEY, 1, isEnvelope);
    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: true, state: "unlocked", unfinished: null });
    expectSealed(h);
    expect(h.storage.has("vault-migration")).toBe(false);
  });

  it("says a turn-on that keeps failing is unfinished, and finishes it at the next protected request", async () => {
    const { h } = await stocked();
    failWrites(h, DOCUMENTS_KEY, 2, isEnvelope);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    expect(answer).toMatchObject({ ok: false, error: "unfinished", state: "unlocked", unfinished: "seal" });
    expect(JSON.stringify(answer)).not.toContain(PASSPHRASE);
    expect(errors).toHaveBeenCalled();
    expect(h.storage.get("vault-migration")).toBe("seal");
    expect(isEnvelope(h.storage.get(DOCUMENTS_KEY))).toBe(false);
    // Turning on again is refused (it is on); the next use finishes it instead.
    expect(await vault(h, { type: "vault-enable", passphrase: PASSPHRASE })).toMatchObject({ ok: false, error: "wrong-state", unfinished: "seal" });
    expect(((await h.send({ type: "list-documents" })) as ListDocumentsResponse).documents).toEqual([expect.objectContaining({ fileName: "cv.pdf" })]);
    expectSealed(h);
    expect(h.storage.has("vault-migration")).toBe(false);
    expect(await vault(h, { type: "vault-status" })).toMatchObject({ ok: true, state: "unlocked", unfinished: null });
    errors.mockRestore();
  });

  it("says a turn-off that keeps failing is unfinished, and finishes it at the next status check", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    failWrites(h, PROFILE_KEY, 2, (value) => !isEnvelope(value));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await vault(h, { type: "vault-disable", passphrase: PASSPHRASE })).toMatchObject({ ok: false, error: "unfinished", state: "unlocked", unfinished: "open" });
    expect(h.storage.has(VAULT_KEY)).toBe(true);
    expect(await vault(h, { type: "vault-status" })).toEqual({ ok: true, state: "off", locksAt: null, autoLockMinutes: 15, unfinished: null, erasures: 0 });
    for (const value of h.storage.values()) expect(isEnvelope(value)).toBe(false);
    expect(h.storage.get(PROFILE_KEY)).toMatchObject({ identity: { firstName: "Ada" } });
    expect(h.storage.has("vault-migration")).toBe(false);
    errors.mockRestore();
  });

  it("says a damaged vault record is damaged, so erasing is the way out, never a decoding error", async () => {
    const { h } = await stocked();
    await vault(h, { type: "vault-enable", passphrase: PASSPHRASE });
    await vault(h, { type: "vault-lock" });
    const record = h.storage.get(VAULT_KEY) as { kdf: Record<string, unknown> };
    h.storage.set(VAULT_KEY, { ...record, kdf: { ...record.kdf, salt: "%%%%" } });
    expect(await vault(h, { type: "vault-unlock", passphrase: PASSPHRASE })).toMatchObject({ ok: false, error: "damaged", state: "locked" });
    expect(await vault(h, { type: "vault-reset" })).toMatchObject({ ok: true, state: "off" });
  });
});

describe("store review prompt state", () => {
  it("initializes firstSeenAt once on get-review-prompt without rewriting on later reads", async () => {
    const h = harness("contact-form.html");
    let reviewWrites = 0;
    const origSet = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      if (key === REVIEW_PROMPT_KEY) reviewWrites += 1;
      return origSet(key, value);
    };

    const first = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(first.state).toEqual({ firstSeenAt: h.clock.now, successes: 0, dismissed: false });
    expect(reviewWrites).toBe(1);

    const second = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(second.state).toEqual(first.state);
    expect(reviewWrites).toBe(1);
  });

  it("counts successful fills up to REVIEW_MIN_SUCCESSES, stops writing at the cap, and ignores failed fills", async () => {
    const h = harness("contact-form.html");
    let reviewWrites = 0;
    const origSet = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      if (key === REVIEW_PROMPT_KEY) reviewWrites += 1;
      return origSet(key, value);
    };

    await h.send({ type: "save-profile", profile });
    const scanned = (await h.send({ type: "scan-page" })) as Extract<ScanResponse, { ok: true }>;
    expect(scanned.ok).toBe(true);
    const firstField = scanned.plan.assignments[0]!;

    // A fill targeting a missing ref writes nothing and does not increment.
    const failed = (await h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: "#does-not-exist", value: "Ada" }] })) as FillResponse;
    expect(failed.outcome.filled).toEqual([]);
    expect(reviewWrites).toBe(0);

    for (let i = 1; i <= REVIEW_MIN_SUCCESSES + 2; i++) {
      const filled = (await h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: firstField.ref, value: firstField.value }] })) as FillResponse;
      expect(filled.outcome.filled.length).toBeGreaterThan(0);
    }

    const stored = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(stored.state).toEqual({ firstSeenAt: h.clock.now, successes: REVIEW_MIN_SUCCESSES, dismissed: false });
    expect(reviewWrites).toBe(REVIEW_MIN_SUCCESSES);
  });

  it("persists dismissal permanently, serializes against a slow fill write, and stays available while locked", async () => {
    const h = harness("contact-form.html");
    await h.send({ type: "save-profile", profile });
    const scanned = (await h.send({ type: "scan-page" })) as Extract<ScanResponse, { ok: true }>;
    const firstField = scanned.plan.assignments[0]!;

    let releaseFirstWrite: (() => void) | undefined;
    let reviewWrites = 0;
    const origSet = h.platform.setSetting;
    h.platform.setSetting = async (key, value) => {
      if (key === REVIEW_PROMPT_KEY) {
        reviewWrites += 1;
        if (reviewWrites === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
      }
      return origSet(key, value);
    };

    const fillPromise = h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: firstField.ref, value: firstField.value }] }) as Promise<FillResponse>;
    // fill-page answers without waiting for the slow review-prompt write.
    const fillResult = await fillPromise;
    expect(fillResult.outcome.filled).toEqual([firstField.ref]);
    await vi.waitFor(() => expect(releaseFirstWrite).toBeDefined());

    // Dismiss while the fill's review-prompt write is still in flight.
    const dismissPromise = h.send({ type: "dismiss-review-prompt" }) as Promise<GetReviewPromptResponse>;
    releaseFirstWrite?.();
    const dismissed = await dismissPromise;
    expect(dismissed.state).toEqual({ firstSeenAt: h.clock.now, successes: 1, dismissed: true });

    // A later fill does not overwrite dismissed or write again.
    const writesAfterDismiss = reviewWrites;
    await h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: firstField.ref, value: firstField.value }] });
    await h.send({ type: "get-review-prompt" });
    expect(reviewWrites).toBe(writesAfterDismiss);

    // Turning on encryption, locking, and resetting keep review-prompt in the clear and readable.
    await h.send({ type: "vault-enable", passphrase: "correct horse battery staple" });
    await h.send({ type: "vault-lock" });
    const whileLocked = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(whileLocked.state.dismissed).toBe(true);
    await h.send({ type: "vault-reset" });
    const afterReset = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(afterReset.state.dismissed).toBe(true);
  });

  it("never writes review-prompt state on builds without a store listing", async () => {
    const h = harness("contact-form.html", undefined, { storeReviewUrl: undefined });
    await h.send({ type: "save-profile", profile });
    const scanned = (await h.send({ type: "scan-page" })) as Extract<ScanResponse, { ok: true }>;
    const firstField = scanned.plan.assignments[0]!;
    await h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: firstField.ref, value: firstField.value }] });

    const getRes = (await h.send({ type: "get-review-prompt" })) as GetReviewPromptResponse;
    expect(getRes.state.dismissed).toBe(true);
    const dismissRes = (await h.send({ type: "dismiss-review-prompt" })) as GetReviewPromptResponse;
    expect(dismissRes.state.dismissed).toBe(true);
    expect(h.storage.has(REVIEW_PROMPT_KEY)).toBe(false);
  });

  it("never breaks a fill when storing review-prompt state fails", async () => {
    const h = harness("contact-form.html", undefined, { failWrites: new Set([REVIEW_PROMPT_KEY]) });
    await h.send({ type: "save-profile", profile });
    const scanned = (await h.send({ type: "scan-page" })) as Extract<ScanResponse, { ok: true }>;
    const firstField = scanned.plan.assignments[0]!;

    const filled = (await h.send({ type: "fill-page", tabId: scanned.tabId, requests: [{ ref: firstField.ref, value: firstField.value }] })) as FillResponse;
    expect(filled.outcome.filled).toEqual([firstField.ref]);
  });
});
