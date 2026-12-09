/** MFSD-1 Product Creation (epic): consulting products (TC-15) and every button working (TC-16). */
import { test, expect } from "./fixtures";
import { clickActivate, clickModify, fillProductForm, isoDay, openProduct, openProducts } from "./ui";

test("TC-15 [MFSD-1] consult all products as of a date", async ({ page }) => {
  const changeDay = isoDay(14);
  await openProduct(page, "Acme Auto Plus");
  await clickModify(page);
  await fillProductForm(page, { name: "Acme Auto Plus 2027", effectiveFrom: changeDay });
  await page.getByRole("button", { name: "Save as version 2" }).click();
  await clickActivate(page);

  await openProducts(page);
  const table = page.getByTestId("products-table");
  await expect(table.getByRole("row")).toHaveCount(3); // header + one row per product
  const auto = table.getByRole("row").filter({ hasText: "AUTO_PLUS" });
  await expect(auto).toContainText("Acme Auto Plus");
  await expect(auto).toContainText("v1 of 2");
  await expect(auto).toContainText("IN FORCE");
  await expect(auto.getByRole("link", { name: "Copy" })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: "HOME_STANDARD" }).getByRole("link", { name: "Copy" })).toBeVisible();

  await page.getByLabel("Show products as of").fill(changeDay);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(auto).toContainText("Acme Auto Plus 2027");
  await expect(auto).toContainText("v2 of 2");

  await page.getByRole("link", { name: "Back to today" }).click();
  await expect(auto).toContainText("v1 of 2");
});

test("TC-16 [MFSD-2] the New product (AI agent) button opens the AI agent", async ({ page }) => {
  await openProducts(page);
  await page.getByRole("link", { name: "New product with AI agent" }).click();
  await expect(page).toHaveURL(/\/admin\/products\/new$/);
  await expect(page.getByRole("heading", { name: "New product — AI agent" })).toBeVisible();
  await expect(page.getByText(/not found/i)).toHaveCount(0);
});

test("TC-16 [MFSD-1] every link on the Products pages opens a working page", async ({ page }) => {
  const broken: string[] = [];
  page.on("response", (r) => {
    if (r.request().resourceType() === "document" && r.status() >= 400) broken.push(`${r.status()} ${r.url()}`);
  });

  await openProducts(page);
  const toVisit = [page.url()];
  const seen = new Set<string>();
  while (toVisit.length) {
    const url = toVisit.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    await page.goto(url);
    await expect(page.getByText(/not found/i), `${url} shows "not found"`).toHaveCount(0);
    const hrefs = await page.locator('a[href^="/admin/products"]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
    for (const h of hrefs) if (!seen.has(h) && seen.size + toVisit.length < 40) toVisit.push(h);
  }
  expect(broken).toEqual([]);
  expect(seen.size).toBeGreaterThan(5);
});
