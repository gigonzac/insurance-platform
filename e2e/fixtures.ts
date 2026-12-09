/**
 * Test set-up shared by every end-to-end test.
 *
 * Before each test the test database is emptied and the example data
 * (npm run seed: "Acme Auto Plus" with one policy, and "Acme Home Standard")
 * is loaded, so every test starts from the same screen a new user would see.
 * This is the only step that doesn't go through the browser.
 */
import { execFileSync } from "child_process";
import path from "path";
import { test as base, expect, Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { TEST_DATABASE_URL } from "../playwright.config";

function assertTestDatabase(url: string) {
  const dbName = url.split("?")[0].split("/").pop() ?? "";
  if (!/test/i.test(dbName)) {
    throw new Error(`Refusing to wipe "${dbName}": TEST_DATABASE_URL must name a database containing "test".`);
  }
}

async function resetAndSeed() {
  assertTestDatabase(TEST_DATABASE_URL);
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });
  try {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    if (tables.length) await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
  } finally {
    await prisma.$disconnect();
  }
  execFileSync(process.execPath, ["--require", "ts-node/register/transpile-only", path.join("prisma", "seed.ts")], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: "ignore",
  });
}

export const test = base.extend<{ freshData: void }>({
  freshData: [
    async ({}, use) => {
      await resetAndSeed();
      await use();
    },
    { auto: true },
  ],
});
export { expect };
export type { Page };
