/**
 * Unit tests for the pure Product Configuration rules (no database).
 * Test names carry the Jira test-case id (TC-xx) and the story they cover.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { availabilityOn, isInForceOn, parseDateOnly, parseProductForm, pickVersionAt } from "../src/lib/productCatalog";
import { d } from "./helpers";

const validBody = () => ({
  code: "term_life",
  name: "Term Life",
  lineOfBusinessCode: "life",
  effectiveFrom: "2027-01-01",
  coverages: [{ code: "death", name: "Death benefit", isRequired: "on", defaultLimit: "100000" }, { code: "", name: "" }],
  attributes: [{ entityType: "PARTY", key: "smoker_status", label: "Smoker?", dataType: "ENUM", options: "SMOKER, NON_SMOKER", isRequired: "on" }],
});

test("TC-01 [MFSD-2] a valid product form is accepted and normalised", () => {
  const { input, errors } = parseProductForm(validBody());
  assert.deepEqual(errors, []);
  assert.equal(input.code, "TERM_LIFE");
  assert.equal(input.lineOfBusinessCode, "LIFE");
  assert.equal(input.lineOfBusinessName, "LIFE", "falls back to the code when no name is given");
  assert.equal(input.effectiveFrom.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(input.coverages.length, 1, "blank coverage rows are ignored");
  assert.equal(input.coverages[0].code, "DEATH");
  assert.equal(input.coverages[0].isRequired, true);
  assert.equal(input.coverages[0].defaultLimit, 100000);
  assert.deepEqual(input.attributes[0].options, ["SMOKER", "NON_SMOKER"]);
});

test("TC-02 [MFSD-2] missing mandatory fields are reported", () => {
  const { errors } = parseProductForm({});
  const all = errors.join(" | ");
  assert.match(all, /Product code/);
  assert.match(all, /Product name is required/);
  assert.match(all, /line of business/);
  assert.match(all, /Effective from/);
  assert.match(all, /at least one coverage/);
});

test("TC-02 [MFSD-2] invalid values are reported", () => {
  const body = {
    ...validBody(),
    code: "1BAD CODE",
    effectiveFrom: "2027-02-30",
    coverages: [{ code: "A", name: "x", defaultLimit: "-5" }, { code: "A", name: "y" }],
    attributes: [
      { entityType: "PARTY", key: "Bad Key", label: "x", dataType: "ENUM", options: "only-one" },
      { entityType: "SOMETHING", key: "ok_key", label: "y", dataType: "NOPE" },
    ],
  };
  const all = parseProductForm(body).errors.join(" | ");
  assert.match(all, /Product code must start with a letter/);
  assert.match(all, /Effective from must be a valid date/);
  assert.match(all, /default limit must be a positive number/);
  assert.match(all, /Coverage codes must be unique/);
  assert.match(all, /key must be lower case/);
  assert.match(all, /at least 2 options/);
  assert.match(all, /policy or the applicant/);
  assert.match(all, /valid answer type/);
});

test("TC-02 [MFSD-2] more than 20 rows (parsed by express as an object) are still read", () => {
  const coverages: Record<string, unknown> = {};
  for (let i = 0; i < 25; i++) coverages[String(i)] = { code: "C" + i, name: "Cover " + i };
  const { input, errors } = parseProductForm({ ...validBody(), coverages });
  assert.deepEqual(errors, []);
  assert.equal(input.coverages.length, 25);
});

test("parseDateOnly accepts only real calendar dates", () => {
  assert.equal(parseDateOnly("2027-03-01")?.toISOString(), "2027-03-01T00:00:00.000Z");
  assert.equal(parseDateOnly("2027-02-29"), null);
  assert.equal(parseDateOnly("01/03/2027"), null);
  assert.equal(parseDateOnly(undefined), null);
});

const v = (version: number, status: "DRAFT" | "ACTIVE" | "RETIRED", from: string | null, to: string | null) => ({
  version,
  status,
  effectiveFrom: from ? d(from) : null,
  effectiveTo: to ? d(to) : null,
});

test("TC-09 [MFSD-3] the version in force is chosen by date (from inclusive, to exclusive)", () => {
  const versions = [v(1, "ACTIVE", "2027-01-01", "2027-06-01"), v(2, "ACTIVE", "2027-06-01", null), v(3, "DRAFT", "2027-09-01", null)];
  assert.equal(pickVersionAt(versions, d("2026-12-31")), null, "nothing before the first version");
  assert.equal(pickVersionAt(versions, d("2027-01-01"))?.version, 1);
  assert.equal(pickVersionAt(versions, d("2027-05-31"))?.version, 1);
  assert.equal(pickVersionAt(versions, d("2027-06-01"))?.version, 2);
  assert.equal(pickVersionAt(versions, d("2028-01-01"))?.version, 2, "drafts are never in force");
});

test("TC-13 [MFSD-4] a terminated (retired) version still answers for dates before its end", () => {
  const terminated = v(1, "RETIRED", "2027-01-01", "2027-03-01");
  assert.equal(isInForceOn(terminated, d("2027-02-01")), true);
  assert.equal(isInForceOn(terminated, d("2027-03-01")), false);
  assert.equal(isInForceOn(v(1, "RETIRED", null, null), d("2027-02-01")), false, "legacy retired products without dates are never in force");
});

test("TC-12 [MFSD-4] availability labels follow the dates", () => {
  assert.equal(availabilityOn(v(1, "DRAFT", "2027-01-01", null), d("2027-02-01"), false), "DRAFT");
  assert.equal(availabilityOn(v(1, "ACTIVE", "2027-03-01", null), d("2027-02-01"), false), "SCHEDULED");
  assert.equal(availabilityOn(v(1, "ACTIVE", "2027-01-01", "2027-03-01"), d("2027-02-01"), false), "IN_FORCE");
  assert.equal(availabilityOn(v(1, "ACTIVE", "2027-01-01", "2027-03-01"), d("2027-03-01"), false), "TERMINATED");
  assert.equal(availabilityOn(v(1, "ACTIVE", "2027-01-01", "2027-03-01"), d("2027-03-01"), true), "SUPERSEDED");
  assert.equal(availabilityOn(v(1, "ACTIVE", null, null), d("2027-03-01"), false), "IN_FORCE", "no dates = always in force");
});
