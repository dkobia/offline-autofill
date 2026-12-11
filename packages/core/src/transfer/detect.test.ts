import { describe, expect, it } from "vitest";
import { FIXTURE_ITERATIONS, FIXTURE_PASSPHRASE, transferFixture } from "../fixtures.test-util";
import { ImportError, MAX_BACKUP_BYTES } from "./backup";
import { detectImport, readImport } from "./detect";

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ImportError) return error.code;
    throw error;
  }
  throw new Error("expected an ImportError");
}

describe("detectImport", () => {
  it("tells the formats apart by content, whatever the file is called", () => {
    expect(detectImport(transferFixture("backup.json"), "anything.txt")).toMatchObject({ source: "backup", protected: false });
    expect(detectImport(transferFixture("backup-protected.json"), "b.json")).toMatchObject({ source: "backup", protected: true });
    expect(detectImport(transferFixture("resume.json"), "resume.json")).toMatchObject({ source: "json-resume" });
    expect(detectImport(transferFixture("card-3.vcf"), "card.json")).toMatchObject({ source: "vcard" });
    expect(detectImport(`﻿${transferFixture("resume.json")}`, "resume.json")).toMatchObject({ source: "json-resume" });
  });

  it("refuses what it cannot read: too large, damaged JSON, or no known format", () => {
    expect(code(() => detectImport("x".repeat(MAX_BACKUP_BYTES + 1), "big.json"))).toBe("too-large");
    expect(code(() => detectImport("{ not json", "backup.json"))).toBe("damaged");
    expect(code(() => detectImport("hello", "notes.txt"))).toBe("unrecognized");
    expect(code(() => detectImport("", "empty.json"))).toBe("unrecognized");
    expect(code(() => detectImport('{"name":"x"}', "other.json"))).toBe("unrecognized");
    expect(code(() => detectImport("[1,2]", "list.json"))).toBe("unrecognized");
  });

  it("measures the cap in UTF-8 bytes, as the panel and the export do, not in characters", () => {
    // Fewer characters than the cap, more bytes: refused, as the file on disk would be.
    const accented = "é".repeat(MAX_BACKUP_BYTES / 2 + 1);
    expect(accented.length).toBeLessThan(MAX_BACKUP_BYTES);
    expect(code(() => detectImport(accented, "big.json"))).toBe("too-large");
  });
});

describe("readImport", () => {
  it("reads each format into a profile, and a backup's documents too", async () => {
    expect(await readImport(transferFixture("resume.json"), "resume.json")).toMatchObject({ source: "json-resume", documents: [], refused: [], profile: { identity: { firstName: "Rowan" } } });
    expect(await readImport(transferFixture("card-4.vcf"), "card.vcf")).toMatchObject({ source: "vcard", documents: [], profile: { contact: { github: "https://github.com/rowanashby" } } });
    const backup = await readImport(transferFixture("backup.json"), "backup.json");
    expect(backup.source).toBe("backup");
    expect(backup.documents).toHaveLength(1);
  });

  it("asks for a protected backup's passphrase, and opens it with the right one", async () => {
    const text = transferFixture("backup-protected.json");
    await expect(readImport(text, "b.json", undefined, FIXTURE_ITERATIONS)).rejects.toMatchObject({ code: "needs-passphrase" });
    await expect(readImport(text, "b.json", "wrong passphrase", FIXTURE_ITERATIONS)).rejects.toMatchObject({ code: "wrong-passphrase" });
    expect((await readImport(text, "b.json", FIXTURE_PASSPHRASE, FIXTURE_ITERATIONS)).profile.identity).toMatchObject({ firstName: "Rowan" });
  });

  it("says when a file holds nothing the profile keeps, and only then", async () => {
    expect(await readImport("BEGIN:VCARD\r\nVERSION:4.0\r\nEND:VCARD\r\n", "empty.vcf")).toMatchObject({ source: "vcard", empty: true, tooLong: [] });
    expect(await readImport(JSON.stringify({ basics: { name: "" }, work: [] }), "resume.json")).toMatchObject({ source: "json-resume", empty: true });
    expect(await readImport(JSON.stringify({ basics: {}, interests: [{ name: "Maps" }] }), "resume.json")).toMatchObject({ empty: true });
    expect(await readImport(transferFixture("resume.json"), "resume.json")).toMatchObject({ empty: false, tooLong: [] });
  });

  it("leaves out an over-long value, and a file whose only value was over-long is not called empty", async () => {
    const long = "x".repeat(1_001);
    const read = await readImport(JSON.stringify({ basics: { name: "Rowan Ashby", label: long, email: `${long}@example.com` } }), "resume.json");
    expect(read.profile.contact.email).toBeUndefined();
    expect(read.profile.identity.firstName).toBe("Rowan");
    expect(read.tooLong).toEqual(["Email"]);
    const only = await readImport(`BEGIN:VCARD\r\nVERSION:4.0\r\nEMAIL:${long}@example.com\r\nEND:VCARD\r\n`, "card.vcf");
    expect(only).toMatchObject({ empty: false, tooLong: ["Email"] });
  });
});
