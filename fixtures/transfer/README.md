# Transfer fixtures

Authored files for the import and export tests in `packages/core/src/transfer/` and `packages/extension/background/service.test.ts`.
The person, employers, school, addresses, and links are invented; emails use `example.com`, links `.example`, and phone numbers the UK's range reserved for drama.

- `resume.json`: a JSON Resume with a three-part name, a location with two address lines and a country code, LinkedIn by URL and GitHub by username only, a job using the older `company` key, a job with year-only dates, highlights, a numeric score, and sections the profile has no place for (volunteer, skills, languages).
- `card-3.vcf`: a vCard 3.0 with CRLF line endings, a folded line, escaped commas and semicolons, a preferred email after a plain one, a structured name and address, a compact birthday (`19870214`), and an organization with a unit.
- `card-4.vcf`: a vCard 4.0 with `PREF=1`, `tel:` URIs, a quoted parameter holding a colon, a grouped `item1.URL`, a GitHub link as `X-SOCIALPROFILE`, a birthday without a year, and a second card that must be ignored.
- `backup.json`: a plain backup with a profile, two saved answers, and one small document.
- `backup-protected.json`: the same backup sealed under the passphrase `correct horse battery`, with 1,000 PBKDF2 iterations so the tests run fast.
  The extension writes 600,000 and opens only counts from 100,000 to 1,200,000, so the tests open this file with a wider range (`FIXTURE_ITERATIONS`), and the extension itself refuses it as damaged.
