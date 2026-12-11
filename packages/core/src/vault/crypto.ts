// Encryption at rest for the stored profile, documents, and remembered sites.
//
// A random 256-bit AES-GCM data key encrypts each stored record on its own.
// The data key is wrapped (AES-GCM over its raw bytes) by a key-encryption
// key that PBKDF2-SHA256 derives from the user's passphrase and a random
// salt. A wrong passphrase fails the unwrap's authentication; there is no
// separate check value to test guesses against.
//
// WebCrypto only (`crypto.subtle`, a standard global like `Document`): no
// browser extension API and no network, so core stays pure and Node runs it.

/** The vault record's shape version. */
export const VAULT_VERSION = 1;
/** PBKDF2-SHA256 iterations for a new or re-wrapped vault (OWASP's figure for PBKDF2-HMAC-SHA256). */
export const PBKDF2_ITERATIONS = 600_000;
/** The shortest passphrase accepted; nothing else is imposed. */
export const MIN_PASSPHRASE_LENGTH = 8;

const SALT_BYTES = 16;
const IV_BYTES = 12;
/** A record's iteration count outside this range is not a vault this code wrote. */
const MAX_ITERATIONS = 10_000_000;
/** Binds the wrapped data key to its purpose, so a record envelope can never pass for it. */
const WRAP_AAD = "offline-autofill:vault-key:1";
/** A wrapped data key: 32 key bytes and the 16-byte GCM tag. */
const WRAPPED_BYTES = 48;

/** Stored in the clear: how to derive the key-encryption key, and the data key it wraps. Base64 fields. */
export interface VaultRecord {
  version: typeof VAULT_VERSION;
  kdf: { name: "PBKDF2"; hash: "SHA-256"; iterations: number; salt: string };
  wrapped: { iv: string; data: string };
}

/** One stored record, encrypted: AES-GCM over its JSON, with its storage key as additional authenticated data. */
export interface SealedRecord {
  vault: typeof VAULT_VERSION;
  iv: string;
  data: string;
}

/** The passphrase does not open the vault. */
export class WrongPassphrase extends Error {
  constructor() {
    super("The passphrase does not open the vault.");
    this.name = "WrongPassphrase";
  }
}

/** A sealed record that does not open under the data key for its storage key: altered, or moved from another key. */
export class RecordUnreadable extends Error {
  constructor(storageKey: string) {
    super(`The stored record "${storageKey}" could not be decrypted.`);
    this.name = "RecordUnreadable";
  }
}

/** Whether a passphrase is long enough to set: at least MIN_PASSPHRASE_LENGTH characters. */
export function passphraseAcceptable(passphrase: string): boolean {
  return [...passphrase].length >= MIN_PASSPHRASE_LENGTH;
}

/** Tells a sealed record from a plain one, so reads accept both while a migration is half done. */
export function isEnvelope(value: unknown): value is SealedRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record.vault === VAULT_VERSION && typeof record.iv === "string" && typeof record.data === "string";
}

export function isVaultRecord(value: unknown): value is VaultRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as { version?: unknown; kdf?: Record<string, unknown>; wrapped?: Record<string, unknown> };
  const kdf = record.kdf;
  const wrapped = record.wrapped;
  return (
    record.version === VAULT_VERSION &&
    typeof kdf === "object" &&
    kdf !== null &&
    kdf.name === "PBKDF2" &&
    kdf.hash === "SHA-256" &&
    Number.isInteger(kdf.iterations) &&
    (kdf.iterations as number) >= 1 &&
    (kdf.iterations as number) <= MAX_ITERATIONS &&
    isBase64Of(kdf.salt, SALT_BYTES) &&
    typeof wrapped === "object" &&
    wrapped !== null &&
    isBase64Of(wrapped.iv, IV_BYTES) &&
    isBase64Of(wrapped.data, WRAPPED_BYTES)
  );
}

/**
 * Whether a text is well-formed base64 (the standard alphabet, padded to a
 * multiple of four). A scan, not a regular expression: a document's bytes
 * run to millions of characters, past what a backtracking match can take.
 */
export function isBase64(text: string): boolean {
  if (text.length % 4 !== 0) {
    return false;
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const end = text.length - padding;
  for (let index = 0; index < end; index++) {
    const code = text.charCodeAt(index);
    const ok =
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      (code >= 48 && code <= 57) || // 0-9
      code === 43 || // +
      code === 47; // /
    if (!ok) {
      return false;
    }
  }
  return true;
}

/** Well-formed base64 of exactly `bytes` bytes, so a damaged record is told apart before any decoding throws. */
function isBase64Of(value: unknown, bytes: number): boolean {
  if (typeof value !== "string" || !isBase64(value)) {
    return false;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding === bytes;
}

/** A new vault: a random data key, wrapped under the passphrase. */
export async function createVault(passphrase: string, iterations: number = PBKDF2_ITERATIONS): Promise<{ record: VaultRecord; dataKey: CryptoKey }> {
  const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  return { record: await wrap(dataKey, passphrase, iterations), dataKey };
}

/** The data key the passphrase unwraps. Throws WrongPassphrase when it does not. */
export async function openVault(record: VaultRecord, passphrase: string): Promise<CryptoKey> {
  if (!isVaultRecord(record)) {
    throw new TypeError("Not a vault record.");
  }
  const kek = await deriveKek(passphrase, fromBase64(record.kdf.salt), record.kdf.iterations);
  let raw: ArrayBuffer;
  try {
    raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(record.wrapped.iv), additionalData: encode(WRAP_AAD) }, kek, fromBase64(record.wrapped.data));
  } catch {
    throw new WrongPassphrase();
  }
  return importRawKey(new Uint8Array(raw));
}

/** The same data key under a new passphrase (fresh salt and IV); no record needs encrypting again. */
export async function rewrapVault(record: VaultRecord, dataKey: CryptoKey, passphrase: string, iterations: number = PBKDF2_ITERATIONS): Promise<VaultRecord> {
  if (!isVaultRecord(record)) {
    throw new TypeError("Not a vault record.");
  }
  return wrap(dataKey, passphrase, iterations);
}

/** Encrypts one record's JSON under the data key, bound to the storage key it is written to. */
export async function sealRecord(dataKey: CryptoKey, storageKey: string, value: unknown): Promise<SealedRecord> {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`Nothing to seal for "${storageKey}".`);
  }
  const iv = randomBytes(IV_BYTES);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(storageKey) }, dataKey, encode(json));
  return { vault: VAULT_VERSION, iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
}

/** The record a sealed envelope holds. Throws RecordUnreadable when it was altered or written under another storage key. */
export async function openRecord(dataKey: CryptoKey, storageKey: string, envelope: SealedRecord): Promise<unknown> {
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: encode(storageKey) }, dataKey, fromBase64(envelope.data));
  } catch {
    throw new RecordUnreadable(storageKey);
  }
  return JSON.parse(new TextDecoder().decode(plain)) as unknown;
}

/** The data key's raw bytes, base64, for the session copy that keeps the vault unlocked across a worker restart. */
export async function exportKey(dataKey: CryptoKey): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.exportKey("raw", dataKey)));
}

/** A data key from its exported form. */
export function importKey(raw: string): Promise<CryptoKey> {
  return importRawKey(fromBase64(raw));
}

/**
 * A text sealed under a passphrase alone, for something that leaves the
 * vault (a backup file): AES-GCM under a key PBKDF2-SHA256 derives from the
 * passphrase and its own random salt. Base64 fields.
 */
export interface PassphraseSealed {
  iterations: number;
  salt: string;
  iv: string;
  data: string;
}

/** Well-formed passphrase-sealed data: iterations in range, a salt and an IV of the right size, and base64 data at least a GCM tag long. */
/** The PBKDF2 iteration counts a sealed file may name. */
export interface IterationRange {
  min: number;
  max: number;
}

/**
 * Near the vault's own count, and nothing else: the count comes from the
 * file, so a crafted one could otherwise make the key derivation run for
 * minutes, or derive a key with next to no work. Tests that seal with few
 * iterations open with a range of their own.
 */
export const SEALED_ITERATIONS: IterationRange = { min: 100_000, max: 2 * PBKDF2_ITERATIONS };

export function isPassphraseSealed(value: unknown, iterations: IterationRange = SEALED_ITERATIONS): value is PassphraseSealed {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const sealed = value as Record<string, unknown>;
  return (
    Number.isInteger(sealed.iterations) &&
    (sealed.iterations as number) >= Math.max(1, iterations.min) &&
    (sealed.iterations as number) <= Math.min(MAX_ITERATIONS, iterations.max) &&
    isBase64Of(sealed.salt, SALT_BYTES) &&
    isBase64Of(sealed.iv, IV_BYTES) &&
    typeof sealed.data === "string" &&
    sealed.data.length >= 24 &&
    isBase64(sealed.data)
  );
}

/** Seals a text under a passphrase, bound to `purpose` (additional authenticated data), with a fresh salt and IV. */
export async function sealWithPassphrase(text: string, passphrase: string, purpose: string, iterations: number = PBKDF2_ITERATIONS): Promise<PassphraseSealed> {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
    throw new RangeError("Iterations out of range.");
  }
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKek(passphrase, salt, iterations);
  const iv = randomBytes(IV_BYTES);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(purpose) }, key, encode(text));
  return { iterations, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
}

/**
 * The text a passphrase opens. Throws WrongPassphrase when it does not:
 * GCM cannot tell a wrong passphrase from altered data, and neither can this.
 */
export async function openWithPassphrase(
  sealed: PassphraseSealed,
  passphrase: string,
  purpose: string,
  iterations: IterationRange = SEALED_ITERATIONS,
): Promise<string> {
  if (!isPassphraseSealed(sealed, iterations)) {
    throw new TypeError("Not passphrase-sealed data.");
  }
  const key = await deriveKek(passphrase, fromBase64(sealed.salt), sealed.iterations);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encode(purpose) }, key, fromBase64(sealed.data));
  } catch {
    throw new WrongPassphrase();
  }
  return new TextDecoder().decode(plain);
}

async function wrap(dataKey: CryptoKey, passphrase: string, iterations: number): Promise<VaultRecord> {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
    throw new RangeError("Iterations out of range.");
  }
  const salt = randomBytes(SALT_BYTES);
  const kek = await deriveKek(passphrase, salt, iterations);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", dataKey));
  const iv = randomBytes(IV_BYTES);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(WRAP_AAD) }, kek, raw);
  return {
    version: VAULT_VERSION,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: toBase64(salt) },
    wrapped: { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) },
  };
}

/** PBKDF2-SHA256 over the passphrase's NFC form, so the same passphrase typed on another keyboard derives the same key. */
async function deriveKek(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", encode(passphrase.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Extractable, so the key can be copied to session storage and re-wrapped under a new passphrase. */
function importRawKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function encode(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/** Chunked, since a document's sealed bytes run to megabytes and spreading them all at once overflows the call stack. */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let start = 0; start < bytes.length; start += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
