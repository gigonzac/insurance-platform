/**
 * Product Configuration: create, copy, modify (date-versioned) and terminate
 * products. Implements Jira epic MFSD-1 "Product Creation":
 *
 *   MFSD-2  Create a product        createProduct()   (+ copy: productToFormInput())
 *   MFSD-3  Modify a product        updateProduct()   (+ activateProduct() closes the previous version)
 *   MFSD-4  Terminate a product     terminateProduct()
 *
 * Versioning by date
 * ------------------
 * A product is identified by its `code`. Each change to a live product creates
 * a new row (version N+1) with its own `effectiveFrom`. When that version is
 * activated, the previous version's `effectiveTo` is set to the new
 * `effectiveFrom`, so the versions of one code form back-to-back,
 * non-overlapping date ranges [effectiveFrom, effectiveTo). The state of a
 * product on any date is the ACTIVE version whose range contains that date:
 * see productVersionAt(). A null effectiveFrom means "since always" and a
 * null effectiveTo means "until further notice".
 *
 * Policies keep pointing at the version they were sold on, so changing or
 * terminating a product never alters an existing policy.
 */
import { AttributeDataType, Prisma, PrismaClient, Product } from "@prisma/client";
import { prisma as sharedPrisma } from "./prisma";

type Db = PrismaClient;

export const EDITABLE_DATA_TYPES: AttributeDataType[] = ["STRING", "NUMBER", "BOOLEAN", "DATE", "ENUM", "MONEY"];
export const EDITABLE_ENTITY_TYPES = ["POLICY", "PARTY"] as const;
export type EditableEntityType = (typeof EDITABLE_ENTITY_TYPES)[number];

export interface CoverageInput {
  code: string;
  name: string;
  description: string | null;
  category: string | null;
  isRequired: boolean;
  sumInsuredApplies: boolean;
  defaultLimit: number | null;
  defaultDeductible: number | null;
}

export interface AttributeInput {
  entityType: EditableEntityType;
  key: string;
  label: string;
  dataType: AttributeDataType;
  isRequired: boolean;
  /** ENUM choices, as entered: one value per item. */
  options: string[];
  helpText: string | null;
}

export interface ProductInput {
  code: string;
  name: string;
  description: string | null;
  lineOfBusinessCode: string;
  lineOfBusinessName: string;
  /** Date-only, UTC midnight. */
  effectiveFrom: Date;
  coverages: CoverageInput[];
  attributes: AttributeInput[];
  /** Set when the form was started from "Copy": calculation rules are copied from it. */
  copiedFromId: string | null;
}

export class ProductRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductRuleError";
  }
}

// ----------------------------------------------------------------------------
// Dates
// ----------------------------------------------------------------------------

export function startOfDayUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Parses "YYYY-MM-DD" into a UTC-midnight Date, or null if it isn't a real date. */
export function parseDateOnly(value: unknown): Date | null {
  const s = String(value ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return null;
  }
  return d;
}

export function formatDateOnly(d: Date | null | undefined): string {
  return d ? d.toISOString().slice(0, 10) : "";
}

// ----------------------------------------------------------------------------
// Effective-date logic (pure)
// ----------------------------------------------------------------------------

type DatedVersion = Pick<Product, "status" | "version" | "effectiveFrom" | "effectiveTo">;

/**
 * True when a version is in force on `date` (range is [from, to)). ACTIVE
 * versions count, and so do RETIRED ones that carry an end date (terminated
 * products), so their history can still be read by date.
 */
export function isInForceOn(p: DatedVersion, date: Date): boolean {
  if (p.status === "DRAFT") return false;
  if (p.status === "RETIRED" && !p.effectiveTo) return false;
  const day = startOfDayUtc(date).getTime();
  if (p.effectiveFrom && startOfDayUtc(p.effectiveFrom).getTime() > day) return false;
  if (p.effectiveTo && startOfDayUtc(p.effectiveTo).getTime() <= day) return false;
  return true;
}

/** Of several versions of one product code, the one in force on `date` (highest version wins a tie). */
export function pickVersionAt<T extends DatedVersion>(versions: T[], date: Date): T | null {
  const candidates = versions.filter((v) => isInForceOn(v, date)).sort((a, b) => b.version - a.version);
  return candidates[0] ?? null;
}

export type Availability = "DRAFT" | "SCHEDULED" | "IN_FORCE" | "SUPERSEDED" | "TERMINATED" | "RETIRED";

/**
 * Human status of one version on `date`:
 *  SCHEDULED  active, but starts later         IN_FORCE    active and on sale
 *  SUPERSEDED a later version replaced it      TERMINATED  ended and no later version
 */
export function availabilityOn(p: DatedVersion, date: Date, hasLaterActiveVersion: boolean): Availability {
  if (p.status === "DRAFT") return "DRAFT";
  if (p.status === "RETIRED") return p.effectiveTo && !hasLaterActiveVersion ? "TERMINATED" : "RETIRED";
  const day = startOfDayUtc(date).getTime();
  if (p.effectiveFrom && startOfDayUtc(p.effectiveFrom).getTime() > day) return "SCHEDULED";
  if (p.effectiveTo && startOfDayUtc(p.effectiveTo).getTime() <= day) {
    return hasLaterActiveVersion ? "SUPERSEDED" : "TERMINATED";
  }
  return "IN_FORCE";
}

// ----------------------------------------------------------------------------
// Form parsing and validation (pure)
// ----------------------------------------------------------------------------

const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

function str(v: unknown): string {
  return String(v ?? "").trim();
}
function optStr(v: unknown): string | null {
  const s = str(v);
  return s === "" ? null : s;
}
function bool(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(bool);
  return v === true || v === "on" || v === "true" || v === "1";
}
/** express.urlencoded turns rows[0][x] into an array, or into an object past 20 rows: accept both. */
function rows(v: unknown): Record<string, unknown>[] {
  if (!v || typeof v !== "object") return [];
  const list = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
  return list.filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
}
function optMoney(v: unknown, label: string, errors: string[]): number | null {
  const s = str(v);
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) {
    errors.push(`${label} must be a positive number.`);
    return null;
  }
  return Math.round(n * 100) / 100;
}

/**
 * Validates the back-office product form. Returns the cleaned input and a list
 * of human-readable errors (empty when valid). Blank coverage/question rows are ignored.
 */
export function parseProductForm(body: Record<string, unknown>): { input: ProductInput; errors: string[] } {
  const errors: string[] = [];

  const code = str(body.code).toUpperCase();
  const name = str(body.name);
  const lineOfBusinessCode = str(body.lineOfBusinessCode).toUpperCase();
  const lineOfBusinessName = str(body.lineOfBusinessName) || lineOfBusinessCode;
  const effectiveFrom = parseDateOnly(body.effectiveFrom);

  if (!CODE_RE.test(code)) {
    errors.push("Product code must start with a letter and use only capital letters, digits and _ (2 to 40 characters).");
  }
  if (name === "") errors.push("Product name is required.");
  if (name.length > 120) errors.push("Product name must be 120 characters or fewer.");
  if (!CODE_RE.test(lineOfBusinessCode)) errors.push("Choose a line of business (or enter a new code such as LIFE).");
  if (!effectiveFrom) errors.push("Effective from must be a valid date (YYYY-MM-DD).");

  const coverages: CoverageInput[] = [];
  rows(body.coverages).forEach((r, i) => {
    const cCode = str(r.code).toUpperCase();
    const cName = str(r.name);
    if (cCode === "" && cName === "") return; // blank row
    const n = i + 1;
    if (!CODE_RE.test(cCode)) errors.push(`Coverage ${n}: code must use capital letters, digits and _.`);
    if (cName === "") errors.push(`Coverage ${n}: name is required.`);
    coverages.push({
      code: cCode,
      name: cName,
      description: optStr(r.description),
      category: optStr(r.category),
      isRequired: bool(r.isRequired),
      sumInsuredApplies: bool(r.sumInsuredApplies),
      defaultLimit: optMoney(r.defaultLimit, `Coverage ${n}: default limit`, errors),
      defaultDeductible: optMoney(r.defaultDeductible, `Coverage ${n}: default deductible`, errors),
    });
  });
  if (coverages.length === 0) errors.push("Add at least one coverage.");
  const dupCov = duplicates(coverages.map((c) => c.code));
  if (dupCov.length) errors.push(`Coverage codes must be unique (duplicated: ${dupCov.join(", ")}).`);

  const attributes: AttributeInput[] = [];
  rows(body.attributes).forEach((r, i) => {
    const key = str(r.key).toLowerCase();
    const label = str(r.label);
    if (key === "" && label === "") return;
    const n = i + 1;
    const entityType = str(r.entityType).toUpperCase() as EditableEntityType;
    const dataType = str(r.dataType).toUpperCase() as AttributeDataType;
    if (!KEY_RE.test(key)) errors.push(`Question ${n}: key must be lower case letters, digits and _ (e.g. sum_assured).`);
    if (label === "") errors.push(`Question ${n}: label is required.`);
    if (!EDITABLE_ENTITY_TYPES.includes(entityType)) errors.push(`Question ${n}: choose whether it is about the policy or the applicant.`);
    if (!EDITABLE_DATA_TYPES.includes(dataType)) errors.push(`Question ${n}: choose a valid answer type.`);
    const options = str(r.options)
      .split(/[,\n]/)
      .map((o) => o.trim())
      .filter(Boolean);
    if (dataType === "ENUM" && options.length < 2) errors.push(`Question ${n}: a choice list needs at least 2 options, separated by commas.`);
    attributes.push({ entityType, key, label, dataType, isRequired: bool(r.isRequired), options, helpText: optStr(r.helpText) });
  });
  for (const et of EDITABLE_ENTITY_TYPES) {
    const dup = duplicates(attributes.filter((a) => a.entityType === et).map((a) => a.key));
    if (dup.length) errors.push(`Question keys must be unique (duplicated: ${dup.join(", ")}).`);
  }

  return {
    input: {
      code,
      name,
      description: optStr(body.description),
      lineOfBusinessCode,
      lineOfBusinessName,
      effectiveFrom: effectiveFrom ?? startOfDayUtc(new Date()),
      coverages,
      attributes,
      copiedFromId: optStr(body.copiedFromId),
    },
    errors,
  };
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

// ----------------------------------------------------------------------------
// Reading
// ----------------------------------------------------------------------------

const fullInclude = {
  lineOfBusiness: true,
  coverageDefinitions: { orderBy: { code: "asc" } },
  attributeDefinitions: { orderBy: [{ entityType: "asc" }, { displayOrder: "asc" }] },
  calculationRules: { orderBy: { displayOrder: "asc" } },
  _count: { select: { policies: true } },
} satisfies Prisma.ProductInclude;
export type FullProduct = Prisma.ProductGetPayload<{ include: typeof fullInclude }>;

export async function getProduct(id: string, db: Db = sharedPrisma): Promise<FullProduct | null> {
  return db.product.findUnique({ where: { id }, include: fullInclude });
}

export async function listVersions(tenantId: string, code: string, db: Db = sharedPrisma) {
  return db.product.findMany({
    where: { tenantId, code },
    include: { _count: { select: { policies: true } } },
    orderBy: { version: "desc" },
  });
}

/** The product `code` as it was (or will be) on `date`: the ACTIVE version in force then. */
export async function productVersionAt(tenantId: string, code: string, date: Date, db: Db = sharedPrisma): Promise<FullProduct | null> {
  const versions = await db.product.findMany({ where: { tenantId, code, status: { in: ["ACTIVE", "RETIRED"] } } });
  const hit = pickVersionAt(versions, date);
  return hit ? getProduct(hit.id, db) : null;
}

/** Every product on sale on `date` (one version per code). Used by the member portal. */
export async function productsOnSale(date: Date, db: Db = sharedPrisma) {
  const active = await db.product.findMany({
    where: { status: "ACTIVE" },
    include: { lineOfBusiness: true, coverageDefinitions: true },
    orderBy: { name: "asc" },
  });
  const byCode = new Map<string, typeof active>();
  for (const p of active) {
    const k = p.tenantId + "|" + p.code;
    byCode.set(k, [...(byCode.get(k) ?? []), p]);
  }
  const out: typeof active = [];
  for (const versions of byCode.values()) {
    const v = pickVersionAt(versions, date);
    if (v) out.push(v);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Pre-fills the product form from an existing product (used by Edit and Copy). */
export function productToFormInput(p: FullProduct): ProductInput {
  return {
    code: p.code,
    name: p.name,
    description: p.description,
    lineOfBusinessCode: p.lineOfBusiness.code,
    lineOfBusinessName: p.lineOfBusiness.name,
    effectiveFrom: p.effectiveFrom ?? startOfDayUtc(new Date()),
    coverages: p.coverageDefinitions.map((c) => ({
      code: c.code,
      name: c.name,
      description: c.description,
      category: c.category,
      isRequired: c.isRequired,
      sumInsuredApplies: c.sumInsuredApplies,
      defaultLimit: c.defaultLimit === null ? null : Number(c.defaultLimit),
      defaultDeductible: c.defaultDeductible === null ? null : Number(c.defaultDeductible),
    })),
    attributes: p.attributeDefinitions
      .filter((a) => a.entityType === "POLICY" || a.entityType === "PARTY")
      .map((a) => ({
        entityType: a.entityType as EditableEntityType,
        key: a.key,
        label: a.label,
        dataType: a.dataType,
        isRequired: a.isRequired,
        options: Array.isArray(a.options)
          ? (a.options as unknown[]).map((o) => (o && typeof o === "object" ? String((o as { value?: unknown }).value ?? "") : String(o)))
          : [],
        helpText: a.helpText,
      })),
    copiedFromId: null,
  };
}

// ----------------------------------------------------------------------------
// Writing
// ----------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

async function writeChildren(tx: Tx, tenantId: string, productId: string, input: ProductInput) {
  await tx.coverageDefinition.createMany({
    data: input.coverages.map((c) => ({
      productId,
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
  const order: Record<string, number> = {};
  if (input.attributes.length > 0) {
    await tx.attributeDefinition.createMany({
      data: input.attributes.map((a) => ({
        tenantId,
        productId,
        entityType: a.entityType,
        key: a.key,
        label: a.label,
        dataType: a.dataType,
        isRequired: a.isRequired,
        options: a.dataType === "ENUM" ? (a.options.map((o) => ({ value: o, label: o })) as Prisma.InputJsonValue) : undefined,
        helpText: a.helpText,
        displayOrder: (order[a.entityType] = (order[a.entityType] ?? -1) + 1),
      })),
    });
  }
}

async function copyCalculationRules(tx: Tx, fromProductId: string, toProductId: string) {
  const rules = await tx.calculationRule.findMany({ where: { productId: fromProductId } });
  if (rules.length === 0) return;
  await tx.calculationRule.createMany({
    data: rules.map(({ id: _id, productId: _p, createdAt: _c, updatedAt: _u, ...r }) => ({ ...r, productId: toProductId })),
  });
}

async function upsertLineOfBusiness(tx: Tx, tenantId: string, input: ProductInput) {
  return tx.lineOfBusiness.upsert({
    where: { tenantId_code: { tenantId, code: input.lineOfBusinessCode } },
    update: {},
    create: { tenantId, code: input.lineOfBusinessCode, name: input.lineOfBusinessName },
  });
}

/**
 * MFSD-2: create a brand-new product (version 1, DRAFT). If the form was
 * started from "Copy", the source product's calculation rules are copied too.
 */
export async function createProduct(tenantId: string, input: ProductInput, db: Db = sharedPrisma): Promise<Product> {
  const taken = await db.product.findFirst({ where: { tenantId, code: input.code } });
  if (taken) {
    throw new ProductRuleError(`A product with code ${input.code} already exists. Choose another code, or modify that product instead.`);
  }
  return db.$transaction(async (tx) => {
    const lob = await upsertLineOfBusiness(tx, tenantId, input);
    const created = await tx.product.create({
      data: {
        tenantId,
        lineOfBusinessId: lob.id,
        code: input.code,
        name: input.name,
        description: input.description,
        status: "DRAFT",
        version: 1,
        effectiveFrom: input.effectiveFrom,
        config: { createdVia: input.copiedFromId ? "copy" : "back-office", copiedFromId: input.copiedFromId } as Prisma.InputJsonValue,
      },
    });
    await writeChildren(tx, tenantId, created.id, input);
    if (input.copiedFromId) await copyCalculationRules(tx, input.copiedFromId, created.id);
    return created;
  });
}

export interface UpdateResult {
  product: Product;
  /** true when a new version was created, false when a draft was edited in place. */
  newVersion: boolean;
}

/**
 * MFSD-3: modify a product.
 *  - A DRAFT that nothing has been sold on is edited in place.
 *  - An ACTIVE product is never changed: a new DRAFT version (N+1) is created
 *    with the changes and its own effective date. The current version stays
 *    on sale until the new one is activated (see activateProduct()).
 *  - Only the latest version can be modified; RETIRED products cannot.
 */
export async function updateProduct(id: string, input: ProductInput, today: Date = new Date(), db: Db = sharedPrisma): Promise<UpdateResult> {
  const current = await getProduct(id, db);
  if (!current) throw new ProductRuleError("Product not found.");
  if (input.code !== current.code) throw new ProductRuleError("The product code cannot be changed. Use Copy to start a new product.");
  if (current.status === "RETIRED") throw new ProductRuleError("A retired product cannot be modified. Use Copy to start a new product from it.");

  const latest = await db.product.findFirst({ where: { tenantId: current.tenantId, code: current.code }, orderBy: { version: "desc" } });
  if (latest && latest.id !== current.id) {
    throw new ProductRuleError(`Only the latest version can be modified. Open version ${latest.version} instead.`);
  }
  if (current.status === "ACTIVE" && current.effectiveTo) {
    throw new ProductRuleError("This product has been terminated and cannot be modified. Use Copy to start a new product from it.");
  }

  if (current.status === "DRAFT" && current._count.policies === 0) {
    const product = await db.$transaction(async (tx) => {
      const lob = await upsertLineOfBusiness(tx, current.tenantId, input);
      await tx.coverageDefinition.deleteMany({ where: { productId: id } });
      await tx.attributeDefinition.deleteMany({ where: { productId: id, entityType: { in: ["POLICY", "PARTY"] } } });
      await writeChildren(tx, current.tenantId, id, input);
      return tx.product.update({
        where: { id },
        data: { name: input.name, description: input.description, lineOfBusinessId: lob.id, effectiveFrom: input.effectiveFrom },
      });
    });
    return { product, newVersion: false };
  }

  // ACTIVE: create a new version from the requested date.
  const day = startOfDayUtc(today);
  if (input.effectiveFrom.getTime() < day.getTime()) {
    throw new ProductRuleError("Changes to a live product cannot be back-dated: choose today or a later date.");
  }
  if (current.effectiveFrom && input.effectiveFrom.getTime() <= startOfDayUtc(current.effectiveFrom).getTime()) {
    throw new ProductRuleError(
      `The new version must start after the current version's start date (${formatDateOnly(current.effectiveFrom)}).`,
    );
  }

  const product = await db.$transaction(async (tx) => {
    const lob = await upsertLineOfBusiness(tx, current.tenantId, input);
    const created = await tx.product.create({
      data: {
        tenantId: current.tenantId,
        lineOfBusinessId: lob.id,
        code: current.code,
        name: input.name,
        description: input.description,
        status: "DRAFT",
        version: current.version + 1,
        effectiveFrom: input.effectiveFrom,
        config: { ...((current.config as object) ?? {}), previousVersionId: current.id } as Prisma.InputJsonValue,
      },
    });
    await writeChildren(tx, current.tenantId, created.id, input);
    await copyCalculationRules(tx, current.id, created.id);
    return created;
  });
  return { product, newVersion: true };
}

/**
 * Puts a DRAFT version live. If an earlier ACTIVE version of the same code is
 * open-ended (or ends later), it is closed the day the new version starts.
 */
export async function activateProduct(id: string, today: Date = new Date(), db: Db = sharedPrisma): Promise<Product> {
  const p = await db.product.findUnique({ where: { id } });
  if (!p) throw new ProductRuleError("Product not found.");
  if (p.status !== "DRAFT") throw new ProductRuleError("Only a draft can be activated.");
  const from = p.effectiveFrom ?? startOfDayUtc(today);

  const previous = await db.product.findFirst({
    where: { tenantId: p.tenantId, code: p.code, status: "ACTIVE", version: { lt: p.version } },
    orderBy: { version: "desc" },
  });
  if (previous?.effectiveFrom && from.getTime() <= startOfDayUtc(previous.effectiveFrom).getTime()) {
    throw new ProductRuleError(
      `This version must start after version ${previous.version} (which starts ${formatDateOnly(previous.effectiveFrom)}). Edit its effective date first.`,
    );
  }

  return db.$transaction(async (tx) => {
    if (previous && (!previous.effectiveTo || previous.effectiveTo.getTime() > from.getTime())) {
      await tx.product.update({ where: { id: previous.id }, data: { effectiveTo: from } });
    }
    return tx.product.update({ where: { id }, data: { status: "ACTIVE", effectiveFrom: from } });
  });
}

/**
 * MFSD-4: terminate a product from a date. From that date it can no longer be
 * subscribed (it disappears from the portal); policies already sold on it are
 * unaffected. A termination dated today or earlier also marks it RETIRED.
 */
export async function terminateProduct(id: string, terminationDate: Date, today: Date = new Date(), db: Db = sharedPrisma): Promise<Product> {
  const p = await db.product.findUnique({ where: { id } });
  if (!p) throw new ProductRuleError("Product not found.");
  if (p.status !== "ACTIVE") throw new ProductRuleError("Only an active product can be terminated. A draft can be discarded instead.");

  const newerDraft = await db.product.findFirst({ where: { tenantId: p.tenantId, code: p.code, version: { gt: p.version } } });
  if (newerDraft) {
    throw new ProductRuleError(
      `Version ${newerDraft.version} of this product exists. Terminate the latest version, or discard the pending draft first.`,
    );
  }
  const date = startOfDayUtc(terminationDate);
  const day = startOfDayUtc(today);
  if (date.getTime() < day.getTime()) throw new ProductRuleError("The termination date cannot be in the past.");
  if (p.effectiveFrom && date.getTime() <= startOfDayUtc(p.effectiveFrom).getTime()) {
    throw new ProductRuleError(`The termination date must be after the product's start date (${formatDateOnly(p.effectiveFrom)}).`);
  }

  return db.product.update({
    where: { id },
    data: {
      effectiveTo: date,
      status: date.getTime() <= day.getTime() ? "RETIRED" : "ACTIVE",
    },
  });
}

/** Deletes a DRAFT nothing has been sold on (e.g. an unwanted pending change). */
export async function discardDraft(id: string, db: Db = sharedPrisma): Promise<void> {
  const p = await db.product.findUnique({ where: { id }, include: { _count: { select: { policies: true } } } });
  if (!p) throw new ProductRuleError("Product not found.");
  if (p.status !== "DRAFT" || p._count.policies > 0) throw new ProductRuleError("Only a draft with no policies can be discarded.");
  await db.product.delete({ where: { id } });
}
