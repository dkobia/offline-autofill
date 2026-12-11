import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "../fixtures.test-util";
import { collectFields } from "./collect";
import { HIGHLIGHT_ATTRIBUTE, clearHighlight, highlightTarget, showHighlight } from "./highlight";

const FORM = `<form>
  <label>First name <input id="first"></label>
  <fieldset id="auth"><legend>Authorized to work?</legend>
    <label><input type="radio" name="auth" id="yes" value="yes"> Yes</label>
    <label><input type="radio" name="auth" id="no" value="no"> No</label>
  </fieldset>
  <div id="drop"><button type="button">Upload resume</button><input type="file" id="resume" style="display:none"></div>
</form>`;

/** Gives elements a box, as a browser's layout would; linkedom has none. */
function withBoxes(document: Document, boxed: string[]): void {
  for (const element of document.querySelectorAll("*")) {
    const size = boxed.includes(element.id) ? 20 : 0;
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 100, left: 10, width: size * 10, height: size, right: 10 + size * 10, bottom: 100 + size }),
    });
  }
}

function overlays(document: Document): Element[] {
  return Array.from(document.querySelectorAll(`[${HIGHLIGHT_ATTRIBUTE}]`));
}

describe("highlighting a review row's control", () => {
  it("outlines the control, a radio's group, or the nearest ancestor with a box", () => {
    const document = parseDocument(FORM);
    withBoxes(document, ["first", "auth", "drop"]);
    expect(highlightTarget(document, "#first")?.id).toBe("first");
    expect(highlightTarget(document, "#yes")?.id).toBe("auth");
    expect(highlightTarget(document, "#resume")?.id).toBe("drop");
    expect(highlightTarget(document, "#missing")).toBeUndefined();
  });

  it("looks past a control hidden the screen-reader-only way to what shows", () => {
    const document = parseDocument(`<form>
      <div id="tiny-zone"><input type="file" id="tiny"></div>
      <div id="clipped-zone"><input type="file" id="clipped" style="position:absolute; clip: rect(0 0 0 0)"></div>
      <div id="inset-zone"><input type="file" id="inset" style="clip-path: inset(50%)"></div>
    </form>`);
    withBoxes(document, ["tiny-zone", "clipped", "clipped-zone", "inset", "inset-zone"]);
    // linkedom computes no style; the inline style is what a browser would compute here.
    Object.defineProperty(document.defaultView!, "getComputedStyle", { configurable: true, value: (element: HTMLElement) => element.style });
    // The 1px box the pattern leaves behind.
    Object.defineProperty(document.getElementById("tiny")!, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 100, left: 10, width: 1, height: 1, right: 11, bottom: 101 }),
    });
    expect(highlightTarget(document, "#tiny")?.id).toBe("tiny-zone");
    expect(highlightTarget(document, "#clipped")?.id).toBe("clipped-zone");
    expect(highlightTarget(document, "#inset")?.id).toBe("inset-zone");
  });

  it("outlines a radio group, not the section fieldset around it", () => {
    const document = parseDocument(`<form>
      <fieldset id="section"><legend>Personal details</legend>
        <label>Name <input id="name"></label>
        <div id="gender"><span>Gender</span>
          <label><input type="radio" name="gender" id="f" value="f"> F</label>
          <label><input type="radio" name="gender" id="m" value="m"> M</label>
        </div>
      </fieldset>
    </form>`);
    withBoxes(document, ["section", "gender", "name"]);
    expect(highlightTarget(document, "#f")?.id).toBe("gender");
  });

  it("outlines nothing when no box is found on the way up", () => {
    const document = parseDocument(FORM);
    withBoxes(document, []);
    expect(highlightTarget(document, "#first")).toBeUndefined();
    expect(showHighlight(document, "#first")).toBe(false);
    expect(overlays(document)).toHaveLength(0);
  });

  it("draws one outline over the control, out of the page's way, and replaces it on the next", () => {
    const document = parseDocument(FORM);
    withBoxes(document, ["first", "auth", "drop"]);
    expect(showHighlight(document, "#first")).toBe(true);
    const [overlay] = overlays(document) as HTMLElement[];
    expect(overlay!.getAttribute("aria-hidden")).toBe("true");
    expect(overlay!.getAttribute("style")).toMatch(/pointer-events:\s*none\s*!important/);
    expect(overlay!.style.getPropertyValue("top")).toBe("97px");
    expect(overlay!.style.getPropertyValue("width")).toBe("206px");
    expect(overlay!.closest("form")).toBeNull();

    expect(showHighlight(document, "#yes")).toBe(true);
    expect(overlays(document)).toHaveLength(1);
  });

  it("scrolls only when asked", () => {
    const document = parseDocument(FORM);
    withBoxes(document, ["first"]);
    const first = document.getElementById("first")!;
    const scroll = vi.fn();
    Object.defineProperty(first, "scrollIntoView", { configurable: true, value: scroll });
    showHighlight(document, "#first");
    expect(scroll).not.toHaveBeenCalled();
    showHighlight(document, "#first", { scroll: true });
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
  });

  it("clears the outline, and shows none for a ref that names nothing", () => {
    const document = parseDocument(FORM);
    withBoxes(document, ["first"]);
    showHighlight(document, "#first");
    clearHighlight(document);
    expect(overlays(document)).toHaveLength(0);
    expect(showHighlight(document, "#missing")).toBe(false);
    expect(overlays(document)).toHaveLength(0);
  });

  it("is never collected as a field and leaves the control untouched", () => {
    const document = parseDocument(FORM);
    withBoxes(document, ["first", "auth", "drop"]);
    const before = document.getElementById("first")!.outerHTML;
    showHighlight(document, "#first");
    expect(document.getElementById("first")!.outerHTML).toBe(before);
    expect(collectFields(document).map((field) => field.ref)).not.toContain(`[${HIGHLIGHT_ATTRIBUTE}]`);
    expect(collectFields(document)).toHaveLength(collectFields(parseDocument(FORM)).length);
  });
});
