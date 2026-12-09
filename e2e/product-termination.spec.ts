/** MFSD-4 Terminate a product: test cases TC-12 to TC-14 (Jira MFSD-16 to MFSD-18). */
import { test, expect } from "./fixtures";
import { availability, clickModify, createProduct, fillProductForm, historyRow, isoDay, openProduct, openProducts, portalProductNames, terminate, TERM_LIFE } from "./ui";

test("TC-12 [MFSD-4] terminate a product from a future date", async ({ page }) => {
  const endDay = isoDay(5);
  await openProduct(page, "Acme Homeowners Standard");
  await terminate(page, endDay);

  await expect(page.getByTestId("flash")).toContainText("Termination saved");
  await expect(page.getByText(`No new subscriptions from ${endDay}`)).toBeVisible();
  await expect(availability(page)).toHaveText("IN FORCE"); // still on sale until then
  expect(await portalProductNames(page)).toContain("Acme Homeowners Standard");

  await openProducts(page);
  await page.getByLabel("Show products as of").fill(endDay);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Acme Homeowners Standard" })).toContainText("TERMINATED");
});

test("TC-13 [MFSD-4] terminate a product today keeps existing policies", async ({ page }) => {
  // The seeded policy on Acme Auto Plus, as the back office sees it.
  await page.goto("/admin");
  const policyRow = page.getByRole("row").filter({ hasText: "Acme Auto Plus" }).first();
  await expect(policyRow).toBeVisible();
  const policyNumber = (await policyRow.getByRole("cell").first().innerText()).trim();

  await openProduct(page, "Acme Auto Plus");
  await terminate(page, isoDay(0));
  await expect(availability(page)).toHaveText("TERMINATED");
  await expect(page.getByRole("link", { name: "Modify" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Terminate" })).toHaveCount(0);
  await expect(historyRow(page, 1).getByRole("cell").last()).toHaveText("1");

  expect(await portalProductNames(page)).not.toContain("Acme Auto Plus");

  // The existing policy is still there, unchanged, on the same product.
  await page.goto("/admin");
  const after = page.getByRole("row").filter({ hasText: policyNumber });
  await expect(after).toContainText("Acme Auto Plus");
  await expect(after).toContainText("ACTIVE");

  // History is kept: the product was on sale yesterday.
  await openProduct(page, "Acme Auto Plus");
  await page.getByLabel("State on").fill(isoDay(-1));
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByTestId("as-of-result")).toContainText("v1 — Acme Auto Plus");
});

test("TC-14 [MFSD-4] termination rules are enforced", async ({ page }) => {
  // A date in the past is refused: the date picker won't accept it.
  await openProduct(page, "Acme Homeowners Standard");
  await terminate(page, isoDay(-3));
  await expect(availability(page)).toHaveText("IN FORCE");
  await expect(page.getByTestId("flash")).toHaveCount(0);

  // A draft can't be terminated (it can only be discarded).
  await createProduct(page, { ...TERM_LIFE, effectiveFrom: isoDay(0) });
  await expect(page.getByRole("button", { name: "Terminate" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Discard draft" })).toBeVisible();

  // A date on or before a future product's start date is refused.
  await createProduct(page, { ...TERM_LIFE, code: "LATER_LIFE", name: "Later Life", effectiveFrom: isoDay(10) });
  await page.getByRole("button", { name: "Activate" }).click();
  await terminate(page, isoDay(5));
  await expect(page.getByTestId("error")).toContainText("must be after the product's start date");
  await expect(availability(page)).toHaveText("SCHEDULED");

  // While a new version is pending, the current version can't be terminated.
  await openProduct(page, "Acme Auto Plus");
  await clickModify(page);
  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: isoDay(7) });
  await page.getByRole("button", { name: "Save as version 2" }).click();
  await historyRow(page, 1).getByRole("link", { name: "v1" }).click();
  await expect(page.getByRole("button", { name: "Terminate" })).toHaveCount(0);
});
