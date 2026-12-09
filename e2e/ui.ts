/**
 * What a back-office user or a member does on screen, as reusable steps.
 * Everything here clicks, types and reads the page: nothing calls the
 * application code or the database directly.
 */
import { expect, Page } from "@playwright/test";

/** A date `days` from today, as YYYY-MM-DD (UTC, like the app). */
export function isoDay(days = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface CoverageRow {
  code: string;
  name: string;
  limit?: string;
  required?: boolean;
}
export interface QuestionRow {
  about: "Policy" | "Applicant";
  key: string;
  label: string;
  type: string;
  choices?: string;
  required?: boolean;
}
export interface ProductForm {
  code?: string;
  name?: string;
  lineOfBusiness?: string;
  lineOfBusinessName?: string;
  effectiveFrom?: string;
  description?: string;
  coverages?: CoverageRow[];
  questions?: QuestionRow[];
}

export async function openProducts(page: Page) {
  await page.goto("/admin");
  await page.getByRole("navigation").getByRole("link", { name: "Products" }).click();
  await expect(page.getByRole("heading", { name: "Products", exact: true })).toBeVisible();
}

/** Opens a product from the Products list by clicking its name. */
export async function openProduct(page: Page, name: string) {
  await openProducts(page);
  await page.getByTestId("products-table").getByRole("link", { name, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(name);
}

/** Fills the product form that is on screen. Rows are added with the "+ Add" buttons. */
export async function fillProductForm(page: Page, f: ProductForm) {
  if (f.code !== undefined) await page.getByLabel("Code", { exact: true }).first().fill(f.code);
  if (f.name !== undefined) await page.getByLabel("Name", { exact: true }).first().fill(f.name);
  if (f.lineOfBusiness !== undefined) await page.getByLabel("Line of business", { exact: true }).fill(f.lineOfBusiness);
  if (f.lineOfBusinessName !== undefined) await page.getByLabel("Line of business name (if new)").fill(f.lineOfBusinessName);
  if (f.effectiveFrom !== undefined) await page.getByLabel("Effective from").fill(f.effectiveFrom);
  if (f.description !== undefined) await page.getByLabel("Description", { exact: true }).first().fill(f.description);

  if (f.coverages) {
    const rows = page.locator("#coverage-rows .repeat-row");
    for (let i = 0; i < f.coverages.length; i++) {
      if ((await rows.count()) <= i) await page.getByRole("button", { name: "+ Add coverage" }).click();
      const row = rows.nth(i);
      const c = f.coverages[i];
      await row.getByLabel("Code").fill(c.code);
      await row.getByLabel("Name").fill(c.name);
      if (c.limit !== undefined) await row.getByLabel("Default limit").fill(c.limit);
      if (c.required) await row.getByLabel("Required").check();
    }
  }
  if (f.questions) {
    const rows = page.locator("#attribute-rows .repeat-row");
    for (let i = 0; i < f.questions.length; i++) {
      if ((await rows.count()) <= i) await page.getByRole("button", { name: "+ Add question" }).click();
      const row = rows.nth(i);
      const q = f.questions[i];
      await row.getByLabel("About").selectOption({ label: q.about });
      await row.getByLabel("Key", { exact: true }).fill(q.key);
      await row.getByLabel("Label", { exact: true }).fill(q.label);
      await row.getByLabel("Answer type").selectOption(q.type);
      if (q.choices !== undefined) await row.getByLabel("Choices (comma separated)").fill(q.choices);
      if (q.required) await row.getByLabel("Required").check();
    }
  }
}

export const TERM_LIFE: ProductForm = {
  code: "TERM_LIFE",
  name: "Term Life",
  lineOfBusiness: "LIFE",
  lineOfBusinessName: "Life",
  description: "Level term life cover",
  coverages: [{ code: "DEATH", name: "Death benefit", limit: "100000", required: true }],
  questions: [
    { about: "Policy", key: "sum_assured", label: "Sum assured", type: "MONEY", required: true },
    { about: "Applicant", key: "smoker_status", label: "Smoker?", type: "ENUM", choices: "SMOKER, NON_SMOKER", required: true },
  ],
};

/** Products → "+ New product" → fill → "Create product (draft)". Lands on the new product's page. */
export async function createProduct(page: Page, f: ProductForm) {
  await openProducts(page);
  await page.getByRole("link", { name: "+ New product", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New product" })).toBeVisible();
  await fillProductForm(page, f);
  await page.getByRole("button", { name: "Create product (draft)" }).click();
}

export async function clickActivate(page: Page) {
  await page.getByRole("button", { name: "Activate" }).click();
  await expect(page.getByTestId("flash")).toContainText("Product activated");
}

export async function clickModify(page: Page) {
  await page.getByRole("link", { name: "Modify" }).click();
}

export async function terminate(page: Page, date: string) {
  await page.getByLabel("Stop selling from").fill(date);
  await page.getByRole("button", { name: "Terminate" }).click();
}

export function availability(page: Page) {
  return page.getByTestId("availability");
}

/** Row of the version history table for version `n` (e.g. "v2"). */
export function historyRow(page: Page, n: number) {
  return page.getByTestId("version-history").getByRole("row").filter({ has: page.getByRole("link", { name: `v${n}`, exact: true }) });
}

/** The member portal's list of products, as a member sees it. */
export async function portalProductNames(page: Page): Promise<string[]> {
  await page.goto("/portal");
  return (await page.locator(".product-card h2").allInnerTexts()).map((s) => s.trim());
}
