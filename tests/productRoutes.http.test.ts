/**
 * HTTP tests for the back-office Product Configuration screens: the router is
 * mounted on a throw-away Express app with a fixed "today", and driven with
 * real form posts. Needs the test database (see helpers.ts).
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { AddressInfo } from "net";
import { Server } from "http";
import express from "express";
import { Tenant } from "@prisma/client";
import { createProductRouter } from "../src/productRoutes";
import { d, prisma, resetDatabase } from "./helpers";

let tenant: Tenant;
let server: Server;
let base = "";
const TODAY = d("2027-01-10");

before(async () => {
  const app = express();
  app.set("view engine", "ejs");
  app.set("views", path.join(__dirname, "..", "views"));
  app.use(express.urlencoded({ extended: true }));
  app.use("/admin/products", createProductRouter({ getTenant: async () => tenant, now: () => new Date(TODAY) }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  tenant = await resetDatabase();
});
after(async () => {
  server.close();
  await prisma.$disconnect();
});

function form(fields: Record<string, string>) {
  return { method: "POST", redirect: "manual" as const, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() };
}
const productFields = (extra: Record<string, string> = {}) => ({
  code: "TERM_LIFE",
  name: "Term Life",
  lineOfBusinessCode: "LIFE",
  lineOfBusinessName: "Life",
  effectiveFrom: "2027-01-01",
  "coverages[0][code]": "DEATH",
  "coverages[0][name]": "Death benefit",
  "coverages[0][isRequired]": "on",
  "attributes[0][entityType]": "POLICY",
  "attributes[0][key]": "sum_assured",
  "attributes[0][label]": "Sum assured",
  "attributes[0][dataType]": "MONEY",
  ...extra,
});
async function createViaForm(extra: Record<string, string> = {}) {
  const res = await fetch(base + "/admin/products/create", form(productFields(extra)));
  assert.equal(res.status, 303);
  const location = res.headers.get("location")!;
  return location.split("/").pop()!.split("?")[0];
}

test("TC-01 [MFSD-2] the back office can create a product through the form", async () => {
  const page = await fetch(base + "/admin/products/create");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Create product \(draft\)/);

  const id = await createViaForm();
  const detail = await (await fetch(base + "/admin/products/" + id + "?flash=created")).text();
  assert.match(detail, /Product created as a draft/);
  assert.match(detail, /Death benefit/);
  assert.match(detail, /data-testid="availability">DRAFT/);
});

test("TC-02 [MFSD-2] invalid input is shown back on the form without creating anything", async () => {
  const res = await fetch(base + "/admin/products/create", form({ code: "", name: "", effectiveFrom: "" }));
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Please fix the following/);
  assert.match(html, /Product name is required/);
  assert.equal(await prisma.product.count(), 0);
});

test("TC-05 [MFSD-2] Copy opens a pre-filled form for a new product", async () => {
  const id = await createViaForm();
  const html = await (await fetch(base + "/admin/products/" + id + "/copy")).text();
  assert.match(html, /value="TERM_LIFE_COPY"/);
  assert.match(html, /value="Term Life \(copy\)"/);
  assert.match(html, /value="DEATH"/);
  assert.match(html, new RegExp(`name="copiedFromId" value="${id}"`));
});

test("TC-08 [MFSD-3] modifying a live product through the form creates the next version", async () => {
  const id = await createViaForm();
  assert.equal((await fetch(base + `/admin/products/${id}/activate`, form({}))).status, 303);

  const editPage = await (await fetch(base + `/admin/products/${id}/edit`)).text();
  assert.match(editPage, /creates version 2/);
  assert.match(editPage, /value="2027-01-11"/, "a change to a live product defaults to tomorrow");

  const res = await fetch(base + `/admin/products/${id}/edit`, form(productFields({ code: "HACKED", name: "Term Life 2027", effectiveFrom: "2027-03-01" })));
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location")!, /flash=new-version/);
  const versions = await prisma.product.findMany({ orderBy: { version: "asc" } });
  assert.deepEqual(versions.map((v) => [v.code, v.version, v.status, v.name]), [
    ["TERM_LIFE", 1, "ACTIVE", "Term Life"],
    ["TERM_LIFE", 2, "DRAFT", "Term Life 2027"],
  ], "the code in the form is ignored: it cannot change");

  const history = await (await fetch(base + "/admin/products/" + versions[1].id)).text();
  assert.match(history, /data-testid="version-history"/);
  assert.match(history, />v1</);
  assert.match(history, />v2</);
});

test("TC-10 [MFSD-3] a back-dated change to a live product is refused on the form", async () => {
  const id = await createViaForm();
  await fetch(base + `/admin/products/${id}/activate`, form({}));
  const res = await fetch(base + `/admin/products/${id}/edit`, form(productFields({ effectiveFrom: "2027-01-05" })));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /cannot be back-dated/);
});

test("TC-13 [MFSD-4] terminating through the form stops the product and shows why", async () => {
  const id = await createViaForm();
  await fetch(base + `/admin/products/${id}/activate`, form({}));
  const res = await fetch(base + `/admin/products/${id}/terminate`, form({ terminationDate: "2027-01-10" }));
  assert.equal(res.status, 303);
  const html = await (await fetch(base + res.headers.get("location")!)).text();
  assert.match(html, /Termination saved/);
  assert.match(html, /data-testid="availability">TERMINATED/);
  assert.doesNotMatch(html, /data-testid="terminate-form"/, "no second termination offered");
});

test("TC-14 [MFSD-4] an invalid termination date is explained on the product page", async () => {
  const id = await createViaForm();
  await fetch(base + `/admin/products/${id}/activate`, form({}));
  const res = await fetch(base + `/admin/products/${id}/terminate`, form({ terminationDate: "2026-12-01" }));
  const html = await (await fetch(base + res.headers.get("location")!)).text();
  assert.match(html, /data-testid="error">The termination date cannot be in the past/);
});

test("TC-15 [MFSD-1] the product list shows every product as of a chosen date, with a Copy link", async () => {
  const id = await createViaForm();
  await fetch(base + `/admin/products/${id}/activate`, form({}));
  await fetch(base + `/admin/products/${id}/edit`, form(productFields({ name: "Term Life 2027", effectiveFrom: "2027-03-01" })));
  const v2 = await prisma.product.findFirstOrThrow({ where: { version: 2 } });
  await fetch(base + `/admin/products/${v2.id}/activate`, form({}));

  const today = await (await fetch(base + "/admin/products")).text();
  assert.match(today, />Term Life<\/a>/);
  assert.match(today, /Draft v|IN FORCE/);
  assert.match(today, new RegExp(`/admin/products/${id}/copy`));

  const march = await (await fetch(base + "/admin/products?asOf=2027-03-15")).text();
  assert.match(march, />Term Life 2027<\/a>/);
  assert.match(march, /v2 <span class="muted">of 2/);
});
