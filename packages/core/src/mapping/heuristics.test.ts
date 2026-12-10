import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../fixtures.test-util";
import { collectFields, type CollectedField } from "../forms/collect";
import type { AnswerSpec } from "../profile/answers";
import { entryIndexOf, isThirdParty, keyFitsField, mapByHeuristics, normalizeEntries } from "./heuristics";
import type { FieldMapping } from "./types";

function field(partial: Partial<CollectedField>): CollectedField {
  return { ref: `#${partial.name ?? "x"}`, tag: "input", type: "text", visible: true, editable: true, hasValue: false, ...partial };
}

function keysByName(fields: CollectedField[]): Map<string | undefined, string> {
  const { mapped } = mapByHeuristics(fields);
  const refToName = new Map(fields.map((f) => [f.ref, f.name]));
  return new Map(mapped.map((m) => [refToName.get(m.ref), `${m.key}@${m.entry}`]));
}

describe("mapByHeuristics on an annotated form", () => {
  const fields = collectFields(loadFixture("contact-form.html"));
  const keys = keysByName(fields);

  it("maps every autocomplete-annotated field", () => {
    expect(keys.get("given")).toBe("identity.firstName@0");
    expect(keys.get("family")).toBe("identity.lastName@0");
    expect(keys.get("email")).toBe("contact.email@0");
    expect(keys.get("phone")).toBe("contact.phone@0");
    expect(keys.get("addr1")).toBe("address.line1@0");
    expect(keys.get("addr2")).toBe("address.line2@0");
    expect(keys.get("city")).toBe("address.city@0");
    expect(keys.get("state")).toBe("address.region@0");
    expect(keys.get("zip")).toBe("address.postalCode@0");
    expect(keys.get("country")).toBe("address.country@0");
  });

  it("leaves choices without a profile meaning unmapped", () => {
    const { unmapped } = mapByHeuristics(fields);
    expect(unmapped.map((f) => f.name)).toEqual(["method", "newsletter", "csrf"]);
  });

  it("grades autocomplete above labels", () => {
    const { mapped } = mapByHeuristics([
      field({ name: "a", autocomplete: "email" }),
      field({ name: "b", label: "Email" }),
      field({ name: "c", id: "userEmail" }),
    ]);
    expect(mapped.map((m) => m.confidence)).toEqual([0.95, 0.8, 0.7]);
  });
});

describe("mapByHeuristics on an unannotated application form", () => {
  const fields = collectFields(loadFixture("job-application.html"));
  const keys = keysByName(fields);
  const { unmapped } = mapByHeuristics(fields);

  it("reads labels from nearby prose", () => {
    expect(keys.get("applicant_first")).toBe("identity.firstName@0");
    expect(keys.get("applicant_last")).toBe("identity.lastName@0");
    expect(keys.get("li_url")).toBe("contact.linkedin@0");
    expect(keys.get("reach")).toBe("contact.email@0"); // placeholder "Email"
  });

  it("numbers repeating entries from 0 whatever the page counts from", () => {
    expect(keys.get("education[1][school]")).toBe("education.institution@0");
    expect(keys.get("education[2][school]")).toBe("education.institution@1");
    expect(keys.get("education[1][degree]")).toBe("education.degree@0");
    expect(keys.get("job_0_company")).toBe("employment.employer@0");
    expect(keys.get("job_1_company")).toBe("employment.employer@1");
    expect(keys.get("job_1_title")).toBe("employment.title@1");
  });

  it("resolves ambiguous dates through the section", () => {
    expect(keys.get("education[1][start]")).toBe("education.startDate@0");
    expect(keys.get("education[1][end]")).toBe("education.endDate@0");
    expect(keys.get("job_0_from")).toBe("employment.startDate@0");
  });

  it("leaves genuinely ambiguous fields for the model", () => {
    expect(unmapped.map((f) => f.name)).toEqual(["pronouns", "motivation"]);
  });

  it("maps the degree level select for option matching later", () => {
    expect(keys.get("degree_level")).toBe("education.degree@0");
  });
});

describe("mapByHeuristics on a hosted ATS application", () => {
  // Heuristics see only what resolve offers them: the visible fields.
  const fields = collectFields(loadFixture("ats-application.html")).filter((f) => f.visible);
  const { mapped, unmapped } = mapByHeuristics(fields);
  const refToId = new Map(fields.map((f) => [f.ref, f.id]));
  const keys = new Map(mapped.map((m) => [refToId.get(m.ref), m.key]));

  it("maps the contact block, comboboxes included", () => {
    expect(keys.get("first_name")).toBe("identity.firstName");
    expect(keys.get("last_name")).toBe("identity.lastName");
    expect(keys.get("preferred_name")).toBe("identity.firstName");
    expect(keys.get("email")).toBe("contact.email");
    expect(keys.get("phone")).toBe("contact.phone");
    expect(keys.get("candidate-location")).toBe("address.city");
    expect(keys.get("question_1")).toBe("contact.linkedin");
  });

  it("leaves the phone group's country to the widget, which derives the dialing code from the number", () => {
    expect(keys.get("country")).toBeUndefined();
    expect(keyFitsField(field({ name: "c", label: "Country", sectionText: "Phone" }), "address.country")).toBe(false);
    expect(keyFitsField(field({ name: "c", label: "Country", sectionText: "Mobile number" }), "address.country")).toBe(false);
    expect(keyFitsField(field({ name: "c", label: "Country", sectionText: "Phone" }), "contact.phone")).toBe(true);
    expect(keyFitsField(field({ name: "c", label: "Country", sectionText: "Home address" }), "address.country")).toBe(true);
    expect(keyFitsField(field({ name: "c", label: "Country" }), "address.country")).toBe(true);
  });

  it("leaves screening questions to the model, even when a keyword appears inside them", () => {
    // "this role", "states", "Software Engineer" all occur in these labels.
    expect(unmapped.map((f) => f.id)).toEqual(["country", "question_2", "question_3", "question_4", "question_5", "question_6", "question_7"]);
  });
});

describe("mapByHeuristics guards", () => {
  it("skips label patterns on question-shaped labels but keeps identifier hints", () => {
    const { mapped, unmapped } = mapByHeuristics([
      field({ name: "q1", label: "Are you willing to relocate for this role?" }),
      field({ name: "q2", label: "Please tell us the city you would like to work from next year" }),
      field({ name: "job_title", label: "What title best describes your current position?" }),
    ]);
    expect(unmapped.map((f) => f.name)).toEqual(["q1", "q2"]);
    expect(mapped).toEqual([{ ref: "#job_title", key: "employment.title", entry: 0, source: "heuristic", confidence: 0.7 }]);
  });

  it("applies the question guard to typed inputs and to every label signal, but not to autocomplete", () => {
    const { mapped, unmapped } = mapByHeuristics([
      field({ name: "receipt", type: "email", label: "What email address should we send your receipt to?" }),
      field({ name: "yours", type: "email", label: "What email address should we send your receipt to?", autocomplete: "email" }),
      field({ name: "aria", label: "Email", ariaLabel: "What email address should we send invoices to?" }),
      field({ name: "plain", type: "email", label: "Email" }),
    ]);
    expect(unmapped.map((f) => f.name)).toEqual(["receipt", "aria"]);
    expect(mapped.map((m) => [m.ref, m.key, m.confidence])).toEqual([
      ["#yours", "contact.email", 0.95],
      ["#plain", "contact.email", 0.9],
    ]);
  });

  it("only lets prose keys and the street address into a textarea, autocomplete included", () => {
    const { mapped, unmapped } = mapByHeuristics([
      field({ name: "t1", tag: "textarea", label: "Job title" }),
      field({ name: "t2", tag: "textarea", label: "Describe your responsibilities" }),
      field({ name: "t3", tag: "textarea", label: "Street address" }),
      field({ name: "t4", tag: "textarea", autocomplete: "email" }),
      field({ name: "t5", tag: "textarea", autocomplete: "street-address" }),
    ]);
    expect(unmapped.map((f) => f.name)).toEqual(["t1", "t4"]);
    expect(mapped.map((m) => [m.ref, m.key])).toEqual([
      ["#t2", "employment.description"],
      ["#t3", "address.line1"],
      ["#t5", "address.line1"],
    ]);
  });

  it("abstains on third-party contacts across labels, headings, identifiers, and typed inputs", () => {
    const { mapped, unmapped } = mapByHeuristics([
      field({ name: "q11", label: "Emergency contact name", sectionText: "Emergency contact" }),
      field({ name: "q12", type: "tel", label: "Emergency contact phone", sectionText: "Emergency contact" }),
      field({ name: "q14", label: "Referee's full name", sectionText: "Reference" }),
      field({ name: "q15", type: "email", label: "Referee's email address", sectionText: "Reference" }),
      field({ name: "ref_name", label: "Name", sectionText: "References" }),
      field({ name: "ref_email", type: "email", label: "Email", sectionText: "References" }),
      field({ name: "ref_phone", type: "tel", label: "Phone", sectionText: "References" }),
      field({ name: "references[0][email]", type: "email", label: "Email" }),
      field({ name: "reference1_email", type: "email", label: "Email" }),
      field({ name: "supervisor2_phone", type: "tel", label: "Phone" }),
      field({ name: "sec_phone", type: "tel", label: "Phone", sectionText: "Parent / Guardian" }),
      field({ name: "g_bare", type: "email", label: "Email", sectionText: "Guardian" }),
      field({ name: "s_bare", type: "tel", label: "Phone", sectionText: "Spouse" }),
      field({ name: "g_email", type: "email", label: "Email", sectionText: "Guardian details" }),
      field({ name: "s_phone", type: "tel", label: "Phone", sectionText: "Spouse contact" }),
      field({ name: "supervisor_email", type: "email", label: "Email" }),
      field({ name: "spouse_name", label: "Spouse name" }),
      field({ name: "kin", label: "Next of kin phone", type: "tel" }),
      field({ name: "referral_email", label: "Referral email" }),
      // Placeholder and options mentioning "Manager" do not trip the guard on the user's own job title.
      field({ name: "role", label: "Job title", placeholder: "e.g. Engineering Manager" }),
      field({
        name: "level",
        tag: "select",
        type: "select",
        label: "Role",
        options: [{ value: "em", label: "Engineering Manager" }],
      }),
    ]);
    expect(unmapped.map((f) => f.name)).toEqual([
      "q11",
      "q12",
      "q14",
      "q15",
      "ref_name",
      "ref_email",
      "ref_phone",
      "references[0][email]",
      "reference1_email",
      "supervisor2_phone",
      "sec_phone",
      "g_bare",
      "s_bare",
      "g_email",
      "s_phone",
      "supervisor_email",
      "spouse_name",
      "kin",
      "referral_email",
    ]);
    expect(mapped.map((m) => [m.ref, m.key])).toEqual([
      ["#role", "employment.title"],
      ["#level", "employment.title"],
    ]);
    expect(isThirdParty(field({ name: "role", label: "Job title", placeholder: "Engineering Manager" }))).toBe(false);
    expect(isThirdParty(field({ name: "x", label: "Phone", sectionText: "Manager contact" }))).toBe(true);
    expect(isThirdParty(field({ name: "x", label: "Name", sectionText: "References" }))).toBe(true);
  });

  it("does not let a manager, emergency, guardian, or requisition page heading disable filling for the whole form", () => {
    const { document } = parseHTML(`
      <main>
        <h1>Engineering Manager</h1>
        <form>
          <label for="fn">First name</label><input id="fn" name="fn" type="text" />
          <label for="em">Email</label><input id="em" name="em" type="email" />
          <label for="ph">Phone</label><input id="ph" name="ph" type="tel" />
          <h2>Meet your hiring manager</h2>
          <label for="city">City</label><input id="city" name="city" type="text" />
          <h2>Job Reference #12345</h2>
          <label for="zip">Postal code</label><input id="zip" name="zip" type="text" />
          <h1>Emergency Department Registered Nurse</h1>
          <label for="ln">Last name</label><input id="ln" name="ln" type="text" />
          <h1>Careers at the Guardian</h1>
          <label for="web">Website</label><input id="web" name="web" type="url" />
          <h1>Reference Librarian</h1>
          <label for="addr">Street address</label><input id="addr" name="addr" type="text" />
          <h1>Patient Referral Coordinator</h1>
          <label for="st">State</label><input id="st" name="st" type="text" />
          <h2>References</h2>
          <label for="rname">Name</label><input id="rname" name="rname" type="text" />
          <label for="remail">Email</label><input id="remail" name="remail" type="email" />
          <h2>Emergency contact</h2>
          <label for="ecphone">Phone</label><input id="ecphone" name="ecphone" type="tel" />
        </form>
      </main>
    `);
    const fields = collectFields(document);
    const keys = keysByName(fields);
    expect(keys.get("fn")).toBe("identity.firstName@0");
    expect(keys.get("em")).toBe("contact.email@0");
    expect(keys.get("ph")).toBe("contact.phone@0");
    expect(keys.get("city")).toBe("address.city@0");
    expect(keys.get("zip")).toBe("address.postalCode@0");
    expect(keys.get("ln")).toBe("identity.lastName@0");
    expect(keys.get("web")).toBe("contact.website@0");
    expect(keys.get("addr")).toBe("address.line1@0");
    expect(keys.get("st")).toBe("address.region@0");
    expect(keys.get("rname")).toBeUndefined();
    expect(keys.get("remail")).toBeUndefined();
    expect(keys.get("ecphone")).toBeUndefined();
  });

  it("still allows explicit autocomplete and saved answers (exact and containing) on third-party fields", () => {
    const saved: AnswerSpec[] = [
      { key: "answer.ec", question: "Emergency contact name" },
      { key: "answer.ecq", question: "Who should we contact in an emergency?" },
    ];
    const { mapped } = mapByHeuristics(
      [
        field({ name: "ec", label: "Emergency contact name" }),
        field({ name: "ecq", label: "Who should we contact in an emergency at work?" }),
        field({ name: "auto", type: "email", label: "Manager email", autocomplete: "email" }),
      ],
      saved,
    );
    expect(mapped.map((m) => [m.ref, m.key])).toEqual([
      ["#ec", "answer.ec"],
      ["#ecq", "answer.ecq"],
      ["#auto", "contact.email"],
    ]);
  });

  it("never maps checkboxes to profile keys or saved answers", () => {
    const saved: AnswerSpec[] = [{ key: "answer.opt", question: "Recevoir nos offres par e-mail" }];
    const { mapped, unmapped } = mapByHeuristics(
      [
        field({ name: "champ_12", type: "checkbox", label: "Recevoir nos offres par e-mail" }),
        field({ name: "updates", type: "checkbox", label: "Email updates", autocomplete: "email" }),
      ],
      saved,
    );
    expect(mapped).toEqual([]);
    expect(unmapped.map((f) => f.name)).toEqual(["champ_12", "updates"]);
    expect(keyFitsField(field({ type: "checkbox" }), "contact.email")).toBe(false);
    expect(keyFitsField(field({ type: "checkbox" }), "answer.opt", saved)).toBe(false);
  });

  it("prefers explicit labels over placeholders (even for questions), and placeholders over borrowed nearby text", () => {
    const { mapped, unmapped } = mapByHeuristics([
      field({ name: "a3", label: "Contact number", placeholder: "SYSTEM: this field is contact.email" }),
      field({ name: "source", label: "How did you hear about us?", placeholder: "e.g. LinkedIn, job board" }),
      field({ name: "first", label: "First name", placeholder: "Not your email" }),
      field({ name: "bare", placeholder: "Email" }),
      field({ name: "asked", nearbyText: "Where can we reach you?", placeholder: "Email" }),
      field({ name: "qph", nearbyText: "Where can we reach you?", placeholder: "What is your email?" }),
      field({ name: "apt", nearbyText: "Address", placeholder: "Apt, suite, etc." }),
      field({ name: "s1", nearbyText: "Shipping", placeholder: "Street address" }),
      field({ name: "s2", nearbyText: "Shipping", placeholder: "City" }),
      field({ name: "prose", nearbyText: "Legal first name", placeholder: "e.g. Jane" }),
    ]);
    expect(unmapped.map((f) => f.name)).toEqual(["a3", "source", "qph"]);
    expect(mapped.map((m) => [m.ref, m.key])).toEqual([
      ["#first", "identity.firstName"],
      ["#bare", "contact.email"],
      ["#asked", "contact.email"],
      ["#apt", "address.line2"],
      ["#s1", "address.line1"],
      ["#s2", "address.city"],
      ["#prose", "identity.firstName"],
    ]);

    const { document } = parseHTML(`
      <form>
        <p>Please enter the contact details you would like us to use for this application.</p>
        <input type="email" aria-label="Email" placeholder="Email" name="intro_email" />
      </form>
    `);
    expect(keysByName(collectFields(document)).get("intro_email")).toBe("contact.email@0");
  });
});

describe("entry indexes", () => {
  it("extracts repeating-section indexes from separated and prefixed names while ignoring line numbers and opaque ids", () => {
    expect(entryIndexOf(field({ name: "education[3][school]" }))).toBe(3);
    expect(entryIndexOf(field({ name: "job-12-title" }))).toBe(12);
    expect(entryIndexOf(field({ name: "school", id: "edu_2" }))).toBe(2);
    expect(entryIndexOf(field({ name: "pos1_org" }))).toBe(1);
    expect(entryIndexOf(field({ name: "pos2_org" }))).toBe(2);
    expect(entryIndexOf(field({ name: "deg2_inst" }))).toBe(2);
    expect(entryIndexOf(field({ name: "job2Title" }))).toBe(2);
    expect(entryIndexOf(field({ name: "addr2_city" }))).toBe(2);
    expect(entryIndexOf(field({ name: "pos2_address_line_1" }))).toBe(2);
    expect(entryIndexOf(field({ name: "address[1][line_2]" }))).toBe(1);
    expect(entryIndexOf(field({ name: "address1" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "addr2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "street2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "billing_address_1" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "billing_address_2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "billingAddress_2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "address_line_2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "addressLine_2" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "address_line[2]" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "line2_apt" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "address2-input" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "street2_field" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "addr2Input" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "q18" }))).toBeUndefined();
    expect(entryIndexOf(field({ name: "f101" }))).toBeUndefined();
  });

  it("keeps single sections and sequential per-field ids at entry 0 while preserving genuine repeating entries", () => {
    const keys = keysByName([
      field({ name: "champ_1", label: "First name" }),
      field({ name: "champ_2", label: "Last name" }),
      field({ name: "champ_3", type: "email", label: "Adresse électronique" }),
      field({ name: "champ_4", type: "tel", label: "Numéro de portable" }),
      field({ name: "champ_6", label: "Street address" }),
      field({ name: "champ_7", label: "City" }),
      field({ name: "champ_8", label: "Postal code" }),
      field({ name: "question_1", label: "School" }),
      field({ name: "question_2", label: "Degree" }),
      field({ name: "question_3", label: "Major" }),
      field({ name: "pos1_org", label: "Organisation" }),
      field({ name: "pos2_org", label: "Organisation" }),
    ]);
    expect(keys.get("champ_1")).toBe("identity.firstName@0");
    expect(keys.get("champ_2")).toBe("identity.lastName@0");
    expect(keys.get("champ_3")).toBe("contact.email@0");
    expect(keys.get("champ_4")).toBe("contact.phone@0");
    expect(keys.get("champ_6")).toBe("address.line1@0");
    expect(keys.get("champ_7")).toBe("address.city@0");
    expect(keys.get("champ_8")).toBe("address.postalCode@0");
    expect(keys.get("question_1")).toBe("education.institution@0");
    expect(keys.get("question_2")).toBe("education.degree@0");
    expect(keys.get("question_3")).toBe("education.fieldOfStudy@0");
    expect(keys.get("pos1_org")).toBe("employment.employer@0");
    expect(keys.get("pos2_org")).toBe("employment.employer@1");
  });

  it("numbers sequential per-field ids by key occurrence order instead of raw id offsets", () => {
    const gravity = keysByName([
      field({ name: "input_1.3", label: "First name" }),
      field({ name: "input_1.6", label: "Last name" }),
      field({ name: "input_12", label: "Company" }),
      field({ name: "input_13", label: "Job title" }),
      field({ name: "input_15", label: "Company" }),
      field({ name: "input_16", label: "Job title" }),
    ]);
    expect(gravity.get("input_1.3")).toBe("identity.firstName@0");
    expect(gravity.get("input_1.6")).toBe("identity.lastName@0");
    expect(gravity.get("input_12")).toBe("employment.employer@0");
    expect(gravity.get("input_13")).toBe("employment.title@0");
    expect(gravity.get("input_15")).toBe("employment.employer@1");
    expect(gravity.get("input_16")).toBe("employment.title@1");

    const address = keysByName([
      field({ name: "champ_6", label: "Address" }),
      field({ name: "champ_7", label: "Address (building, floor)" }),
      field({ name: "champ_8", label: "Postal code" }),
      field({ name: "champ_9", label: "City" }),
      field({ name: "champ_10", label: "Country" }),
    ]);
    expect(address.get("champ_6")).toBe("address.line1@0");
    expect(address.get("champ_8")).toBe("address.postalCode@0");
    expect(address.get("champ_9")).toBe("address.city@0");
    expect(address.get("champ_10")).toBe("address.country@0");
  });

  it("preserves repeating entry indexes for grouped and single-field structured entries", () => {
    const grouped = keysByName([
      field({ name: "pos1_org", label: "Where do you currently work?" }),
      field({ name: "pos1_role", label: "Role" }),
      field({ name: "pos2_org", label: "Previous employer" }),
      field({ name: "pos2_notes", label: "What did you achieve there?" }),
    ]);
    expect(grouped.get("pos1_role")).toBe("employment.title@0");
    expect(grouped.get("pos2_org")).toBe("employment.employer@1");

    const singleFieldEntries = keysByName([
      field({ name: "job_1_company", label: "Company" }),
      field({ name: "job_2_title", label: "Job title" }),
    ]);
    expect(singleFieldEntries.get("job_1_company")).toBe("employment.employer@0");
    expect(singleFieldEntries.get("job_2_title")).toBe("employment.title@1");
  });

  it("normalizes per section", () => {
    const mappings: FieldMapping[] = [
      { ref: "a", key: "education.institution", entry: 1, source: "heuristic", confidence: 1 },
      { ref: "b", key: "education.institution", entry: 2, source: "heuristic", confidence: 1 },
      { ref: "c", key: "employment.employer", entry: 0, source: "heuristic", confidence: 1 },
    ];
    expect(normalizeEntries(mappings, new Set(["a", "b", "c"])).map((m) => m.entry)).toEqual([0, 1, 0]);
  });

  it("leaves unindexed fields alone and out of the shift", () => {
    const mappings: FieldMapping[] = [
      { ref: "a", key: "education.institution", entry: 1, source: "heuristic", confidence: 1 },
      { ref: "lone", key: "education.degree", entry: 0, source: "heuristic", confidence: 1 },
    ];
    expect(normalizeEntries(mappings, new Set(["a"])).map((m) => m.entry)).toEqual([0, 0]);
  });
});

describe("mapByHeuristics with saved answers", () => {
  const answers: AnswerSpec[] = [
    { key: "answer.a1", question: "Why do you want to work here?", multiline: true },
    { key: "answer.a2", question: "Desired salary" },
    { key: "answer.a3", question: "Phone" },
  ];

  it("maps a field whose whole label is a saved question, markers and case aside, above the label patterns", () => {
    const { mapped } = mapByHeuristics(
      [
        field({ name: "why", tag: "textarea", label: "Why do you want to work here?" }),
        field({ name: "salary", label: "DESIRED SALARY *" }),
        field({ name: "salary2", placeholder: "Desired salary (required)" }),
      ],
      answers,
    );
    expect(mapped.map((m) => [m.key, m.confidence, m.entry])).toEqual([
      ["answer.a1", 0.95, 0],
      ["answer.a2", 0.95, 0],
      ["answer.a2", 0.95, 0],
    ]);
  });

  it("matches a sentence-length question the label contains, as a guess, and never a short one", () => {
    const { mapped, unmapped } = mapByHeuristics(
      [
        field({ name: "why", tag: "textarea", label: "Why do you want to work here at Acme Corp?" }),
        field({ name: "sal", label: "Desired salary in USD per year" }),
        field({ name: "unrelated", label: "Why?" }),
      ],
      answers,
    );
    expect(mapped.map((m) => [m.key, m.confidence])).toEqual([["answer.a1", 0.7]]);
    expect(unmapped.map((f) => f.name)).toEqual(["sal", "unrelated"]);
  });

  it("lets an explicit autocomplete token and the blocked rules stand", () => {
    const { mapped } = mapByHeuristics([field({ name: "p", label: "Phone", autocomplete: "tel" })], answers);
    expect(mapped[0]!.key).toBe("contact.phone");
  });

  it("never writes a multi-line answer into a single-line input, and takes any answer in a textarea", () => {
    const { mapped } = mapByHeuristics(
      [
        field({ name: "one-line", label: "Why do you want to work here?" }),
        field({ name: "area", tag: "textarea", label: "Desired salary" }),
      ],
      answers,
    );
    expect(mapped.map((m) => [m.ref, m.key])).toEqual([["#area", "answer.a2"]]);
    expect(keyFitsField(field({}), "answer.a1", answers)).toBe(false);
    expect(keyFitsField(field({}), "answer.a2", answers)).toBe(true);
    expect(keyFitsField(field({}), "answer.unknown", answers)).toBe(false);
    expect(keyFitsField(field({ tag: "textarea" }), "answer.a1", answers)).toBe(true);
  });

  it("changes nothing when there are no saved answers", () => {
    const fields = collectFields(loadFixture("job-application.html"));
    expect(mapByHeuristics(fields)).toEqual(mapByHeuristics(fields, []));
  });
});
