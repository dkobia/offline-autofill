import { describe, expect, it } from "vitest";
import { MAX_DOCUMENT_BYTES } from "../documents/store";
import { FIXTURE_ITERATIONS, FIXTURE_PASSPHRASE, transferFixture } from "../fixtures.test-util";
import { normalizeProfile } from "../profile/schema";
import {
  BACKUP_FORMAT,
  ImportError,
  buildBackup,
  isProtectedBackup,
  normalizeBackupDocuments,
  openBackup,
  sealBackup,
  serializeBackup,
  utf8ByteLength,
  type BackupDocument,
} from "./backup";

const FAST = 1_000;

const profile = normalizeProfile({ identity: { firstName: "Ada", lastName: "Lovelace" }, contact: { email: "ada@example.com" } });
const pdf: BackupDocument = {
  id: "d1",
  kind: "resume",
  description: "Short",
  fileName: "cv.pdf",
  mimeType: "application/pdf",
  size: 13,
  addedAt: "2026-01-01T00:00:00.000Z",
  data: btoa("%PDF-1.4 fake"),
};

async function failure(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ImportError) return error.code;
    throw error;
  }
  throw new Error("expected an ImportError");
}

describe("backup files", () => {
  it("builds a plain backup of the profile, with documents only when given", () => {
    const without = buildBackup(profile, undefined, "2026-12-11T09:00:00.000Z");
    expect(without).toEqual({ format: BACKUP_FORMAT, version: 1, exportedAt: "2026-12-11T09:00:00.000Z", profile });
    expect("documents" in without).toBe(false);
    expect(buildBackup(profile, [pdf], "2026-12-11T09:00:00.000Z").documents).toEqual([pdf]);
  });

  it("round-trips a plain backup through its text", async () => {
    const text = serializeBackup(buildBackup(profile, [pdf], "2026-12-11T09:00:00.000Z"));
    expect(await openBackup(JSON.parse(text))).toEqual({ exportedAt: "2026-12-11T09:00:00.000Z", profile, documents: [pdf], refused: [] });
  });

  it("seals a backup so nothing of it is readable, and opens it with the passphrase only", async () => {
    const sealed = await sealBackup(buildBackup(profile, [pdf], "2026-12-11T09:00:00.000Z"), "a passphrase", FAST);
    const text = serializeBackup(sealed);
    expect(isProtectedBackup(sealed)).toBe(true);
    expect(Object.keys(sealed)).toEqual(["format", "version", "protected"]);
    for (const secret of ['"Ada"', "Lovelace", "example.com", "cv.pdf", pdf.data, "exportedAt", "a passphrase"]) {
      expect(text).not.toContain(secret);
    }
    expect(await failure(openBackup(sealed, undefined, FIXTURE_ITERATIONS))).toBe("needs-passphrase");
    expect(await failure(openBackup(sealed, "", FIXTURE_ITERATIONS))).toBe("needs-passphrase");
    expect(await failure(openBackup(sealed, "not the passphrase", FIXTURE_ITERATIONS))).toBe("wrong-passphrase");
    expect((await openBackup(JSON.parse(text), "a passphrase", FIXTURE_ITERATIONS)).profile).toEqual(profile);
  });

  it("opens the committed fixtures, plain and protected, to the same contents", async () => {
    const plain = await openBackup(JSON.parse(transferFixture("backup.json")));
    const opened = await openBackup(JSON.parse(transferFixture("backup-protected.json")), FIXTURE_PASSPHRASE, FIXTURE_ITERATIONS);
    expect(opened).toEqual(plain);
    expect(plain.profile.identity).toMatchObject({ firstName: "Rowan", dateOfBirth: "1987-02-14" });
    expect(plain.profile.answers).toHaveLength(2);
    expect(plain.documents).toEqual([expect.objectContaining({ fileName: "rowan-ashby-resume.pdf", kind: "resume" })]);
  });

  it("drops unknown fields, and takes a document's size from its bytes, not from what the file claims", async () => {
    const file = {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt: "not a date",
      extra: "ignored",
      profile: { identity: { firstName: "Ada", bogus: "x" }, settings: { apiKey: "secret" } },
      documents: [{ ...pdf, size: 5, extra: 1 }],
    };
    const opened = await openBackup(file);
    expect(opened.exportedAt).toBe("");
    expect(opened.profile.identity).toEqual({ firstName: "Ada" });
    expect(JSON.stringify(opened)).not.toContain("secret");
    expect(opened.documents[0]).toEqual(pdf);
  });

  it("refuses documents over the cap or without bytes, with a reason, and keeps the rest", () => {
    const big = "A".repeat(Math.ceil(((MAX_DOCUMENT_BYTES + 3) * 4) / 3 / 4) * 4);
    const { documents, refused } = normalizeBackupDocuments([
      pdf,
      { ...pdf, id: "d2", fileName: "huge.pdf", data: big },
      { ...pdf, id: "d3", fileName: "broken.pdf", data: "not base64!" },
      { ...pdf, id: "d4", fileName: "", data: btoa("x") },
      "junk",
    ]);
    expect(documents).toEqual([pdf]);
    expect(refused).toEqual([
      { fileName: "huge.pdf", reason: "too-large" },
      { fileName: "broken.pdf", reason: "damaged" },
      { fileName: "A document", reason: "damaged" },
      { fileName: "A document", reason: "damaged" },
    ]);
  });

  it("keeps two documents that share an id, told apart later by their bytes, and gives one without an id its place", () => {
    const other = { ...pdf, fileName: "cover.pdf", data: btoa("%PDF-1.4 other") };
    const { id: _none, ...anonymous } = { ...pdf, fileName: "notes.pdf" };
    const { documents, refused } = normalizeBackupDocuments([pdf, other, anonymous]);
    expect(refused).toEqual([]);
    expect(documents.map((document) => [document.id, document.fileName])).toEqual([
      ["d1", "cv.pdf"],
      ["document-1", "cover.pdf"],
      ["document-2", "notes.pdf"],
    ]);
    expect(documents[1]!.data).toBe(other.data);
  });

  it("refuses an iteration count far from the vault's as damage, before any key work", async () => {
    const sealed = await sealBackup(buildBackup(profile, undefined, ""), "a passphrase", FAST);
    // Outside tests, the few iterations sealed here are refused, and so is a count that would stall the worker.
    expect(await failure(openBackup(sealed, "a passphrase"))).toBe("damaged");
    const started = Date.now();
    expect(await failure(openBackup({ ...sealed, protected: { ...sealed.protected, iterations: 10_000_000 } }, "a passphrase"))).toBe("damaged");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("counts a text's size in UTF-8 bytes, as a file holds it", () => {
    expect(utf8ByteLength("")).toBe(0);
    expect(utf8ByteLength("abc")).toBe(3);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("£85,000")).toBe(8);
    expect(utf8ByteLength("中")).toBe(3);
    expect(utf8ByteLength("😀")).toBe(4);
    // A lone surrogate becomes the replacement character, three bytes.
    expect(utf8ByteLength("\ud800")).toBe(3);
    for (const text of ["Rowan Ashby", "Zürich · 東京 · 😀", "a\ud800b"]) {
      expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
    }
  });

  it("tells what is wrong with a file that is not a backup this version reads", async () => {
    expect(await failure(openBackup({ basics: {} }))).toBe("unrecognized");
    expect(await failure(openBackup({ format: BACKUP_FORMAT, version: 2, profile: {} }))).toBe("newer-version");
    expect(await failure(openBackup({ format: BACKUP_FORMAT, version: "1", profile: {} }))).toBe("damaged");
    expect(await failure(openBackup({ format: BACKUP_FORMAT, version: 1 }))).toBe("damaged");
    expect(await failure(openBackup({ format: BACKUP_FORMAT, version: 1, profile: {}, documents: {} }))).toBe("damaged");
    expect(await failure(openBackup({ format: BACKUP_FORMAT, version: 1, protected: { kdf: "PBKDF2-SHA256" } }, "x"))).toBe("damaged");
    const sealed = await sealBackup(buildBackup(profile, undefined, ""), "a passphrase", FAST);
    expect(await failure(openBackup({ ...sealed, protected: { ...sealed.protected, kdf: "scrypt" } }, "a passphrase", FIXTURE_ITERATIONS))).toBe("damaged");
  });

  it("refuses a protected backup sealed inside another", async () => {
    const inner = await sealBackup(buildBackup(profile, undefined, ""), "a passphrase", FAST);
    const outer = await sealBackup(inner as never, "a passphrase", FAST);
    expect(await failure(openBackup(outer, "a passphrase", FIXTURE_ITERATIONS))).toBe("damaged");
  });

  it("says each failure in words that name the next step, never the file's content", () => {
    expect(new ImportError("needs-passphrase").message).toBe("This backup is protected. Enter its passphrase.");
    expect(new ImportError("too-large").message).toBe("That file is too big. Files up to 60 MB can be imported.");
    expect(new ImportError("unrecognized").message).toContain("JSON Resume");
  });
});
