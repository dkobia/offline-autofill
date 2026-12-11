import { normalizeProfile } from "@offline-autofill/core";
import { describe, expect, it } from "vitest";
import { CHANGED_ELSEWHERE, conflictText, followStoredProfile } from "./profile-sync";

const base = normalizeProfile({ identity: { firstName: "Rowan" }, contact: { phone: "1" } });

describe("followStoredProfile", () => {
  it("does nothing when the stored profile is what the editor started from, whatever its key order", () => {
    expect(followStoredProfile(base, normalizeProfile({ contact: { phone: "1" }, identity: { firstName: "Rowan" } }), true)).toBe("none");
  });

  it("reloads a clean editor, and keeps a dirty one's edits with a note", () => {
    const stored = normalizeProfile({ ...base, contact: { phone: "2" } });
    expect(followStoredProfile(base, stored, false)).toBe("reload");
    expect(followStoredProfile(base, stored, true)).toBe("note");
    expect(CHANGED_ELSEWHERE).toMatch(/another window.*Saving keeps those changes and adds yours\./);
  });
});

describe("conflictText", () => {
  it("names the parts both sides changed and says what each way out does", () => {
    expect(conflictText(["employment"])).toBe(
      "Employment was also changed in another window, so nothing was saved. Save again to keep your version, or load the saved profile to drop your changes.",
    );
    expect(conflictText(["contact", "address", "answers"])).toMatch(/^Contact, Address and Saved answers were also changed/);
  });
});
