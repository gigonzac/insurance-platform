/**
 * Integration tests for Product Configuration against a real PostgreSQL
 * database (see helpers.ts). Test names carry the Jira test-case id (TC-xx).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Tenant } from "@prisma/client";
import {
  ProductRuleError,
  activateProduct,
  createProduct,
  discardDraft,
  getProduct,
  productToFormInput,
  productVersionAt,
  productsOnSale,
  terminateProduct,
  updateProduct,
} from "../src/lib/productCatalog";
import { d, prisma, resetDatabase, sampleInput } from "./helpers";

let tenant: Tenant;
beforeEach(async () => {
  tenant = await resetDatabase();
});
after(async () => {
  await prisma.$disconnect();
});

const TODAY = d("2027-01-10");

/** Creates and activates a product, as if it had been live since `from`. */
async function liveProduct(from = "2027-01-01", overrides = {}) {
  const p = await createProduct(tenant.id, sampleInput({ effectiveFrom: d(from), ...overrides }));
  return activateProduct(p.id, TODAY);
}

async function sellPolicyOn(productId: string) {
  return prisma.policy.create({
    data: { tenantId: tenant.id, productId, policyNumber: "POL-" + Math.floor(Math.random() * 1e6), status: "QUOTED", effectiveDate: TODAY, expirationDate: d("2028-01-10") },
  });
}

const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof ProductRuleError && re.test(e.message));

// ---------------------------------------------------------------- MFSD-2 Create
test("TC-01 [MFSD-2] creating a product saves a DRAFT version 1 with its coverages and questions", async () => {
  const created = await createProduct(tenant.id, sampleInput());
  const p = await getProduct(created.id);
  assert.ok(p);
  assert.equal(p.status, "DRAFT");
  assert.equal(p.version, 1);
  assert.equal(p.effectiveFrom?.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(p.lineOfBusiness.code, "LIFE");
  assert.deepEqual(p.coverageDefinitions.map((c) => c.code), ["DEATH"]);
  assert.equal(Number(p.coverageDefinitions[0].defaultLimit), 100000);
  assert.deepEqual(p.attributeDefinitions.map((a) => `${a.entityType}:${a.key}`).sort(), ["PARTY:smoker_status", "POLICY:sum_assured"]);
  const smoker = p.attributeDefinitions.find((a) => a.key === "smoker_status");
  assert.deepEqual(smoker?.options, [{ value: "SMOKER", label: "SMOKER" }, { value: "NON_SMOKER", label: "NON_SMOKER" }]);
  assert.equal((await productsOnSale(TODAY)).length, 0, "a draft is not on the member portal");
});

test("TC-03 [MFSD-2] a product code that already exists is refused", async () => {
  await createProduct(tenant.id, sampleInput());
  await rejects(createProduct(tenant.id, sampleInput({ name: "Other" })), /already exists/);
});

test("TC-04 [MFSD-2] activating a draft puts it on sale from its effective date", async () => {
  const future = await createProduct(tenant.id, sampleInput({ effectiveFrom: d("2027-02-01") }));
  await activateProduct(future.id, TODAY);
  assert.equal((await productsOnSale(TODAY)).length, 0, "not yet on sale before its start date");
  const onSale = await productsOnSale(d("2027-02-01"));
  assert.deepEqual(onSale.map((p) => p.code), ["TERM_LIFE"]);
});

test("TC-05 [MFSD-2] copying a product starts a new product with the same set-up, leaving the source unchanged", async () => {
  const source = await liveProduct();
  await prisma.calculationRule.create({
    data: { productId: source.id, kind: "PREMIUM", key: "annual_premium", label: "Annual premium", formula: "sum_assured * 0.002" },
  });
  const form = productToFormInput((await getProduct(source.id))!);
  const copy = await createProduct(tenant.id, { ...form, code: "TERM_LIFE_PLUS", name: "Term Life Plus", copiedFromId: source.id });
  const c = (await getProduct(copy.id))!;
  assert.equal(c.status, "DRAFT");
  assert.equal(c.version, 1);
  assert.deepEqual(c.coverageDefinitions.map((x) => x.code), ["DEATH"]);
  assert.equal(c.attributeDefinitions.length, 2);
  assert.deepEqual(c.calculationRules.map((r) => r.key), ["annual_premium"], "pricing rules are copied");
  assert.equal((c.config as { copiedFromId?: string }).copiedFromId, source.id);
  const s = (await getProduct(source.id))!;
  assert.equal(s.status, "ACTIVE");
  assert.equal(s.calculationRules.length, 1);
});

test("TC-06 [MFSD-2] a new line of business is created when it doesn't exist yet", async () => {
  await createProduct(tenant.id, sampleInput({ code: "PET_BASIC", lineOfBusinessCode: "PET", lineOfBusinessName: "Pet" }));
  const lob = await prisma.lineOfBusiness.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: "PET" } } });
  assert.equal(lob?.name, "Pet");
});

// ---------------------------------------------------------------- MFSD-3 Modify
test("TC-07 [MFSD-3] modifying a draft updates it in place without a new version", async () => {
  const p = await createProduct(tenant.id, sampleInput());
  const input = sampleInput({
    name: "Term Life Renamed",
    coverages: [
      { code: "DEATH", name: "Death benefit", description: null, category: null, isRequired: true, sumInsuredApplies: true, defaultLimit: 200000, defaultDeductible: null },
      { code: "CRITICAL", name: "Critical illness", description: null, category: null, isRequired: false, sumInsuredApplies: false, defaultLimit: null, defaultDeductible: null },
    ],
  });
  const res = await updateProduct(p.id, input, TODAY);
  assert.equal(res.newVersion, false);
  assert.equal(res.product.id, p.id);
  const after = (await getProduct(p.id))!;
  assert.equal(after.name, "Term Life Renamed");
  assert.deepEqual(after.coverageDefinitions.map((c) => c.code), ["CRITICAL", "DEATH"]);
  assert.equal(await prisma.product.count(), 1);
});

test("TC-08 [MFSD-3] modifying a live product creates a new draft version and leaves the live one and its policies untouched", async () => {
  const v1 = await liveProduct();
  const policy = await sellPolicyOn(v1.id);
  const res = await updateProduct(v1.id, sampleInput({ name: "Term Life 2027", effectiveFrom: d("2027-03-01") }), TODAY);
  assert.equal(res.newVersion, true);
  assert.equal(res.product.version, 2);
  assert.equal(res.product.status, "DRAFT");
  assert.equal(res.product.effectiveFrom?.toISOString(), "2027-03-01T00:00:00.000Z");
  const old = (await getProduct(v1.id))!;
  assert.equal(old.name, "Term Life");
  assert.equal(old.status, "ACTIVE");
  assert.equal(old.effectiveTo, null, "v1 keeps selling until v2 is activated");
  assert.equal((await prisma.policy.findUnique({ where: { id: policy.id } }))?.productId, v1.id);
  assert.deepEqual((await productsOnSale(d("2027-04-01"))).map((p) => p.version), [1], "the draft is not on sale yet");
});

test("TC-09 [MFSD-3] activating the new version closes the previous one, and each date shows the right version", async () => {
  const v1 = await liveProduct();
  const { product: v2 } = await updateProduct(v1.id, sampleInput({ name: "Term Life 2027", effectiveFrom: d("2027-03-01") }), TODAY);
  await activateProduct(v2.id, TODAY);
  assert.equal((await prisma.product.findUnique({ where: { id: v1.id } }))?.effectiveTo?.toISOString(), "2027-03-01T00:00:00.000Z");
  assert.equal((await productVersionAt(tenant.id, "TERM_LIFE", d("2027-02-28")))?.name, "Term Life");
  assert.equal((await productVersionAt(tenant.id, "TERM_LIFE", d("2027-03-01")))?.name, "Term Life 2027");
  assert.equal(await productVersionAt(tenant.id, "TERM_LIFE", d("2026-12-31")), null);
  const onSale = await productsOnSale(d("2027-03-15"));
  assert.deepEqual(onSale.map((p) => p.version), [2], "only one version per product is offered on the portal");
});

test("TC-10 [MFSD-3] modification rules are enforced", async () => {
  const v1 = await liveProduct();
  await rejects(updateProduct(v1.id, sampleInput({ code: "OTHER", effectiveFrom: d("2027-03-01") }), TODAY), /code cannot be changed/);
  await rejects(updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-01-05") }), TODAY), /cannot be back-dated/);
  await rejects(updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-01-01") }), d("2026-12-01")), /must start after/);
  await updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-03-01") }), TODAY);
  await rejects(updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-04-01") }), TODAY), /Only the latest version/);

  const other = await liveProduct("2027-01-01", { code: "OTHER_LIFE" });
  await terminateProduct(other.id, TODAY, TODAY);
  await rejects(updateProduct(other.id, sampleInput({ code: "OTHER_LIFE", effectiveFrom: d("2027-03-01") }), TODAY), /retired product cannot be modified/);
});

test("TC-11 [MFSD-3] a pending draft version can be discarded, a live one cannot", async () => {
  const v1 = await liveProduct();
  const { product: v2 } = await updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-03-01") }), TODAY);
  await discardDraft(v2.id);
  assert.equal(await prisma.product.count(), 1);
  await rejects(discardDraft(v1.id), /Only a draft/);
});

// ---------------------------------------------------------------- MFSD-4 Terminate
test("TC-12 [MFSD-4] terminating from a future date keeps the product on sale until that date", async () => {
  const v1 = await liveProduct();
  const t = await terminateProduct(v1.id, d("2027-02-01"), TODAY);
  assert.equal(t.status, "ACTIVE");
  assert.equal(t.effectiveTo?.toISOString(), "2027-02-01T00:00:00.000Z");
  assert.equal((await productsOnSale(d("2027-01-31"))).length, 1);
  assert.equal((await productsOnSale(d("2027-02-01"))).length, 0);
});

test("TC-13 [MFSD-4] terminating today retires the product immediately and keeps existing policies", async () => {
  const v1 = await liveProduct();
  const policy = await sellPolicyOn(v1.id);
  const t = await terminateProduct(v1.id, TODAY, TODAY);
  assert.equal(t.status, "RETIRED");
  assert.equal((await productsOnSale(TODAY)).length, 0);
  const pol = await prisma.policy.findUnique({ where: { id: policy.id } });
  assert.equal(pol?.status, "QUOTED");
  assert.equal(pol?.productId, v1.id);
  assert.equal((await productVersionAt(tenant.id, "TERM_LIFE", d("2027-01-05")))?.id, v1.id, "history before the end date is kept");
});

test("TC-14 [MFSD-4] termination rules are enforced", async () => {
  const draft = await createProduct(tenant.id, sampleInput({ code: "DRAFT_ONLY" }));
  await rejects(terminateProduct(draft.id, d("2027-02-01"), TODAY), /Only an active product/);

  const v1 = await liveProduct();
  await rejects(terminateProduct(v1.id, d("2027-01-09"), TODAY), /cannot be in the past/);
  await rejects(terminateProduct(v1.id, d("2027-01-01"), d("2026-12-01")), /after the product's start date/);

  await updateProduct(v1.id, sampleInput({ effectiveFrom: d("2027-03-01") }), TODAY);
  await rejects(terminateProduct(v1.id, d("2027-02-01"), TODAY), /discard the pending draft/);
});
