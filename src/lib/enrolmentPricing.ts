/**
 * Turns a portal enrolment into priced policy data: premium, coverages and an
 * instalment schedule, using the product's CalculationRule rows and the safe
 * formula engine in calculationEngine.ts.
 *
 * Everything here is pure (no database access) so it can be tested on its own
 * and reused later by the back office (e.g. re-quoting a policy).
 *
 * Assumptions made for this first version (marked "GUESS" below) are listed in
 * README.md under "Premium calculation at enrolment".
 */
import { runCalculations, computeAge, CalculationRuleLike, CalculationRunResult, EvalScope } from "./calculationEngine";

export type BillingFrequencyValue = "SINGLE_PREMIUM" | "ANNUAL" | "SEMI_ANNUAL" | "QUARTERLY" | "MONTHLY";

export const BILLING_FREQUENCIES: readonly BillingFrequencyValue[] = [
  "ANNUAL",
  "SEMI_ANNUAL",
  "QUARTERLY",
  "MONTHLY",
  "SINGLE_PREMIUM",
];

/** Number of instalments per policy year for each billing frequency. */
const INSTALMENTS_PER_YEAR: Record<BillingFrequencyValue, number> = {
  SINGLE_PREMIUM: 1,
  ANNUAL: 1,
  SEMI_ANNUAL: 2,
  QUARTERLY: 4,
  MONTHLY: 12,
};

export interface CoverageDefinitionLike {
  id: string;
  code: string;
  isRequired: boolean;
  defaultLimit: unknown; // Prisma Decimal | null
  defaultDeductible: unknown; // Prisma Decimal | null
}

export interface PlannedCoverage {
  coverageDefinitionId: string;
  limit: unknown;
  deductible: unknown;
  premium: number | null;
}

export interface PlannedInstalment {
  installmentNumber: number;
  dueDate: Date;
  amount: number;
}

export interface EnrolmentQuote {
  calculation: CalculationRunResult;
  /** Annual premium for the policy term, or null when it could not be computed. */
  totalPremium: number | null;
  coverages: PlannedCoverage[];
  instalments: PlannedInstalment[];
  /** DERIVED rule outputs that are safe to store in Policy.customFields. */
  derivedFields: Record<string, string | number | boolean>;
  /** True when the product has rules but they could not produce a premium (missing data or a broken formula). */
  needsManualPricing: boolean;
}

/**
 * Formula scope: every policy and party custom field (scalar values only),
 * plus "age" computed from the applicant's date of birth. Policy fields win
 * if the same key exists on both.
 */
export function buildScope(
  policyFields: Record<string, unknown>,
  partyFields: Record<string, unknown>,
  dateOfBirth: Date | string | null | undefined,
): EvalScope {
  const scope: EvalScope = {};
  for (const source of [partyFields, policyFields]) {
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") scope[k] = v;
    }
  }
  const age = computeAge(dateOfBirth);
  if (age !== undefined) scope.age = age;
  return scope;
}

/** Splits an amount into n parts in whole cents; any rounding remainder goes on the first instalment. */
export function splitIntoInstalments(total: number, count: number): number[] {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / count);
  const remainder = cents - base * count;
  return Array.from({ length: count }, (_, i) => (i === 0 ? base + remainder : base) / 100);
}

function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  // Clamp to the last day of the month (e.g. 31 Jan + 1 month -> 28/29 Feb).
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

/**
 * GUESS: the first instalment is due on the cover start date, the rest at
 * regular intervals across a 12-month term (the portal always writes 1-year
 * policies today).
 */
export function buildInstalmentSchedule(
  totalPremium: number,
  frequency: BillingFrequencyValue,
  effectiveDate: Date,
): PlannedInstalment[] {
  const count = INSTALMENTS_PER_YEAR[frequency] ?? 1;
  const stepMonths = 12 / count;
  return splitIntoInstalments(totalPremium, count).map((amount, i) => ({
    installmentNumber: i + 1,
    dueDate: addMonths(effectiveDate, i * stepMonths),
    amount,
  }));
}

/**
 * GUESS: every coverage the product defines is added to the policy (the
 * portal has no way to pick optional coverages yet), with the product's
 * default limit and deductible. A PREMIUM rule whose key matches a coverage
 * code (case-insensitive) sets that coverage's premium; other coverages show
 * no individual premium, but all PREMIUM rules count toward the total.
 */
export function planCoverages(
  definitions: CoverageDefinitionLike[],
  breakdown: CalculationRunResult["premiumBreakdown"],
): PlannedCoverage[] {
  const byKey = new Map<string, number>();
  for (const b of breakdown) byKey.set(b.key.toLowerCase(), (byKey.get(b.key.toLowerCase()) ?? 0) + b.amount);
  return definitions.map((d) => ({
    coverageDefinitionId: d.id,
    limit: d.defaultLimit ?? null,
    deductible: d.defaultDeductible ?? null,
    premium: byKey.has(d.code.toLowerCase()) ? byKey.get(d.code.toLowerCase())! : null,
  }));
}

export function quoteEnrolment(input: {
  rules: CalculationRuleLike[];
  coverageDefinitions: CoverageDefinitionLike[];
  policyFields: Record<string, unknown>;
  partyFields: Record<string, unknown>;
  dateOfBirth: Date | string;
  billingFrequency: BillingFrequencyValue;
  effectiveDate: Date;
}): EnrolmentQuote {
  const scope = buildScope(input.policyFields, input.partyFields, input.dateOfBirth);
  const calculation = runCalculations(input.rules, scope);

  const premiumRuleCount = input.rules.filter((r) => r.kind === "PREMIUM" && r.isActive !== false).length;
  const hasPremiumRules = premiumRuleCount > 0;
  // GUESS: if any premium rule couldn't run (missing data or a broken
  // formula), don't quote a partial premium -- leave it for the back office
  // rather than under-charge.
  const premiumRuleFailed = calculation.premiumBreakdown.length < premiumRuleCount;
  const totalPremium = hasPremiumRules && !premiumRuleFailed ? calculation.premium : null;

  const derivedFields: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(calculation.derived)) {
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") derivedFields[k] = v;
  }

  return {
    calculation,
    totalPremium,
    coverages: planCoverages(input.coverageDefinitions, totalPremium !== null ? calculation.premiumBreakdown : []),
    instalments:
      totalPremium !== null && totalPremium > 0
        ? buildInstalmentSchedule(totalPremium, input.billingFrequency, input.effectiveDate)
        : [],
    derivedFields,
    needsManualPricing: hasPremiumRules && totalPremium === null,
  };
}
