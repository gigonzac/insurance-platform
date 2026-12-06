/**
 * Shared helpers for the database-backed tests.
 *
 * These tests write to a real PostgreSQL database and wipe it between tests,
 * so they refuse to run unless DATABASE_URL points at a database whose name
 * contains "test" (e.g. .../insurance_test). Create it once with:
 *   createdb insurance_test
 *   set DATABASE_URL=postgresql://postgres:postgres@localhost:5432/insurance_test?schema=public
 *   npx prisma migrate deploy
 */
import { Tenant } from "@prisma/client";
import { prisma } from "../src/lib/prisma";
import { ProductInput } from "../src/lib/productCatalog";

export function assertTestDatabase() {
  const url = process.env.DATABASE_URL ?? "";
  const dbName = url.split("?")[0].split("/").pop() ?? "";
  if (!/test/i.test(dbName)) {
    throw new Error(`Refusing to run database tests against "${dbName || "(no DATABASE_URL)"}": point DATABASE_URL at a database whose name contains "test".`);
  }
}

export async function resetDatabase(): Promise<Tenant> {
  assertTestDatabase();
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) {
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
  }
  return prisma.tenant.create({ data: { code: "test-tenant", name: "Test Insurer", settings: {} } });
}

export const d = (s: string) => new Date(s + "T00:00:00.000Z");

export function sampleInput(overrides: Partial<ProductInput> = {}): ProductInput {
  return {
    code: "TERM_LIFE",
    name: "Term Life",
    description: "Level term life cover",
    lineOfBusinessCode: "LIFE",
    lineOfBusinessName: "Life",
    effectiveFrom: d("2027-01-01"),
    coverages: [
      { code: "DEATH", name: "Death benefit", description: null, category: "LIFE", isRequired: true, sumInsuredApplies: true, defaultLimit: 100000, defaultDeductible: null },
    ],
    attributes: [
      { entityType: "POLICY", key: "sum_assured", label: "Sum assured", dataType: "MONEY", isRequired: true, options: [], helpText: null },
      { entityType: "PARTY", key: "smoker_status", label: "Smoker?", dataType: "ENUM", isRequired: true, options: ["SMOKER", "NON_SMOKER"], helpText: null },
    ],
    copiedFromId: null,
    ...overrides,
  };
}

export { prisma };
