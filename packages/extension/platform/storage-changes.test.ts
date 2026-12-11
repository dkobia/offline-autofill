import { describe, expect, it } from "vitest";
import { storageChangesOf } from "./storage-changes";

describe("storage changes", () => {
  it("reports which watched key appeared, went, or changed, and where, never a value", () => {
    const changes = storageChangesOf(
      {
        vault: { newValue: { secret: 1 } },
        "vault-migration": { oldValue: "seal" },
        settings: { oldValue: { a: 1 }, newValue: { a: 2 } },
        profile: { newValue: "not watched" },
      },
      "local",
      ["vault", "vault-migration", "settings", "vault-erasures"],
    );
    expect(changes).toEqual([
      { key: "vault", area: "local", change: "added" },
      { key: "vault-migration", area: "local", change: "removed" },
      { key: "settings", area: "local", change: "changed" },
    ]);
    expect(JSON.stringify(changes)).not.toContain("secret");
  });

  it("reports the session area, and ignores the others", () => {
    expect(storageChangesOf({ "vault-session": { oldValue: { key: "k" } } }, "session", ["vault-session"])).toEqual([
      { key: "vault-session", area: "session", change: "removed" },
    ]);
    expect(storageChangesOf({ "vault-session": { newValue: 1 } }, "sync", ["vault-session"])).toEqual([]);
  });
});
