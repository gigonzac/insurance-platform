/**
 * Seed script: proves the model is generic by configuring two completely
 * different insurance products -- Auto and Home -- purely through data
 * (LineOfBusiness, Product, AttributeDefinition, CoverageDefinition rows).
 * No schema changes are needed to support either one, or a third line
 * a real insurer might add later (e.g. Pet, Cyber, Travel).
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const tenant = await prisma.tenant.create({
    data: {
      code: "acme-insurance",
      name: "Acme Insurance Co.",
      settings: { defaultCurrency: "USD", locale: "en-US" },
    },
  });

  // ------------------------------------------------------------------
  // AUTO product
  // ------------------------------------------------------------------
  const autoLob = await prisma.lineOfBusiness.create({
    data: { tenantId: tenant.id, code: "AUTO", name: "Auto" },
  });

  const autoProduct = await prisma.product.create({
    data: {
      tenantId: tenant.id,
      lineOfBusinessId: autoLob.id,
      code: "AUTO_PLUS",
      name: "Acme Auto Plus",
      status: "ACTIVE",
      version: 1,
      config: { termOptions: ["6m", "12m"] },
    },
  });

  await prisma.attributeDefinition.createMany({
    data: [
      {
        tenantId: tenant.id,
        productId: autoProduct.id,
        entityType: "POLICY",
        key: "vehicle_vin",
        label: "Vehicle VIN",
        dataType: "STRING",
        isRequired: true,
        validation: { minLength: 17, maxLength: 17 },
        displayOrder: 1,
      },
      {
        tenantId: tenant.id,
        productId: autoProduct.id,
        entityType: "POLICY",
        key: "annual_mileage",
        label: "Annual Mileage",
        dataType: "NUMBER",
        isRequired: false,
        validation: { min: 0, max: 200000 },
        displayOrder: 2,
      },
      {
        tenantId: tenant.id,
        productId: autoProduct.id,
        entityType: "PARTY",
        key: "drivers_license_number",
        label: "Driver's License Number",
        dataType: "STRING",
        isRequired: true,
        displayOrder: 1,
      },
    ],
  });

  await prisma.coverageDefinition.createMany({
    data: [
      {
        productId: autoProduct.id,
        code: "BI_LIABILITY",
        name: "Bodily Injury Liability",
        category: "LIABILITY",
        isRequired: true,
        defaultLimit: 100000,
      },
      {
        productId: autoProduct.id,
        code: "COLLISION",
        name: "Collision",
        category: "PHYSICAL_DAMAGE",
        isRequired: false,
        defaultDeductible: 500,
      },
    ],
  });

  // Example pricing rules (illustrative numbers only). A PREMIUM rule whose
  // key matches a coverage code becomes that coverage's premium.
  await prisma.calculationRule.createMany({
    data: [
      {
        productId: autoProduct.id,
        kind: "ELIGIBILITY",
        key: "min_driver_age",
        label: "Minimum driver age",
        formula: "age >= 17",
        outputType: "BOOLEAN",
        failureMessage: "Drivers must be at least 17 years old.",
        displayOrder: 1,
      },
      {
        productId: autoProduct.id,
        kind: "PREMIUM",
        key: "bi_liability",
        label: "Bodily Injury Liability",
        formula: "age < 25 ? 900 : (age < 70 ? 600 : 750)",
        displayOrder: 2,
      },
      {
        productId: autoProduct.id,
        kind: "PREMIUM",
        key: "collision",
        label: "Collision",
        formula: "age < 25 ? 450 : 300",
        displayOrder: 3,
      },
    ],
  });

  // ------------------------------------------------------------------
  // HOME product -- different fields, different coverages, same schema.
  // ------------------------------------------------------------------
  const homeLob = await prisma.lineOfBusiness.create({
    data: { tenantId: tenant.id, code: "HOME", name: "Home" },
  });

  const homeProduct = await prisma.product.create({
    data: {
      tenantId: tenant.id,
      lineOfBusinessId: homeLob.id,
      code: "HOME_STANDARD",
      name: "Acme Homeowners Standard",
      status: "ACTIVE",
      version: 1,
      config: { termOptions: ["12m"] },
    },
  });

  await prisma.attributeDefinition.createMany({
    data: [
      {
        tenantId: tenant.id,
        productId: homeProduct.id,
        entityType: "POLICY",
        key: "square_footage",
        label: "Square Footage",
        dataType: "NUMBER",
        isRequired: true,
        validation: { min: 1 },
        displayOrder: 1,
      },
      {
        tenantId: tenant.id,
        productId: homeProduct.id,
        entityType: "POLICY",
        key: "construction_type",
        label: "Construction Type",
        dataType: "ENUM",
        isRequired: true,
        options: [
          { value: "FRAME", label: "Frame" },
          { value: "MASONRY", label: "Masonry" },
          { value: "FIRE_RESISTIVE", label: "Fire Resistive" },
        ],
        displayOrder: 2,
      },
    ],
  });

  await prisma.coverageDefinition.createMany({
    data: [
      {
        productId: homeProduct.id,
        code: "DWELLING",
        name: "Dwelling Coverage",
        category: "PROPERTY",
        isRequired: true,
        sumInsuredApplies: true,
      },
      {
        productId: homeProduct.id,
        code: "PERSONAL_LIABILITY",
        name: "Personal Liability",
        category: "LIABILITY",
        isRequired: true,
        defaultLimit: 300000,
      },
    ],
  });

  await prisma.calculationRule.createMany({
    data: [
      {
        productId: homeProduct.id,
        kind: "PREMIUM",
        key: "dwelling",
        label: "Dwelling Coverage",
        formula: 'square_footage * 0.35 * (construction_type == "FRAME" ? 1.25 : (construction_type == "MASONRY" ? 1 : 0.85))',
        displayOrder: 1,
      },
      {
        productId: homeProduct.id,
        kind: "PREMIUM",
        key: "personal_liability",
        label: "Personal Liability",
        formula: "120",
        displayOrder: 2,
      },
    ],
  });

  // ------------------------------------------------------------------
  // A sample Auto policy with a policyholder, coverages, and a billing
  // schedule -- so the back office and customer portal have something to
  // show right after seeding. Portal lookup: POL-100001 / Smith.
  // ------------------------------------------------------------------
  const biLiability = await prisma.coverageDefinition.findFirstOrThrow({
    where: { productId: autoProduct.id, code: "BI_LIABILITY" },
  });
  const collision = await prisma.coverageDefinition.findFirstOrThrow({
    where: { productId: autoProduct.id, code: "COLLISION" },
  });

  const policyholder = await prisma.party.create({
    data: {
      tenantId: tenant.id,
      partyType: "INDIVIDUAL",
      firstName: "Jane",
      lastName: "Smith",
      email: "jane.smith@example.com",
      phone: "555-0142",
      customFields: { drivers_license_number: "S1234567" },
    },
  });

  const policy = await prisma.policy.create({
    data: {
      tenantId: tenant.id,
      productId: autoProduct.id,
      policyNumber: "POL-100001",
      status: "ACTIVE",
      effectiveDate: new Date("2026-01-01"),
      expirationDate: new Date("2027-01-01"),
      issueDate: new Date("2025-12-20"),
      currency: "USD",
      totalPremium: 1200,
      billingFrequency: "MONTHLY",
      customFields: { vehicle_vin: "1HGCM82633A004352", annual_mileage: 12000 },
      parties: {
        create: {
          partyId: policyholder.id,
          role: "POLICYHOLDER",
          isPrimary: true,
        },
      },
      coverages: {
        create: [
          { coverageDefinitionId: biLiability.id, limit: 100000, premium: 800 },
          { coverageDefinitionId: collision.id, deductible: 500, premium: 400 },
        ],
      },
      installments: {
        create: Array.from({ length: 12 }, (_, i) => ({
          installmentNumber: i + 1,
          dueDate: new Date(2026, i, 1),
          amount: 100,
          status: i === 0 ? "PAID" : "SCHEDULED",
          ...(i === 0 ? { paidAmount: 100, paidDate: new Date(2026, 0, 1) } : {}),
        })),
      },
    },
  });

  // The first instalment was paid: record the payment itself (billing keeps one row per payment).
  const firstInstallment = await prisma.installment.findFirstOrThrow({
    where: { policyId: policy.id, installmentNumber: 1 },
  });
  await prisma.payment.create({
    data: {
      tenantId: tenant.id,
      policyId: policy.id,
      installmentId: firstInstallment.id,
      amount: 100,
      currency: policy.currency,
      paidDate: new Date(2026, 0, 1),
      method: "DIRECT_DEBIT",
      reference: "DD-0001",
    },
  });

  console.log("Seeded tenant:", tenant.code);
  console.log("  Products:", autoProduct.code, "/", homeProduct.code);
  console.log("  Sample policy:", policy.policyNumber, "(portal lookup: POL-100001 / Smith)");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
