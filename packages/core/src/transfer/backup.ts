// The backup file: the profile, and the documents when the user includes
// them, as one JSON file the user saves and can import again in another
// browser. Plain, or protected: the plain JSON sealed under a passphrase the
// user chooses for the file (PBKDF2-SHA256 and AES-GCM, as the vault), which
// is never the vault's own key and never stored.
//
// Whatever a file holds is untrusted: a protected file says how to open it
// and nothing else, and what opens is normalized like a stored record, with
// unknown fields dropped and documents over the cap refused with a reason.

import { MAX_DOCUMENT_BYTES, base64ByteLength, normalizeDocuments, type StoredDocument } from "../documents/store";
import { normalizeProfile, type Profile } from "../profile/schema";
import {
  PBKDF2_ITERATIONS,
  SEALED_ITERATIONS,
  WrongPassphrase,
  isBase64,
  isPassphraseSealed,
  openWithPassphrase,
  sealWithPassphrase,
  type IterationRange,
  type PassphraseSealed,
} from "../vault/crypto";

export const BACKUP_FORMAT = "offline-autofill-backup";
export const BACKUP_VERSION = 1;
/**
 * The largest file import reads and export writes, in bytes: a profile and
 * a few documents at their 10 MB cap, base64. Export refuses to write a
 * file that import would refuse to read.
 */
export const MAX_BACKUP_BYTES = 60 * 1024 * 1024;

/**
 * A text's size in UTF-8 bytes, as a file on disk holds it: the unit the cap
 * is in, wherever it is checked (the picked file, the text read from it, the
 * file an export writes). Counted without encoding, so a large text costs
 * no copy; a lone surrogate counts as the replacement character it becomes.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      index++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
/** Binds a protected backup's ciphertext to its purpose. */
const BACKUP_PURPOSE = `${BACKUP_FORMAT}:${BACKUP_VERSION}`;
const KDF = "PBKDF2-SHA256";

/** A document with its bytes, base64, as a backup carries it. */
export interface BackupDocument extends StoredDocument {
  data: string;
}

export interface PlainBackup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  /** ISO timestamp of the export. */
  exportedAt: string;
  profile: Profile;
  documents?: BackupDocument[];
}

export interface ProtectedBackup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  /** The plain backup's JSON, sealed; nothing else is in the clear. */
  protected: { kdf: typeof KDF } & PassphraseSealed;
}

export type BackupFile = PlainBackup | ProtectedBackup;

/**
 * Why a file cannot be imported: it is protected and no passphrase was
 * given, the passphrase does not open it, it is no format the extension
 * reads, it is over the size cap, it is broken, or a newer version wrote it.
 */
export type ImportErrorCode = "needs-passphrase" | "wrong-passphrase" | "unrecognized" | "too-large" | "damaged" | "newer-version";

const IMPORT_ERRORS: Record<ImportErrorCode, string> = {
  "needs-passphrase": "This backup is protected. Enter its passphrase.",
  "wrong-passphrase": "That passphrase doesn’t open this file. Check it and try again.",
  unrecognized: "This isn’t a file Offline Autofill can import. Choose a backup, a JSON Resume (.json), or a vCard (.vcf).",
  "too-large": `That file is too big. Files up to ${MAX_BACKUP_BYTES / 1024 / 1024} MB can be imported.`,
  damaged: "This file is damaged and can’t be read.",
  "newer-version": "A newer version of Offline Autofill made this backup. Update the extension and try again.",
};

/** A file that cannot be imported, with a sentence that says what to do. Never carries the file's content or a passphrase. */
export class ImportError extends Error {
  constructor(readonly code: ImportErrorCode) {
    super(IMPORT_ERRORS[code]);
    this.name = "ImportError";
  }
}

/** A document in a backup that is left out, and why. */
export interface RefusedDocument {
  fileName: string;
  reason: "too-large" | "damaged";
}

/** What a backup holds once opened and normalized. */
export interface OpenedBackup {
  exportedAt: string;
  profile: Profile;
  documents: BackupDocument[];
  refused: RefusedDocument[];
}

/** The plain backup of a profile and, when given, documents with their bytes. */
export function buildBackup(profile: Profile, documents: readonly BackupDocument[] | undefined, exportedAt: string): PlainBackup {
  const backup: PlainBackup = { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt, profile: normalizeProfile(profile) };
  if (documents !== undefined) {
    backup.documents = normalizeBackupDocuments(documents).documents;
  }
  return backup;
}

/** The backup sealed under the passphrase; the passphrase goes nowhere else. */
export async function sealBackup(backup: PlainBackup, passphrase: string, iterations: number = PBKDF2_ITERATIONS): Promise<ProtectedBackup> {
  const sealed = await sealWithPassphrase(JSON.stringify(backup), passphrase, BACKUP_PURPOSE, iterations);
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, protected: { kdf: KDF, ...sealed } };
}

/** The file's text: indented, so a plain backup reads in any editor. */
export function serializeBackup(file: BackupFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Whether a parsed JSON value says it is a backup (of any version). */
export function isBackupFile(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as { format?: unknown }).format === BACKUP_FORMAT;
}

/** Whether a parsed backup is protected, so the panel asks for its passphrase before anything else. */
export function isProtectedBackup(value: unknown): boolean {
  return isBackupFile(value) && "protected" in (value as object);
}

/**
 * Opens a parsed backup: checks its version, unseals it with the passphrase
 * when it is protected, and normalizes what it holds. Throws ImportError.
 */
export async function openBackup(file: unknown, passphrase?: string, iterations: IterationRange = SEALED_ITERATIONS): Promise<OpenedBackup> {
  const plain = isProtectedBackup(file) ? await unseal(checkVersion(file), passphrase, iterations) : checkVersion(file);
  return readPlain(plain);
}

function checkVersion(file: unknown): Record<string, unknown> {
  if (!isBackupFile(file)) {
    throw new ImportError("unrecognized");
  }
  const record = file as Record<string, unknown>;
  if (typeof record.version === "number" && Number.isInteger(record.version) && record.version > BACKUP_VERSION) {
    throw new ImportError("newer-version");
  }
  if (record.version !== BACKUP_VERSION) {
    throw new ImportError("damaged");
  }
  return record;
}

async function unseal(file: Record<string, unknown>, passphrase: string | undefined, iterations: IterationRange): Promise<Record<string, unknown>> {
  const sealed = file.protected as Record<string, unknown> | null;
  // An iteration count outside the range is damage, refused before any key work.
  if (typeof sealed !== "object" || sealed === null || sealed.kdf !== KDF || !isPassphraseSealed(sealed, iterations)) {
    throw new ImportError("damaged");
  }
  if (passphrase === undefined || passphrase === "") {
    throw new ImportError("needs-passphrase");
  }
  let text: string;
  try {
    text = await openWithPassphrase(sealed, passphrase, BACKUP_PURPOSE, iterations);
  } catch (error) {
    throw new ImportError(error instanceof WrongPassphrase ? "wrong-passphrase" : "damaged");
  }
  let inner: unknown;
  try {
    inner = JSON.parse(text);
  } catch {
    throw new ImportError("damaged");
  }
  // What is sealed is a plain backup; one sealed inside another is no file this code wrote.
  if (isProtectedBackup(inner)) {
    throw new ImportError("damaged");
  }
  return checkVersion(inner);
}

function readPlain(file: Record<string, unknown>): OpenedBackup {
  if (typeof file.profile !== "object" || file.profile === null || Array.isArray(file.profile)) {
    throw new ImportError("damaged");
  }
  if (file.documents !== undefined && !Array.isArray(file.documents)) {
    throw new ImportError("damaged");
  }
  const { documents, refused } = normalizeBackupDocuments(file.documents ?? []);
  const exportedAt = typeof file.exportedAt === "string" && !Number.isNaN(Date.parse(file.exportedAt)) ? file.exportedAt : "";
  return { exportedAt, profile: normalizeProfile(file.profile), documents, refused };
}

/**
 * Documents with their bytes, coerced like stored ones: the size is what the
 * bytes say, never what the file claims; bytes over the cap, missing, or not
 * base64 are refused with a reason. A file's ids mean little here (an
 * import gives every document a new one): an entry that repeats an id, or
 * has none, takes its place in the file as its id, so two entries that share
 * an id are two documents, told apart by their bytes; the same file twice is
 * caught where documents are compared (`sameDocument`).
 */
export function normalizeBackupDocuments(raw: unknown): { documents: BackupDocument[]; refused: RefusedDocument[] } {
  const documents: BackupDocument[] = [];
  const refused: RefusedDocument[] = [];
  if (!Array.isArray(raw)) {
    return { documents, refused };
  }
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const input = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const named = typeof input.fileName === "string" && input.fileName.trim() !== "" ? input.fileName.replace(/\s+/g, " ").trim().slice(0, 255) : "A document";
    const data = typeof input.data === "string" ? input.data : "";
    if (data === "" || !isBase64(data)) {
      refused.push({ fileName: named, reason: "damaged" });
      continue;
    }
    const size = base64ByteLength(data);
    if (size > MAX_DOCUMENT_BYTES) {
      refused.push({ fileName: named, reason: "too-large" });
      continue;
    }
    const given = typeof input.id === "string" ? input.id.trim().slice(0, 64) : "";
    const id = given !== "" && !seen.has(given) ? given : `document-${index}`;
    seen.add(id);
    const [document] = normalizeDocuments([{ ...input, id, size }]);
    if (!document) {
      refused.push({ fileName: named, reason: "damaged" });
      continue;
    }
    documents.push({ ...document, data });
  }
  return { documents, refused };
}
