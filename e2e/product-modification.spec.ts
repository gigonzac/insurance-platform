/** MFSD-3 Modify a product: test cases TC-07 to TC-11 (Jira MFSD-11 to MFSD-15). */
import { test, expect } from "./fixtures";
import {
  TERM_LIFE,
  availability,
  clickActivate,
  clickModify,
  createProduct,
  fillProductForm,
  historyRow,
  isoDay,
  openProduct,
  openProducts,
  portalProductNames,
  terminate,
} from "./ui";

test("TC-07 [MFSD-3] modify a draft product in place", async ({ page }) => {
  await createProduct(page, { ...TERM_LIFE, effectiveFrom: isoDay(0) });
  await clickModify(page);
  await expect(page.getByRole("heading", { name: "Modify draft" })).toBeVisible();
  await expect(page.getByLabel("Code", { exact: true }).first()).not.toBeEditable();

  await fillProductForm(page, {
    name: "Term Life Plus",
    coverages: [
      { code: "DEATH", name: "Death benefit", limit: "200000" },
      { code: "CRITICAL", name: "Critical illness" },
    ],
  });
  await page.getByRole("button", { name: "Save draft" }).click();

  await expect(page.getByTestId("flash")).toHaveText("Draft saved.");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Term Life Plus");
  await expect(page.getByText("TERM_LIFE · version 1")).toBeVisible();
  await expect(page.getByTestId("coverages").getByRole("cell", { name: "Critical illness" })).toBeVisible();
  await expect(page.getByTestId("coverages").getByRole("cell", { name: "200000" })).toBeVisible();
  await expect(page.getByTestId("version-history").getByRole("row")).toHaveCount(2); // header + v1 only
});

test("TC-08 [MFSD-3] modifying a live product creates a new dated version", async ({ page }) => {
  await openProduct(page, "Acme Auto Plus");
  await expect(availability(page)).toHaveText("IN FORCE");
  await clickModify(page);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Modify product — creates version 2");
  await expect(page.getByText("This product is live.")).toContainText("1 policies sold on it");
  await expect(page.getByLabel("Effective from")).toHaveValue(isoDay(1)); // defaults to tomorrow

  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: isoDay(14) });
  await page.getByRole("button", { name: "Save as version 2" }).click();

  await expect(page.getByTestId("flash")).toContainText("A new draft version was created");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Acme Auto Plus 2027");
  await expect(availability(page)).toHaveText("DRAFT");
  await expect(historyRow(page, 2)).toContainText(isoDay(14));
  await expect(historyRow(page, 1)).toContainText("IN FORCE");
  await expect(historyRow(page, 1)).toContainText("Acme Auto Plus");
  await expect(historyRow(page, 1).getByRole("cell").last()).toHaveText("1"); // the policy stays on v1

  // Version 1 is untouched and still the one members can subscribe to.
  await historyRow(page, 1).getByRole("link", { name: "v1" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Acme Auto Plus");
  await expect(page.getByRole("heading", { level: 1 })).not.toContainText("2027");
  const portal = await portalProductNames(page);
  expect(portal).toContain("Acme Auto Plus");
  expect(portal).not.toContain("Acme Auto Plus 2027");
});

test("TC-09 [MFSD-3] the product is kept as it was on each date", async ({ page }) => {
  const changeDay = isoDay(14);
  await openProduct(page, "Acme Auto Plus");
  await clickModify(page);
  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: changeDay });
  await page.getByRole("button", { name: "Save as version 2" }).click();
  await clickActivate(page);

  await expect(availability(page)).toHaveText("SCHEDULED");
  await expect(historyRow(page, 1)).toContainText(changeDay); // v1 now ends the day v2 starts

  const stateOn = async (day: string) => {
    await page.getByLabel("State on").fill(day);
    await page.getByRole("button", { name: "Show" }).click();
    return page.getByTestId("as-of-result");
  };
  await expect(await stateOn(isoDay(0))).toContainText("v1 — Acme Auto Plus");
  await expect(await stateOn(isoDay(13))).toContainText("v1 — Acme Auto Plus");
  await expect(await stateOn(changeDay)).toContainText("v2 — Acme Auto Plus 2027");
  await expect(await stateOn(isoDay(400))).toContainText("v2 — Acme Auto Plus 2027");

  // The member portal offers one version of the product: today's.
  const portal = await portalProductNames(page);
  expect(portal.filter((n) => n.startsWith("Acme Auto Plus"))).toEqual(["Acme Auto Plus"]);
});

test("TC-10 [MFSD-3] modification rules are enforced", async ({ page }) => {
  // A change to a live product cannot be back-dated.
  await openProduct(page, "Acme Auto Plus");
  await clickModify(page);
  await fillProductForm(page, { name: "Back-dated", effectiveFrom: isoDay(-1) });
  await page.getByRole("button", { name: "Save as version 2" }).click();
  await expect(page.getByTestId("errors")).toContainText("cannot be back-dated");

  // The code cannot be changed.
  await expect(page.getByLabel("Code", { exact: true }).first()).not.toBeEditable();

  // Once version 2 exists, version 1 can no longer be modified (or terminated).
  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: isoDay(7) });
  await page.getByRole("button", { name: "Save as version 2" }).click();
  await historyRow(page, 1).getByRole("link", { name: "v1" }).click();
  await expect(page.getByRole("link", { name: "Modify" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Terminate" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Copy to a new product" })).toBeVisible();

  // A terminated product can no longer be modified, only copied.
  await openProduct(page, "Acme Homeowners Standard");
  await terminate(page, isoDay(0));
  await expect(availability(page)).toHaveText("TERMINATED");
  await expect(page.getByRole("link", { name: "Modify" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Copy to a new product" })).toBeVisible();
});

test("TC-11 [MFSD-3] discard a pending draft version", async ({ page }) => {
  await openProduct(page, "Acme Auto Plus");
  await clickModify(page);
  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: isoDay(7) });
  await page.getByRole("button", { name: "Save as version 2" }).click();

  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(page.getByRole("heading", { name: "Products", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Acme Auto Plus 2027" })).toHaveCount(0);

  await openProduct(page, "Acme Auto Plus");
  await expect(availability(page)).toHaveText("IN FORCE");
  await expect(page.getByTestId("version-history").getByRole("row")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Discard draft" })).toHaveCount(0); // a live version can't be discarded
});
