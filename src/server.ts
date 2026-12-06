/**
 * Local server for the insurance platform.
 *
 * Serves two web apps from one process:
 *   /admin   - back office (insurer staff): policy list + detail
 *   /portal  - customer portal: no-login policy lookup by policy number + last name
 *
 * Run with `npm run start:server` (or via the "Start Insurance Platform.bat"
 * launcher, which starts this and opens both in your browser).
 */
import express from "express";
import path from "path";
import crypto from "crypto";
import multer from "multer";
import { Prisma, Tenant } from "@prisma/client";
import { prisma } from "./lib/prisma";
import {
  validateCustomFields,
  coerceFormValue,
  AttributeDefinitionLike,
  FieldError,
} from "./lib/customFields";
import {
  runAgentTurn,
  checkProviderHealth,
  getProviderName,
  getProviderLabel,
  ChatMessage,
  ProductProposal,
} from "./lib/productAgent";
import { extractDocumentText } from "./lib/documentExtract";
import { billingRouter } from "./billingRoutes";
import { registerPolicyLifecycleRoutes } from "./policyLifecycleRoutes";
import { quoteEnrolment, BILLING_FREQUENCIES, BillingFrequencyValue } from "./lib/enrolmentPricing";

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 4717;

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "..", "views"));
app.use(express.static(path.join(__dirname, "..", "public")));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// In-memory state for the "New product (AI agent)" chat -- fine for a
// single-user local desktop tool. Lost on server restart by design.
interface AgentSession {
  tenantId: string;
  messages: ChatMessage[];
  proposal: ProductProposal | null;
}
const agentSessions = new Map<string, AgentSession>();

const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

/** This is a single-insurer local install, so there's always exactly one "current" tenant. */
async function getPrimaryTenant(): Promise<Tenant> {
  const existing = await prisma.tenant.findFirst({ orderBy: { createdAt: "asc" } });
  if (existing) return existing;
  return prisma.tenant.create({
    data: {
      code: "default-tenant",
      name: "My Insurance Company",
      settings: { defaultCurrency: "GBP", locale: "en-GB" },
    },
  });
}

function uniqueByKey<T>(items: T[], keyFn: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = keyFn(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

app.get("/", (_req, res) => res.redirect("/admin"));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// ============================================================================
// BACK OFFICE
// ============================================================================

app.get("/admin", async (_req, res, next) => {
  try {
    const policies = await prisma.policy.findMany({
      include: {
        product: true,
        parties: { include: { party: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    res.render("admin/policies", { policies });
  } catch (err) {
    next(err);
  }
});

// Policy lifecycle actions (bind, issue, cancel, amend, renew). Registered
// before the detail route so it can add the action data to that page.
registerPolicyLifecycleRoutes(app, (tenantId) => nextPolicyNumber(tenantId));

app.get("/admin/policies/:id", async (req, res, next) => {
  try {
    const policy = await prisma.policy.findUnique({
      where: { id: req.params.id },
      include: {
        product: { include: { lineOfBusiness: true } },
        parties: { include: { party: true } },
        coverages: { include: { coverageDefinition: true } },
        installments: { orderBy: { installmentNumber: "asc" } },
        endorsements: { orderBy: { endorsementNumber: "asc" } },
        addresses: true,
      },
    });
    if (!policy) {
      res.status(404).render("admin/not-found", { policyId: req.params.id });
      return;
    }
    res.render("admin/policy-detail", { policy });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// BILLING (back office) -- see src/billingRoutes.ts
// ============================================================================

app.use("/admin/billing", billingRouter);

// ============================================================================
// PRODUCTS (back office)
// ============================================================================

app.get("/admin/products", async (_req, res, next) => {
  try {
    const products = await prisma.product.findMany({
      include: {
        lineOfBusiness: true,
        coverageDefinitions: true,
        _count: { select: { policies: true } },
      },
      orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
    });
    res.render("admin/products", { products });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/products/:id", async (req, res, next) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: {
        lineOfBusiness: true,
        coverageDefinitions: true,
        attributeDefinitions: { orderBy: { displayOrder: "asc" } },
        _count: { select: { policies: true } },
      },
    });
    if (!product) {
      res.status(404).render("admin/not-found", { policyId: req.params.id });
      return;
    }
    res.render("admin/product-detail", { product });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/products/:id/activate", async (req, res, next) => {
  try {
    await prisma.product.update({ where: { id: req.params.id }, data: { status: "ACTIVE" } });
    res.redirect("/admin/products/" + req.params.id);
  } catch (err) {
    next(err);
  }
});

app.post("/admin/products/:id/retire", async (req, res, next) => {
  try {
    await prisma.product.update({ where: { id: req.params.id }, data: { status: "RETIRED" } });
    res.redirect("/admin/products/" + req.params.id);
  } catch (err) {
    next(err);
  }
});

// The chat-based product creation screen.
app.get("/admin/products/new", (_req, res) => {
  res.render("admin/product-agent", {
    provider: getProviderName(),
    providerLabel: getProviderLabel(),
  });
});

// Lightweight check (no generation cost) of whether the configured AI
// provider is reachable, so the chat screen can show a status banner
// before the user starts typing.
app.get("/admin/api/agent/health", async (_req, res) => {
  const health = await checkProviderHealth();
  res.json(health);
});

// One turn of the product-creation conversation. Accepts multipart form data
// so a policy wording document can be attached alongside (or instead of) a
// typed message.
app.post("/admin/api/agent/message", documentUpload.single("document"), async (req, res) => {
  try {
    let sessionId = String(req.body.sessionId ?? "");
    let session = sessionId ? agentSessions.get(sessionId) : undefined;
    if (!session) {
      sessionId = crypto.randomUUID();
      const tenant = await getPrimaryTenant();
      session = { tenantId: tenant.id, messages: [], proposal: null };
      agentSessions.set(sessionId, session);
    }

    let userText = String(req.body.message ?? "").trim();

    if (req.file) {
      try {
        const extracted = await extractDocumentText(req.file.buffer, req.file.mimetype, req.file.originalname);
        const docBlock =
          "\n\n[Uploaded document: " +
          req.file.originalname +
          (extracted.truncated ? " (truncated)" : "") +
          "]\n" +
          extracted.text;
        userText = userText
          ? userText + docBlock
          : "Please review this uploaded policy wording and use it to draft the product." + docBlock;
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Could not read that document." });
        return;
      }
    }

    if (!userText.trim()) {
      res.status(400).json({ error: "Please enter a message or attach a document." });
      return;
    }

    const result = await runAgentTurn(session.messages, userText);
    session.messages = result.messages;
    if (result.proposal) session.proposal = result.proposal;

    res.json({ sessionId, reply: result.assistantText, proposal: result.proposal, provider: result.provider });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Something went wrong talking to the AI agent." });
  }
});

// Persists the session's current draft as a new DRAFT product.
app.post("/admin/api/agent/confirm", async (req, res) => {
  try {
    const sessionId = String(req.body.sessionId ?? "");
    const session = agentSessions.get(sessionId);
    if (!session || !session.proposal) {
      res.status(400).json({ error: "There's no draft product to confirm for this session." });
      return;
    }
    const p = session.proposal;
    const tenantId = session.tenantId;

    const coverageDefinitions = uniqueByKey(p.coverageDefinitions, (c) => c.code);
    const policyAttributeDefinitions = uniqueByKey(p.policyAttributeDefinitions, (a) => a.key);
    const partyAttributeDefinitions = uniqueByKey(p.partyAttributeDefinitions, (a) => a.key);

    const product = await prisma.$transaction(async (tx) => {
      const lineOfBusiness = await tx.lineOfBusiness.upsert({
        where: { tenantId_code: { tenantId, code: p.lineOfBusinessCode } },
        update: {},
        create: { tenantId, code: p.lineOfBusinessCode, name: p.lineOfBusinessName },
      });

      const existingVersions = await tx.product.findMany({
        where: { tenantId, code: p.productCode },
        select: { version: true },
      });
      const nextVersion = existingVersions.length > 0 ? Math.max(...existingVersions.map((v) => v.version)) + 1 : 1;

      const created = await tx.product.create({
        data: {
          tenantId,
          lineOfBusinessId: lineOfBusiness.id,
          code: p.productCode,
          name: p.productName,
          description: p.description,
          status: "DRAFT",
          version: nextVersion,
          config: {
            termOptions: p.termOptions,
            complianceNotes: p.complianceNotes,
            createdVia: "ai-agent",
          } as Prisma.InputJsonValue,
        },
      });

      if (coverageDefinitions.length > 0) {
        await tx.coverageDefinition.createMany({
          data: coverageDefinitions.map((c) => ({
            productId: created.id,
            code: c.code,
            name: c.name,
            description: c.description,
            category: c.category,
            isRequired: c.isRequired,
            sumInsuredApplies: c.sumInsuredApplies,
            defaultLimit: c.defaultLimit,
            defaultDeductible: c.defaultDeductible,
          })),
        });
      }

      const attributeRows = [
        ...policyAttributeDefinitions.map((a, i) => ({ ...a, entityType: "POLICY" as const, displayOrder: i })),
        ...partyAttributeDefinitions.map((a, i) => ({ ...a, entityType: "PARTY" as const, displayOrder: i })),
      ];
      if (attributeRows.length > 0) {
        await tx.attributeDefinition.createMany({
          data: attributeRows.map((a) => ({
            tenantId,
            productId: created.id,
            entityType: a.entityType,
            key: a.key,
            label: a.label,
            dataType: a.dataType,
            isRequired: a.isRequired,
            options: a.options as Prisma.InputJsonValue | undefined,
            validation: a.validation as Prisma.InputJsonValue | undefined,
            helpText: a.helpText,
            displayOrder: a.displayOrder,
          })),
        });
      }

      return created;
    });

    agentSessions.delete(sessionId);
    res.json({ productId: product.id, redirectUrl: "/admin/products/" + product.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not create the product." });
  }
});

// ============================================================================
// CUSTOMER PORTAL
// ============================================================================

/** Next sequential policy number for a tenant, following the "POL-100001" scheme used by prisma/seed.ts. */
async function nextPolicyNumber(tenantId: string): Promise<string> {
  const last = await prisma.policy.findFirst({
    where: { tenantId, policyNumber: { startsWith: "POL-" } },
    orderBy: { policyNumber: "desc" },
  });
  const lastNum = last ? parseInt(last.policyNumber.replace("POL-", ""), 10) || 100000 : 100000;
  for (let i = 1; i <= 5; i++) {
    const candidate = "POL-" + (lastNum + i);
    const exists = await prisma.policy.findUnique({
      where: { tenantId_policyNumber: { tenantId, policyNumber: candidate } },
    });
    if (!exists) return candidate;
  }
  return "POL-" + (lastNum + (Date.now() % 1000));
}

/** AttributeDefinitions (tenant-wide + product-specific) that apply to a product, split by entity type. */
async function loadEnrolmentFieldDefs(tenantId: string, productId: string) {
  const definitions = await prisma.attributeDefinition.findMany({
    where: {
      tenantId,
      isActive: true,
      entityType: { in: ["POLICY", "PARTY"] },
      OR: [{ productId }, { productId: null }],
    },
    orderBy: { displayOrder: "asc" },
  });
  return {
    policyFieldDefs: definitions.filter((d) => d.entityType === "POLICY") as unknown as AttributeDefinitionLike[],
    partyFieldDefs: definitions.filter((d) => d.entityType === "PARTY") as unknown as AttributeDefinitionLike[],
  };
}

// Product catalog -- one card per product available to enrol in.
app.get("/portal", async (_req, res, next) => {
  try {
    const products = await prisma.product.findMany({
      where: { status: "ACTIVE" },
      include: { lineOfBusiness: true, coverageDefinitions: true },
      orderBy: { name: "asc" },
    });
    res.render("portal/catalog", { products });
  } catch (err) {
    next(err);
  }
});

app.get("/portal/lookup", (_req, res) => {
  res.render("portal/lookup", { error: null });
});

// Enrolment form for a single product, selected from a catalog card.
app.get("/portal/enrol/:productId", async (req, res, next) => {
  try {
    const product = await prisma.product.findFirst({
      where: { id: req.params.productId, status: "ACTIVE" },
      include: { lineOfBusiness: true, coverageDefinitions: true },
    });
    if (!product) {
      res.status(404).send("That product could not be found, or is no longer available.");
      return;
    }

    const { policyFieldDefs, partyFieldDefs } = await loadEnrolmentFieldDefs(product.tenantId, product.id);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);

    res.render("portal/enrol", {
      product,
      policyFieldDefs,
      partyFieldDefs,
      values: { effectiveDate: tomorrow.toISOString().slice(0, 10), billingFrequency: "ANNUAL" },
      policyFieldValues: {},
      partyFieldValues: {},
      errors: [],
    });
  } catch (err) {
    next(err);
  }
});

// Submit an enrolment: creates the applicant (Party), their address, and a
// new Policy in QUOTED status, ready for the back office to review/activate.
app.post("/portal/enrol/:productId", async (req, res, next) => {
  try {
    const product = await prisma.product.findFirst({
      where: { id: req.params.productId, status: "ACTIVE" },
      include: { lineOfBusiness: true, coverageDefinitions: true, tenant: true },
    });
    if (!product) {
      res.status(404).send("That product could not be found, or is no longer available.");
      return;
    }

    const { policyFieldDefs, partyFieldDefs } = await loadEnrolmentFieldDefs(product.tenantId, product.id);

    const errors: FieldError[] = [];
    const firstName = String(req.body.firstName ?? "").trim();
    const lastName = String(req.body.lastName ?? "").trim();
    const dateOfBirth = String(req.body.dateOfBirth ?? "").trim();
    const gender = String(req.body.gender ?? "").trim();
    const email = String(req.body.email ?? "").trim();
    const phone = String(req.body.phone ?? "").trim();
    const addressLine1 = String(req.body.addressLine1 ?? "").trim();
    const addressCity = String(req.body.addressCity ?? "").trim();
    const addressPostalCode = String(req.body.addressPostalCode ?? "").trim();
    const addressCountry = String(req.body.addressCountry ?? "").trim();
    const effectiveDate = String(req.body.effectiveDate ?? "").trim();
    const billingFrequency = String(req.body.billingFrequency ?? "ANNUAL").trim();

    if (!firstName) errors.push({ key: "firstName", message: "First name is required." });
    if (!lastName) errors.push({ key: "lastName", message: "Last name is required." });
    if (!dateOfBirth || Number.isNaN(Date.parse(dateOfBirth))) {
      errors.push({ key: "dateOfBirth", message: "A valid date of birth is required." });
    }
    if (!email) errors.push({ key: "email", message: "Email is required." });
    if (!addressLine1) errors.push({ key: "addressLine1", message: "Address line 1 is required." });
    if (!addressCountry) errors.push({ key: "addressCountry", message: "Country is required." });
    if (!effectiveDate || Number.isNaN(Date.parse(effectiveDate))) {
      errors.push({ key: "effectiveDate", message: "A valid cover start date is required." });
    }
    if (!BILLING_FREQUENCIES.includes(billingFrequency as BillingFrequencyValue)) {
      errors.push({ key: "billingFrequency", message: "Please choose a payment frequency." });
    }

    const rawPolicyFields = (req.body.policyFields ?? {}) as Record<string, string>;
    const rawPartyFields = (req.body.partyFields ?? {}) as Record<string, string>;

    const coercedPolicyFields: Record<string, unknown> = {};
    for (const def of policyFieldDefs) {
      const v = coerceFormValue(def.dataType, rawPolicyFields[def.key]);
      if (v !== undefined) coercedPolicyFields[def.key] = v;
    }
    const coercedPartyFields: Record<string, unknown> = {};
    for (const def of partyFieldDefs) {
      const v = coerceFormValue(def.dataType, rawPartyFields[def.key]);
      if (v !== undefined) coercedPartyFields[def.key] = v;
    }

    const policyValidation = validateCustomFields(policyFieldDefs, coercedPolicyFields);
    const partyValidation = validateCustomFields(partyFieldDefs, coercedPartyFields);
    errors.push(...policyValidation.errors, ...partyValidation.errors);

    const effectiveDateValue = new Date(effectiveDate);

    // Price the application with the product's calculation rules. Only run
    // once the form itself is valid, so formulas see clean, typed values.
    let quote: ReturnType<typeof quoteEnrolment> | null = null;
    if (errors.length === 0) {
      const rules = await prisma.calculationRule.findMany({
        where: { productId: product.id, isActive: true },
        orderBy: { displayOrder: "asc" },
      });
      quote = quoteEnrolment({
        rules,
        coverageDefinitions: product.coverageDefinitions,
        policyFields: policyValidation.values,
        partyFields: partyValidation.values,
        dateOfBirth,
        billingFrequency: billingFrequency as BillingFrequencyValue,
        effectiveDate: effectiveDateValue,
      });
      if (quote.calculation.errors.length > 0) {
        console.warn("Calculation rule errors for product " + product.code + ":", quote.calculation.errors);
      }
      if (!quote.calculation.eligible) {
        quote.calculation.eligibilityMessages.forEach((message) => errors.push({ key: "eligibility", message }));
      }
    }

    if (errors.length > 0) {
      res.status(400).render("portal/enrol", {
        product,
        policyFieldDefs,
        partyFieldDefs,
        values: {
          firstName, lastName, dateOfBirth, gender, email, phone,
          addressLine1, addressCity, addressPostalCode, addressCountry,
          effectiveDate, billingFrequency,
        },
        policyFieldValues: rawPolicyFields,
        partyFieldValues: rawPartyFields,
        errors,
      });
      return;
    }

    const expirationDate = new Date(effectiveDateValue);
    expirationDate.setFullYear(expirationDate.getFullYear() + 1);
    const priced = quote!;
    const currency = ((product.tenant.settings as Record<string, unknown>)?.defaultCurrency as string | undefined) ?? "USD";
    const policyNumber = await nextPolicyNumber(product.tenantId);

    const policy = await prisma.$transaction(async (tx) => {
      const party = await tx.party.create({
        data: {
          tenantId: product.tenantId,
          partyType: "INDIVIDUAL",
          firstName,
          lastName,
          dateOfBirth: new Date(dateOfBirth),
          gender: gender || null,
          email,
          phone: phone || null,
          customFields: partyValidation.values as Prisma.InputJsonValue,
          addresses: {
            create: {
              type: "RESIDENTIAL",
              line1: addressLine1,
              city: addressCity || null,
              postalCode: addressPostalCode || null,
              country: addressCountry,
              isPrimary: true,
            },
          },
        },
      });

      return tx.policy.create({
        data: {
          tenantId: product.tenantId,
          productId: product.id,
          policyNumber,
          status: "QUOTED",
          effectiveDate: effectiveDateValue,
          expirationDate,
          currency,
          billingFrequency: billingFrequency as BillingFrequencyValue,
          totalPremium: priced.totalPremium,
          customFields: { ...policyValidation.values, ...priced.derivedFields } as Prisma.InputJsonValue,
          parties: {
            create: [
              { partyId: party.id, role: "POLICYHOLDER", isPrimary: true },
              { partyId: party.id, role: "INSURED", isPrimary: true },
            ],
          },
          coverages: {
            create: priced.coverages.map((c) => ({
              coverageDefinitionId: c.coverageDefinitionId,
              limit: c.limit as Prisma.Decimal | null,
              deductible: c.deductible as Prisma.Decimal | null,
              premium: c.premium,
              effectiveDate: effectiveDateValue,
              expirationDate,
            })),
          },
          installments: {
            create: priced.instalments.map((i) => ({
              installmentNumber: i.installmentNumber,
              dueDate: i.dueDate,
              amount: i.amount,
            })),
          },
        },
        include: {
          coverages: { include: { coverageDefinition: true } },
          installments: { orderBy: { installmentNumber: "asc" } },
        },
      });
    });

    res.render("portal/enrol-confirmation", {
      policy,
      product,
      premiumBreakdown: priced.totalPremium !== null ? priced.calculation.premiumBreakdown : [],
      needsManualPricing: priced.needsManualPricing,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/portal/lookup", async (req, res, next) => {
  try {
    const policyNumber = String(req.body.policyNumber ?? "").trim();
    const lastName = String(req.body.lastName ?? "").trim();

    if (!policyNumber || !lastName) {
      res.render("portal/lookup", { error: "Please enter both your policy number and last name." });
      return;
    }

    const policy = await prisma.policy.findFirst({
      where: {
        policyNumber,
        parties: {
          some: {
            role: "POLICYHOLDER",
            party: { lastName: { equals: lastName, mode: "insensitive" } },
          },
        },
      },
      include: {
        product: true,
        coverages: { include: { coverageDefinition: true } },
        parties: { include: { party: true } },
        installments: { orderBy: { installmentNumber: "asc" } },
      },
    });

    if (!policy) {
      res.render("portal/lookup", { error: "No policy found matching those details." });
      return;
    }

    res.render("portal/result", { policy });
  } catch (err) {
    next(err);
  }
});

// ============================================================================

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).send("Something went wrong. Check the server console for details.");
});

app.listen(PORT, () => {
  console.log("Insurance platform is running:");
  console.log("  Back office: http://localhost:" + PORT + "/admin");
  console.log("  Portal:      http://localhost:" + PORT + "/portal");
  console.log("Press Ctrl+C in this window to stop the server.");
});
