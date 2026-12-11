import { describe, expect, it } from "vitest";
import {
  PBKDF2_ITERATIONS,
  RecordUnreadable,
  WrongPassphrase,
  createVault,
  exportKey,
  importKey,
  isBase64,
  isEnvelope,
  isPassphraseSealed,
  SEALED_ITERATIONS,
  isVaultRecord,
  openRecord,
  openWithPassphrase,
  openVault,
  passphraseAcceptable,
  rewrapVault,
  sealRecord,
  sealWithPassphrase,
} from "./crypto";

// Few iterations keep the tests fast; the count is a parameter for exactly that.
const FAST = 1_000;

const profile = { identity: { firstName: "Ada", lastName: "Lovelace" }, contact: { email: "ada@example.com" } };

describe("vault crypto", () => {
  it("derives with PBKDF2-SHA256 at 600,000 iterations unless told otherwise", () => {
    expect(PBKDF2_ITERATIONS).toBe(600_000);
  });

  it("seals a record and opens it again, with nothing of the value in the envelope", async () => {
    const { record, dataKey } = await createVault("correct horse", FAST);
    expect(isVaultRecord(record)).toBe(true);
    expect(record.kdf).toMatchObject({ name: "PBKDF2", hash: "SHA-256", iterations: FAST });
    const sealed = await sealRecord(dataKey, "profile", profile);
    expect(isEnvelope(sealed)).toBe(true);
    // Quoted, as plain JSON holds it: the base64 ciphertext now and then holds the bare word.
    expect(JSON.stringify(sealed)).not.toContain('"Ada"');
    expect(JSON.stringify(sealed)).not.toContain("example.com");
    expect(await openRecord(dataKey, "profile", sealed)).toEqual(profile);

    // The unwrapped key opens what the original sealed.
    const reopened = await openVault(record, "correct horse");
    expect(await openRecord(reopened, "profile", sealed)).toEqual(profile);
  });

  it("uses a fresh IV for every write", async () => {
    const { dataKey } = await createVault("correct horse", FAST);
    const first = await sealRecord(dataKey, "profile", profile);
    const second = await sealRecord(dataKey, "profile", profile);
    expect(first.iv).not.toBe(second.iv);
    expect(first.data).not.toBe(second.data);
  });

  it("refuses a wrong passphrase by the unwrap's own authentication", async () => {
    const { record } = await createVault("correct horse", FAST);
    await expect(openVault(record, "wrong horse")).rejects.toBeInstanceOf(WrongPassphrase);
    await expect(openVault(record, "")).rejects.toBeInstanceOf(WrongPassphrase);
  });

  it("refuses an envelope moved to another storage key, or altered", async () => {
    const { dataKey } = await createVault("correct horse", FAST);
    const sealed = await sealRecord(dataKey, "document:a", "UERG");
    await expect(openRecord(dataKey, "document:b", sealed)).rejects.toBeInstanceOf(RecordUnreadable);
    const altered = { ...sealed, data: sealed.data.slice(0, -4) + (sealed.data.endsWith("AAAA") ? "BBBB" : "AAAA") };
    await expect(openRecord(dataKey, "document:a", altered)).rejects.toBeInstanceOf(RecordUnreadable);
    // Another vault's key opens nothing either.
    const other = await createVault("correct horse", FAST);
    await expect(openRecord(other.dataKey, "document:a", sealed)).rejects.toBeInstanceOf(RecordUnreadable);
  });

  it("tells an envelope from every plain record the extension stores", () => {
    expect(isEnvelope({ vault: 1, iv: "a", data: "b" })).toBe(true);
    expect(isEnvelope(profile)).toBe(false);
    expect(isEnvelope([{ id: "x", kind: "resume" }])).toBe(false);
    expect(isEnvelope("JVBERi0xLjQ=")).toBe(false);
    expect(isEnvelope({ version: 1, sites: {} })).toBe(false);
    expect(isEnvelope(undefined)).toBe(false);
    expect(isEnvelope(null)).toBe(false);
    expect(isEnvelope({ vault: 2, iv: "a", data: "b" })).toBe(false);
    expect(isEnvelope({ vault: 1, iv: 1, data: "b" })).toBe(false);
  });

  it("re-wraps the same data key under a new passphrase, leaving sealed records readable", async () => {
    const { record, dataKey } = await createVault("correct horse", FAST);
    const sealed = await sealRecord(dataKey, "profile", profile);
    const next = await rewrapVault(record, dataKey, "battery staple", FAST);
    expect(next.kdf.salt).not.toBe(record.kdf.salt);
    await expect(openVault(next, "correct horse")).rejects.toBeInstanceOf(WrongPassphrase);
    const key = await openVault(next, "battery staple");
    expect(await openRecord(key, "profile", sealed)).toEqual(profile);
  });

  it("exports and imports the data key for the session copy", async () => {
    const { dataKey } = await createVault("correct horse", FAST);
    const sealed = await sealRecord(dataKey, "profile", profile);
    const copy = await importKey(await exportKey(dataKey));
    expect(await openRecord(copy, "profile", sealed)).toEqual(profile);
  });

  it("derives the same key from a passphrase typed in either Unicode form", async () => {
    const composed = "café au lait";
    const decomposed = "café au lait";
    const { record } = await createVault(composed, FAST);
    await expect(openVault(record, decomposed)).resolves.toBeDefined();
  });

  it("seals large records, such as a document's bytes", async () => {
    const { dataKey } = await createVault("correct horse", FAST);
    const bytes = "A".repeat(3 * 1024 * 1024);
    const sealed = await sealRecord(dataKey, "document:big", bytes);
    expect(await openRecord(dataKey, "document:big", sealed)).toBe(bytes);
  });

  it("accepts a passphrase of at least eight characters", () => {
    expect(passphraseAcceptable("1234567")).toBe(false);
    expect(passphraseAcceptable("12345678")).toBe(true);
    // Characters, not UTF-16 units.
    expect(passphraseAcceptable("😀😀😀😀")).toBe(false);
  });

  it("refuses records it did not write", async () => {
    const { record } = await createVault("correct horse", FAST);
    expect(isVaultRecord({ ...record, version: 2 })).toBe(false);
    expect(isVaultRecord({ ...record, kdf: { ...record.kdf, iterations: 0 } })).toBe(false);
    expect(isVaultRecord({ ...record, kdf: { ...record.kdf, name: "scrypt" } })).toBe(false);
    expect(isVaultRecord({ ...record, wrapped: undefined })).toBe(false);
    expect(isVaultRecord(null)).toBe(false);
    // Damaged base64, or the wrong number of bytes, is a damaged record, not a decoding error later.
    expect(isVaultRecord({ ...record, kdf: { ...record.kdf, salt: "not base64!" } })).toBe(false);
    expect(isVaultRecord({ ...record, kdf: { ...record.kdf, salt: record.kdf.salt.slice(4) } })).toBe(false);
    expect(isVaultRecord({ ...record, wrapped: { ...record.wrapped, iv: `${record.wrapped.iv.slice(1)}%` } })).toBe(false);
    expect(isVaultRecord({ ...record, wrapped: { ...record.wrapped, data: "" } })).toBe(false);
    expect(isVaultRecord({ ...record, wrapped: { ...record.wrapped, data: `${record.wrapped.data}AAAA` } })).toBe(false);
    await expect(openVault({ ...record, version: 2 } as never, "correct horse")).rejects.toBeInstanceOf(TypeError);
  });
});

describe("passphrase sealing (backups)", () => {
  const text = JSON.stringify(profile);
  /** These tests seal with FAST iterations; opening outside tests accepts only counts near the vault's. */
  const range = { min: FAST, max: SEALED_ITERATIONS.max };

  it("seals a text under a passphrase and opens it with the same passphrase and purpose only", async () => {
    const sealed = await sealWithPassphrase(text, "correct horse", "purpose:1", FAST);
    expect(isPassphraseSealed(sealed, range)).toBe(true);
    expect(sealed.iterations).toBe(FAST);
    expect(JSON.stringify(sealed)).not.toContain("example.com");
    expect(await openWithPassphrase(sealed, "correct horse", "purpose:1", range)).toBe(text);
    await expect(openWithPassphrase(sealed, "wrong horse", "purpose:1", range)).rejects.toBeInstanceOf(WrongPassphrase);
    await expect(openWithPassphrase(sealed, "correct horse", "purpose:2", range)).rejects.toBeInstanceOf(WrongPassphrase);
  });

  it("uses a fresh salt and IV every time", async () => {
    const a = await sealWithPassphrase(text, "correct horse", "p", FAST);
    const b = await sealWithPassphrase(text, "correct horse", "p", FAST);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.data).not.toBe(b.data);
  });

  it("defaults to the vault's iteration count, and refuses one out of range", async () => {
    await expect(sealWithPassphrase(text, "correct horse", "p", 0)).rejects.toBeInstanceOf(RangeError);
    await expect(sealWithPassphrase(text, "correct horse", "p", 10_000_001)).rejects.toBeInstanceOf(RangeError);
  });

  it("refuses an altered text as it refuses a wrong passphrase", async () => {
    const sealed = await sealWithPassphrase(text, "correct horse", "p", FAST);
    const flipped = sealed.data.startsWith("A") ? `B${sealed.data.slice(1)}` : `A${sealed.data.slice(1)}`;
    await expect(openWithPassphrase({ ...sealed, data: flipped }, "correct horse", "p", range)).rejects.toBeInstanceOf(WrongPassphrase);
  });

  it("accepts only iteration counts near the vault's own, so a crafted file cannot stall the worker", async () => {
    const sealed = await sealWithPassphrase(text, "correct horse", "p", FAST);
    expect(SEALED_ITERATIONS).toEqual({ min: 100_000, max: 2 * PBKDF2_ITERATIONS });
    // By default (outside tests), the few iterations these tests seal with are refused, and so are millions.
    expect(isPassphraseSealed(sealed)).toBe(false);
    expect(isPassphraseSealed({ ...sealed, iterations: PBKDF2_ITERATIONS })).toBe(true);
    expect(isPassphraseSealed({ ...sealed, iterations: 2 * PBKDF2_ITERATIONS + 1 })).toBe(false);
    expect(isPassphraseSealed({ ...sealed, iterations: 10_000_000 })).toBe(false);
    expect(isPassphraseSealed({ ...sealed, iterations: 99_999 })).toBe(false);
    await expect(openWithPassphrase({ ...sealed, iterations: 10_000_000 }, "correct horse", "p")).rejects.toBeInstanceOf(TypeError);
  });

  it("checks base64 by a scan that takes a document's length", () => {
    expect(isBase64("")).toBe(true);
    expect(isBase64("QUJD")).toBe(true);
    expect(isBase64("QUI=")).toBe(true);
    expect(isBase64("QQ==")).toBe(true);
    expect(isBase64("QQ=")).toBe(false);
    expect(isBase64("Q===")).toBe(false);
    expect(isBase64("QU=D")).toBe(false);
    expect(isBase64("QU D")).toBe(false);
    expect(isBase64("A".repeat(16 * 1024 * 1024))).toBe(true);
  });

  it("tells malformed sealed data apart before any decoding", async () => {
    const sealed = await sealWithPassphrase(text, "correct horse", "p", FAST);
    expect(isPassphraseSealed({ ...sealed, salt: "AAAA" }, range)).toBe(false);
    expect(isPassphraseSealed({ ...sealed, iv: "not base64!" })).toBe(false);
    expect(isPassphraseSealed({ ...sealed, iterations: 0 })).toBe(false);
    expect(isPassphraseSealed({ ...sealed, data: "" })).toBe(false);
    expect(isPassphraseSealed(null)).toBe(false);
    expect(isPassphraseSealed(sealed, range)).toBe(true);
    await expect(openWithPassphrase({ ...sealed, iterations: 1.5 }, "correct horse", "p", range)).rejects.toBeInstanceOf(TypeError);
  });
});
