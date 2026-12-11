// What an imported file is, and what it holds: an Offline Autofill backup
// (opened with its passphrase when protected), a JSON Resume, or a vCard,
// told apart by content, never by the name alone. Every way it can fail is
// an ImportError with a code the panel places and a sentence it shows.

import { isProfileEmpty, type Profile } from "../profile/schema";
import type { IterationRange } from "../vault/crypto";
import { ImportError, MAX_BACKUP_BYTES, utf8ByteLength, isBackupFile, isProtectedBackup, openBackup, type BackupDocument, type RefusedDocument } from "./backup";
import { fromJsonResume, isJsonResume } from "./json-resume";
import { capImported } from "./limits";
import { fromVCard, isVCard } from "./vcard";

export type ImportSource = "backup" | "json-resume" | "vcard";

/** What a file holds, normalized, ready to compare with the profile. */
export interface ImportedData {
  source: ImportSource;
  profile: Profile;
  /** A backup's documents, with their bytes; none from other formats. */
  documents: BackupDocument[];
  /** A backup's documents left out, and why. */
  refused: RefusedDocument[];
  /** Values left out for their length (`capImported`), by label. */
  tooLong: string[];
  /** Whether the file held nothing the profile keeps: no value, no document, nothing refused. */
  empty: boolean;
}

/** A file as recognized, before anything is opened. */
export type DetectedImport =
  | { source: "backup"; file: unknown; protected: boolean }
  | { source: "json-resume"; resume: unknown }
  | { source: "vcard"; text: string };

/**
 * Recognizes a file by its content. A file over the cap (in UTF-8 bytes, as
 * the panel and the export count it) is refused before it is parsed; JSON that is neither a backup nor a JSON Resume is not
 * recognized; a ".json" that is not even JSON is damaged.
 */
export function detectImport(text: string, fileName: string): DetectedImport {
  if (utf8ByteLength(text) > MAX_BACKUP_BYTES) {
    throw new ImportError("too-large");
  }
  if (isVCard(text)) {
    return { source: "vcard", text };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new ImportError(/\.json$/i.test(fileName.trim()) && text.trim() !== "" ? "damaged" : "unrecognized");
  }
  if (isBackupFile(parsed)) {
    return { source: "backup", file: parsed, protected: isProtectedBackup(parsed) };
  }
  if (isJsonResume(parsed)) {
    return { source: "json-resume", resume: parsed };
  }
  throw new ImportError("unrecognized");
}

/** Reads a file into what it holds; a protected backup needs its passphrase. Throws ImportError. */
export async function readImport(text: string, fileName: string, passphrase?: string, iterations?: IterationRange): Promise<ImportedData> {
  const read = await readSource(detectImport(text, fileName), passphrase, iterations);
  const { profile, tooLong } = capImported(read.profile);
  const empty = isProfileEmpty(profile) && tooLong.length === 0 && read.documents.length === 0 && read.refused.length === 0;
  return { ...read, profile, tooLong, empty };
}

async function readSource(
  detected: DetectedImport,
  passphrase: string | undefined,
  iterations: IterationRange | undefined,
): Promise<Pick<ImportedData, "source" | "profile" | "documents" | "refused">> {
  switch (detected.source) {
    case "backup": {
      const opened = await openBackup(detected.file, passphrase, iterations);
      return { source: "backup", profile: opened.profile, documents: opened.documents, refused: opened.refused };
    }
    case "json-resume":
      return { source: "json-resume", profile: fromJsonResume(detected.resume), documents: [], refused: [] };
    case "vcard":
      return { source: "vcard", profile: fromVCard(detected.text), documents: [], refused: [] };
  }
}
