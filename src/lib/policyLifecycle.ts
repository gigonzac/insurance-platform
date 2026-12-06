/**
 * Policy Management lifecycle actions: bind, issue, cancel, amend, renew.
 *
 * Works entirely with the existing schema (Policy, Coverage, Endorsement,
 * Installment). No migration is needed.
 *
 * Lifecycle used (first version):
 *
 *   DRAFT / QUOTED --bind--> ACTIVE --issue--> ACTIVE (issueDate set)
 *   ACTIVE --amend--> ACTIVE (new APPLIED Endorsement)
 *   ACTIVE --cancel--> CANCELLED (CANCELLATION Endorsement with return premium)
 *   ACTIVE / EXPIRED --renew--> new QUOTED policy (renewedFromId = old)
 *   binding that renewal --> old policy becomes RENEWED
 *
 * Lines marked "GUESS:" are business-rule assumptions that the insurer
 * should confirm.
 */
import { Prisma, Policy, PolicyStatus, BillingFrequency } from "@prisma/client";
import { prisma } from "./prisma";
import { validateCustomFields, AttributeDefinitionLike } from "./customFields";

export class LifecycleError extends Error {}

export type LifecycleAction = "bind" | "issue" | "cancel" | "amend" | "renew";

type Tx = Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60 * 1000;

function money(n: number): Prisma.Decimal {
  return new Prisma.Decimal(n.toFixed(2));
}

function toNumber(d: Prisma.Decimal | null | undefined): number {
  return d == null ? 0 : Number(d);
}

function startOfDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function addMonths(d: Date, months: number): Date {
  const out = new Date(d);
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}

/** Number of installments per term for each billing frequency. */
const INSTALLMENTS_PER_YEAR: Record<BillingFrequency, number> = {
  SINGLE_PREMIUM: 1,
  ANNUAL: 1,
  SEMI_ANNUAL: 2,
  QUARTERLY: 4,
  MONTHLY: 12,
};

/** Which actions a policy in its current state allows. Used to show/hide buttons. */
export function allowedActions(
  policy: Pick<Policy, "status" | "issueDate">,
  hasOpenRenewal: boolean,
): LifecycleAction[] {
  const actions: LifecycleAction[] = [];
  if (policy.status === "DRAFT" || policy.status === "QUOTED") actions.push("bind");
  if (policy.status === "ACTIVE" && !policy.issueDate) actions.push("issue");
  if (policy.status === "ACTIVE") actions.push("amend", "cancel");
  // GUESS: a policy can be renewed while in force or after it expired, but only once.
  if ((policy.status === "ACTIVE" || policy.status === "EXPIRED") && !hasOpenRenewal) actions.push("renew");
  return actions;
}

async function loadPolicy(tx: Tx, policyId: string) {
  const policy = await tx.policy.findUnique({
    where: { id: policyId },
    include: {
      product: { include: { coverageDefinitions: true } },
      coverages: true,
      installments: { orderBy: { installmentNumber: "asc" } },
      renewals: true,
    },
  });
  if (!policy) throw new LifecycleError("Policy not found.");
  return policy;
}

function requireStatus(policy: Policy, allowed: PolicyStatus[], action: string) {
  if (!allowed.includes(policy.status)) {
    throw new LifecycleError(
      `Cannot ${action} a policy that is ${policy.status}. Allowed from: ${allowed.join(", ")}.`,
    );
  }
}

/**
 * Splits a premium into installments for the term, by billing frequency.
 * The last installment absorbs rounding so the total matches exactly.
 */
export function buildInstallmentSchedule(
  premium: number,
  frequency: BillingFrequency,
  effectiveDate: Date,
): { installmentNumber: number; dueDate: Date; amount: Prisma.Decimal }[] {
  const n = INSTALLMENTS_PER_YEAR[frequency];
  const each = Math.floor((premium / n) * 100) / 100;
  const out = [];
  for (let i = 0; i < n; i++) {
    const amount = i === n - 1 ? premium - each * (n - 1) : each;
    out.push({
      installmentNumber: i + 1,
      // GUESS: first installment due on the cover start date, the rest spaced evenly.
      dueDate: addMonths(effectiveDate, (12 / n) * i),
      amount: money(amount),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// BIND
// ---------------------------------------------------------------------------

export interface BindInput {
  premium: number;
}

/**
 * Bind: the insurer commits to cover. QUOTED/DRAFT -> ACTIVE.
 * - Sets the agreed total premium.
 * - GUESS: if the policy has no coverages yet (portal enrolments create none),
 *   adds every *required* coverage of the product with its default limit/deductible.
 * - GUESS: if no installments exist yet, creates the billing schedule.
 * - If this policy is a renewal, the prior term becomes RENEWED.
 */
export async function bindPolicy(policyId: string, input: BindInput) {
  if (!Number.isFinite(input.premium) || input.premium <= 0) {
    throw new LifecycleError("Enter the agreed total premium (greater than 0) to bind.");
  }
  return prisma.$transaction(async (tx) => {
    const policy = await loadPolicy(tx, policyId);
    requireStatus(policy, ["DRAFT", "QUOTED"], "bind");

    if (policy.coverages.length === 0) {
      const required = policy.product.coverageDefinitions.filter((c) => c.isRequired);
      if (required.length > 0) {
        await tx.coverage.createMany({
          data: required.map((c) => ({
            policyId: policy.id,
            coverageDefinitionId: c.id,
            limit: c.defaultLimit,
            deductible: c.defaultDeductible,
            effectiveDate: policy.effectiveDate,
            expirationDate: policy.expirationDate,
          })),
        });
      }
    }

    // Enrolment may already have created a schedule from the quoted premium. If the
    // bound premium differs and nothing has been paid yet, rebuild it.
    const scheduled = policy.installments.reduce((sum, i) => sum + toNumber(i.amount), 0);
    const billingStarted =
      (await tx.invoice.count({ where: { policyId: policy.id } })) +
        (await tx.payment.count({ where: { policyId: policy.id } })) >
      0;
    const nothingPaid =
      !billingStarted && policy.installments.every((i) => i.status === "SCHEDULED" && i.paidAmount == null);
    if (policy.installments.length > 0 && nothingPaid && Math.abs(scheduled - input.premium) >= 0.01) {
      await tx.installment.deleteMany({ where: { policyId: policy.id } });
      policy.installments = [];
    }

    if (policy.installments.length === 0) {
      await tx.installment.createMany({
        data: buildInstallmentSchedule(input.premium, policy.billingFrequency, policy.effectiveDate).map((i) => ({
          ...i,
          policyId: policy.id,
        })),
      });
    }

    if (policy.renewedFromId) {
      await tx.policy.update({ where: { id: policy.renewedFromId }, data: { status: "RENEWED" } });
    }

    return tx.policy.update({
      where: { id: policy.id },
      data: { status: "ACTIVE", totalPremium: money(input.premium) },
    });
  });
}

// ---------------------------------------------------------------------------
// ISSUE
// ---------------------------------------------------------------------------

/**
 * Issue: policy documents go out to the customer. Stamps issueDate.
 * GUESS: issuing is a separate step after binding, and only for ACTIVE policies.
 * Document generation is not built yet; this only records the date.
 */
export async function issuePolicy(policyId: string) {
  return prisma.$transaction(async (tx) => {
    const policy = await loadPolicy(tx, policyId);
    requireStatus(policy, ["ACTIVE"], "issue");
    if (policy.issueDate) throw new LifecycleError("This policy has already been issued.");
    return tx.policy.update({ where: { id: policy.id }, data: { issueDate: new Date() } });
  });
}

// ---------------------------------------------------------------------------
// CANCEL
// ---------------------------------------------------------------------------

export interface CancelInput {
  cancellationDate: Date;
  reason: string;
}

/**
 * Cancel: ACTIVE -> CANCELLED.
 * - GUESS: return premium is pure pro-rata on unexpired days (no fee, no short-rate).
 *   A cancellation on or before the start date is a "flat" cancel (full return).
 * - GUESS: installments due after the cancellation date that are not paid are set to CANCELLED.
 * - Recorded as an APPLIED Endorsement of type CANCELLATION so it shows in history.
 */
export async function cancelPolicy(policyId: string, input: CancelInput) {
  if (Number.isNaN(input.cancellationDate.getTime())) throw new LifecycleError("Enter a valid cancellation date.");
  if (!input.reason.trim()) throw new LifecycleError("Enter a cancellation reason.");

  return prisma.$transaction(async (tx) => {
    const policy = await loadPolicy(tx, policyId);
    requireStatus(policy, ["ACTIVE"], "cancel");

    const cancelDate = startOfDay(input.cancellationDate);
    const start = startOfDay(policy.effectiveDate);
    const end = startOfDay(policy.expirationDate);
    if (cancelDate > end) throw new LifecycleError("Cancellation date is after the policy expires.");

    const effectiveCancel = cancelDate < start ? start : cancelDate;
    const termDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY_MS));
    const unexpiredDays = Math.round((end.getTime() - effectiveCancel.getTime()) / DAY_MS);
    const premium = toNumber(policy.totalPremium);
    const returnPremium = Math.round(((premium * unexpiredDays) / termDays) * 100) / 100;

    // What is still billed after the cancellation, vs. what the customer owes for
    // the days they were covered. Negative balance = money owed back to the customer.
    const earnedPremium = Math.round((premium - returnPremium) * 100) / 100;
    const stillBilled = policy.installments
      .filter((i) => i.status !== "CANCELLED" && i.status !== "WAIVED" && !(i.dueDate > effectiveCancel && i.status !== "PAID"))
      .reduce((sum, i) => sum + toNumber(i.amount), 0);
    const balance = Math.round((earnedPremium - stillBilled) * 100) / 100;

    await tx.installment.updateMany({
      where: {
        policyId: policy.id,
        dueDate: { gt: effectiveCancel },
        status: { in: ["SCHEDULED", "INVOICED", "OVERDUE"] },
      },
      data: { status: "CANCELLED" },
    });

    const nextNumber = await nextEndorsementNumber(tx, policy.id);
    await tx.endorsement.create({
      data: {
        policyId: policy.id,
        endorsementNumber: nextNumber,
        type: "CANCELLATION",
        status: "APPLIED",
        effectiveDate: effectiveCancel,
        description: input.reason.trim(),
        premiumChange: money(-returnPremium),
        changes: {
          status: { before: policy.status, after: "CANCELLED" },
          returnPremium: { before: null, after: returnPremium },
          basis: { before: null, after: `pro-rata ${unexpiredDays}/${termDays} days` },
          earnedPremium: { before: null, after: earnedPremium },
          billedAfterCancellation: { before: null, after: Math.round(stillBilled * 100) / 100 },
          balanceDue: { before: null, after: balance },
        } as Prisma.InputJsonValue,
      },
    });

    return tx.policy.update({
      where: { id: policy.id },
      data: {
        status: "CANCELLED",
        cancellationDate: effectiveCancel,
        cancellationReason: input.reason.trim(),
      },
    });
  });
}

// ---------------------------------------------------------------------------
// AMEND (mid-term adjustment / endorsement)
// ---------------------------------------------------------------------------

export interface AmendInput {
  type: string;
  effectiveDate: Date;
  description: string;
  premiumChange: number;
  /** New values for policy custom fields, already coerced from the form. */
  customFields: Record<string, unknown>;
  fieldDefs: AttributeDefinitionLike[];
}

/**
 * Amend: records an Endorsement and applies it straight away.
 * - GUESS: no approval step, amendments are APPLIED immediately by back-office staff.
 *   (The schema supports DRAFT -> PENDING_APPROVAL -> APPROVED -> APPLIED if wanted.)
 * - Can change policy custom fields and adjust the premium (+ or -).
 * - GUESS: a premium change is spread evenly over the unpaid installments due on/after
 *   the amendment date; if there are none, a new installment is added on that date.
 */
export async function amendPolicy(policyId: string, input: AmendInput) {
  if (Number.isNaN(input.effectiveDate.getTime())) throw new LifecycleError("Enter a valid amendment date.");
  if (!input.type.trim()) throw new LifecycleError("Choose an amendment type.");
  if (!Number.isFinite(input.premiumChange)) throw new LifecycleError("Premium change must be a number.");

  return prisma.$transaction(async (tx) => {
    const policy = await loadPolicy(tx, policyId);
    requireStatus(policy, ["ACTIVE"], "amend");

    const effDate = startOfDay(input.effectiveDate);
    if (effDate < startOfDay(policy.effectiveDate) || effDate > startOfDay(policy.expirationDate)) {
      throw new LifecycleError("Amendment date must fall within the policy term.");
    }

    const before = (policy.customFields ?? {}) as Record<string, unknown>;
    const merged = { ...before, ...input.customFields };
    const validation = validateCustomFields(input.fieldDefs, merged);
    if (validation.errors.length > 0) {
      throw new LifecycleError(validation.errors.map((e) => e.message).join(" "));
    }

    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const [key, after] of Object.entries(input.customFields)) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after)) changes[key] = { before: before[key] ?? null, after };
    }
    const oldPremium = toNumber(policy.totalPremium);
    const newPremium = Math.round((oldPremium + input.premiumChange) * 100) / 100;
    if (newPremium < 0) throw new LifecycleError("This change would make the total premium negative.");
    if (input.premiumChange !== 0) changes.totalPremium = { before: oldPremium, after: newPremium };

    if (Object.keys(changes).length === 0 && !input.description.trim()) {
      throw new LifecycleError("Nothing to amend: change a field, the premium, or add a description.");
    }

    if (input.premiumChange !== 0) {
      const open = policy.installments.filter(
        (i) => i.dueDate >= effDate && (i.status === "SCHEDULED" || i.status === "INVOICED"),
      );
      if (open.length > 0) {
        const share = Math.floor((input.premiumChange / open.length) * 100) / 100;
        for (let k = 0; k < open.length; k++) {
          const delta = k === open.length - 1 ? input.premiumChange - share * (open.length - 1) : share;
          await tx.installment.update({
            where: { id: open[k].id },
            data: { amount: money(Math.max(0, toNumber(open[k].amount) + delta)) },
          });
        }
      } else {
        const lastNumber = policy.installments.reduce((m, i) => Math.max(m, i.installmentNumber), 0);
        await tx.installment.create({
          data: {
            policyId: policy.id,
            installmentNumber: lastNumber + 1,
            dueDate: effDate,
            amount: money(input.premiumChange),
          },
        });
      }
    }

    const endorsement = await tx.endorsement.create({
      data: {
        policyId: policy.id,
        endorsementNumber: await nextEndorsementNumber(tx, policy.id),
        type: input.type.trim(),
        status: "APPLIED",
        effectiveDate: effDate,
        description: input.description.trim() || null,
        premiumChange: input.premiumChange !== 0 ? money(input.premiumChange) : null,
        changes: changes as Prisma.InputJsonValue,
      },
    });

    await tx.policy.update({
      where: { id: policy.id },
      data: {
        customFields: validation.values as Prisma.InputJsonValue,
        totalPremium: input.premiumChange !== 0 ? money(newPremium) : undefined,
      },
    });

    return endorsement;
  });
}

async function nextEndorsementNumber(tx: Tx, policyId: string): Promise<number> {
  const last = await tx.endorsement.findFirst({
    where: { policyId },
    orderBy: { endorsementNumber: "desc" },
    select: { endorsementNumber: true },
  });
  return (last?.endorsementNumber ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// RENEW
// ---------------------------------------------------------------------------

/**
 * Renew: creates the next term as a new QUOTED policy linked by renewedFromId.
 * - GUESS: the renewal gets a NEW policy number (the schema requires numbers to be
 *   unique per insurer), e.g. POL-100004 renews as POL-100009.
 * - GUESS: same term length, starting the day the old term expires.
 * - GUESS: moves onto the latest ACTIVE version of the same product, if one exists.
 * - Copies parties, coverages, custom fields and billing frequency; the old
 *   premium is proposed and can be changed when the renewal is bound.
 */
export async function renewPolicy(policyId: string, nextPolicyNumber: (tenantId: string) => Promise<string>) {
  const policyNumber = await (async () => {
    const p = await prisma.policy.findUnique({ where: { id: policyId }, select: { tenantId: true } });
    if (!p) throw new LifecycleError("Policy not found.");
    return nextPolicyNumber(p.tenantId);
  })();

  return prisma.$transaction(async (tx) => {
    const policy = await tx.policy.findUnique({
      where: { id: policyId },
      include: {
        product: true,
        parties: true,
        coverages: { include: { coverageDefinition: true } },
        renewals: true,
      },
    });
    if (!policy) throw new LifecycleError("Policy not found.");
    requireStatus(policy, ["ACTIVE", "EXPIRED"], "renew");
    if (policy.renewals.some((r) => r.status !== "CANCELLED")) {
      throw new LifecycleError("This policy already has a renewal.");
    }

    const latestProduct = await tx.product.findFirst({
      where: { tenantId: policy.tenantId, code: policy.product.code, status: "ACTIVE" },
      orderBy: { version: "desc" },
      include: { coverageDefinitions: true },
    });
    const product = latestProduct ?? (await tx.product.findUniqueOrThrow({
      where: { id: policy.productId },
      include: { coverageDefinitions: true },
    }));

    const termMs = policy.expirationDate.getTime() - policy.effectiveDate.getTime();
    const effectiveDate = new Date(policy.expirationDate);
    const expirationDate = new Date(effectiveDate.getTime() + termMs);

    // Map old coverages onto the new product version by coverage code.
    const defByCode = new Map(product.coverageDefinitions.map((d) => [d.code, d]));
    const coverages = policy.coverages
      .filter((c) => c.status === "ACTIVE" && defByCode.has(c.coverageDefinition.code))
      .map((c) => ({
        coverageDefinitionId: defByCode.get(c.coverageDefinition.code)!.id,
        limit: c.limit,
        deductible: c.deductible,
        sumInsured: c.sumInsured,
        premium: c.premium,
        effectiveDate,
        expirationDate,
        customFields: c.customFields as Prisma.InputJsonValue,
      }));

    return tx.policy.create({
      data: {
        tenantId: policy.tenantId,
        productId: product.id,
        policyNumber,
        status: "QUOTED",
        effectiveDate,
        expirationDate,
        currency: policy.currency,
        totalPremium: policy.totalPremium,
        billingFrequency: policy.billingFrequency,
        renewedFromId: policy.id,
        customFields: policy.customFields as Prisma.InputJsonValue,
        parties: {
          create: policy.parties.map((pp) => ({
            partyId: pp.partyId,
            role: pp.role,
            isPrimary: pp.isPrimary,
            allocationPercentage: pp.allocationPercentage,
            customFields: pp.customFields as Prisma.InputJsonValue,
          })),
        },
        coverages: { create: coverages },
      },
    });
  });
}
