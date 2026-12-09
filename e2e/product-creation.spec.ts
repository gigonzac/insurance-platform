/** MFSD-2 Create a product: test cases TC-01 to TC-06 (Jira MFSD-5 to MFSD-10). */
import { test, expect } from "./fixtures";
import { TERM_LIFE, availability, clickActivate, createProduct, fillProductForm, isoDay, openProducts, portalProductNames } from "./ui";

test("TC-01 [MFSD-2] create a product with valid data", async ({ page }) => {
  await createProduct(page, { ...TERM_LIFE, effectiveFrom: isoDay(0) });

  await expect(page.getByTestId("flash")).toContainText("Product created as a draft");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Term Life");
  await expect(availability(page)).toHaveText("DRAFT");
  await expect(page.getByText("TERM_LIFE · version 1")).toBeVisible();
  await expect(page.getByTestId("coverages").getByRole("cell", { name: /Death benefit/ })).toBeVisible();
  await expect(page.getByTestId("questions").getByRole("cell", { name: "Sum assured" })).toBeVisible();
  await expect(page.getByTestId("questions").getByRole("cell", { name: "Smoker?" })).toBeVisible();

  expect(await portalProductNames(page)).not.toContain("Term Life");
});

test("TC-02 [MFSD-2] the form refuses missing or invalid data", async ({ page }) => {
  await openProducts(page);
  await page.getByRole("link", { name: "+ New product", exact: true }).click();

  // Empty form: the browser itself stops the submit on the required fields.
  await page.getByRole("button", { name: "Create product (draft)" }).click();
  await expect(page).toHaveURL(/\/admin\/products\/create$/);
  await expect(page.getByRole("heading", { name: "New product" })).toBeVisible();

  await fillProductForm(page, {
    code: "1BAD CODE",
    name: "Bad product",
    lineOfBusiness: "LIFE",
    coverages: [
      { code: "DEATH", name: "Death", limit: "-5" },
      { code: "DEATH", name: "Death again" },
    ],
    questions: [{ about: "Applicant", key: "Bad Key", label: "Smoker?", type: "ENUM", choices: "only-one" }],
  });
  await page.getByRole("button", { name: "Create product (draft)" }).click();

  const errors = page.getByTestId("errors");
  await expect(errors).toContainText("Please fix the following");
  await expect(errors).toContainText("Product code must start with a letter");
  await expect(errors).toContainText("default limit must be a positive number");
  await expect(errors).toContainText("Coverage codes must be unique");
  await expect(errors).toContainText("key must be lower case");
  await expect(errors).toContainText("at least 2 options");
  // What the user typed is kept.
  await expect(page.getByLabel("Name", { exact: true }).first()).toHaveValue("Bad product");

  await openProducts(page);
  await expect(page.getByRole("link", { name: "Bad product" })).toHaveCount(0);
});

test("TC-03 [MFSD-2] a duplicate product code is refused", async ({ page }) => {
  await createProduct(page, { ...TERM_LIFE, code: "AUTO_PLUS", name: "Another auto product" });

  await expect(page.getByTestId("errors")).toContainText("A product with code AUTO_PLUS already exists");
  await openProducts(page);
  await expect(page.getByRole("link", { name: "Another auto product" })).toHaveCount(0);
});

test("TC-04 [MFSD-2] an activated product can be subscribed from its effective date", async ({ page }) => {
  // Starts today: on the portal straight after activation, and a member can open its form.
  await createProduct(page, { ...TERM_LIFE, effectiveFrom: isoDay(0) });
  await clickActivate(page);
  await expect(availability(page)).toHaveText("IN FORCE");
  await page.goto("/portal");
  const card = page.locator(".product-card").filter({ hasText: "Term Life" });
  await expect(card).toBeVisible();
  await card.getByRole("link").first().click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Term Life");
  await expect(page.getByLabel("Smoker?")).toBeVisible();

  // Starts next week: scheduled, not on the portal yet, in force on that date.
  const nextWeek = isoDay(7);
  await createProduct(page, { ...TERM_LIFE, code: "FUTURE_LIFE", name: "Future Life", effectiveFrom: nextWeek });
  await clickActivate(page);
  await expect(availability(page)).toHaveText("SCHEDULED");
  expect(await portalProductNames(page)).not.toContain("Future Life");
  await openProducts(page);
  await page.getByLabel("Show products as of").fill(nextWeek);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByRole("row").filter({ hasText: "Future Life" })).toContainText("IN FORCE");
});

test("TC-05 [MFSD-2] copy an existing product to start a new one", async ({ page }) => {
  await openProducts(page);
  await page.getByRole("row").filter({ hasText: "Acme Auto Plus" }).getByRole("link", { name: "Copy" }).click();

  await expect(page.getByRole("heading", { name: "New product (copy)" })).toBeVisible();
  await expect(page.getByLabel("Code", { exact: true }).first()).toHaveValue("AUTO_PLUS_COPY");
  await expect(page.getByLabel("Name", { exact: true }).first()).toHaveValue("Acme Auto Plus (copy)");
  await expect(page.getByLabel("Line of business", { exact: true })).toHaveValue("AUTO");
  await expect(page.locator("#coverage-rows .repeat-row")).toHaveCount(2);

  await fillProductForm(page, { code: "AUTO_YOUNG", name: "Acme Auto Young Drivers" });
  await page.getByRole("button", { name: "Create product (draft)" }).click();

  await expect(page.getByTestId("flash")).toContainText("Product created as a draft");
  await expect(availability(page)).toHaveText("DRAFT");
  await expect(page.getByTestId("coverages").getByRole("cell", { name: "Bodily Injury Liability" })).toBeVisible();
  await expect(page.getByTestId("coverages").getByRole("cell", { name: "Collision" })).toBeVisible();
  await expect(page.getByTestId("questions").getByRole("cell", { name: "Vehicle VIN" })).toBeVisible();
  await expect(page.getByTestId("pricing-rules").getByRole("row")).not.toHaveCount(0);
  await expect(page.getByTestId("pricing-rules")).not.toContainText("No pricing rules");

  // The source product is unchanged.
  await openProducts(page);
  await expect(page.getByRole("row").filter({ hasText: "AUTO_PLUS" }).first()).toContainText("IN FORCE");
  await expect(page.getByRole("link", { name: "Acme Auto Plus", exact: true })).toBeVisible();
});

test("TC-06 [MFSD-2] a new line of business is created with the product", async ({ page }) => {
  await createProduct(page, { ...TERM_LIFE, code: "PET_BASIC", name: "Pet Basic", lineOfBusiness: "PET", lineOfBusinessName: "Pet" });
  await expect(page.locator(".badge.lob")).toHaveText("Pet");

  // Offered next time in the line-of-business list.
  await openProducts(page);
  await page.getByRole("link", { name: "+ New product", exact: true }).click();
  await expect(page.locator('#lob-list option[value="PET"]')).toHaveCount(1);
});
