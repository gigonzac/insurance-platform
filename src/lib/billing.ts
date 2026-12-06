/**
 * Billing helpers: payment-schedule generation, overdue detection and money
 * formatting. Invoice and Payment records themselves are written in
 * src/billingRoutes.ts.
 *
 * All money maths is done in integer minor units (pence/cents) to avoid
 * floating-point rounding, then converted back to a 2-dp Decimal for Prisma.
 */
import { BillingFrequency, InstallmentStatus, Prisma } from "@prisma/client";
import { prisma } from "./prisma";

/** Months between instalments for each billing frequency (0 = one payment for the whole term). */
export const PERIOD_MONTHS: Record<BillingFrequency, number> = {
  SINGLE_PREMIUM: 0,
  ANNUAL: 12,
  SEMI_ANNUAL: 6,
  QUARTERLY: 3,
  MONTHLY: 1,
};

export const FREQUENCY_LABELS: Record<BillingFrequency, string> = {
  SINGLE_PREMIUM: "Single premium (one payment)",
  ANNUAL: "Annual",
  SEMI_ANNUAL: "Every 6 months",
  QUARTERLY: "Quarterly",
  MONTHLY: "Monthly",
};

/**
 * Payment methods offered when recording a payment.
 * GUESS: a typical UK list; stored as the key, so the list can be changed freely.
 */
export const PAYMENT_METHODS: Record<string, string> = {
  BANK_TRANSFER: "Bank transfer",
  DIRECT_DEBIT: "Direct debit",
  CARD: "Card",
  CHEQUE: "Cheque",
  CASH: "Cash",
  OTHER: "Other",
};

/** What to show for an invoice: VOID if its instalment was waived/cancelled, OVERDUE if still open past due. */
export function invoiceDisplayStatus(
  invoice: { status: "OPEN" | "PAID" | "VOID" },
  installment: { status: InstallmentStatus },
): "OPEN" | "OVERDUE" | "PAID" | "VOID" {
  if (invoice.status === "VOID" || installment.status === "WAIVED" || installment.status === "CANCELLED") return "VOID";
  if (invoice.status === "PAID" || installment.status === "PAID") return "PAID";
  return installment.status === "OVERDUE" ? "OVERDUE" : "OPEN";
}

/** Instalment statuses that still expect money. */
export const OPEN_STATUSES: InstallmentStatus[] = ["SCHEDULED", "INVOICED", "OVERDUE"];

export interface ScheduleLine {
  installmentNumber: number;
  dueDate: Date;
  amountMinor: number;
}

export function toMinor(value: Prisma.Decimal | number | string | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  return Math.round(Number(value.toString()) * 100);
}

export function fromMinor(minor: number): Prisma.Decimal {
  return new Prisma.Decimal((minor / 100).toFixed(2));
}

/** Adds whole months to a date in UTC, clamping to the last day of the target month (31 Jan + 1 month = 28/29 Feb). */
export function addMonthsUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const d = date.getUTCDate();
  const lastDayOfTarget = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastDayOfTarget)));
}

/** Whole months between two dates (rounded), minimum 1. */
export function monthsBetween(start: Date, end: Date): number {
  const months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - start.getUTCMonth()) +
    (end.getUTCDate() - start.getUTCDate()) / 30;
  return Math.max(1, Math.round(months));
}

/**
 * Splits a total premium into instalments across the policy term.
 *
 * GUESS (to confirm with the business): the number of instalments is the
 * term length divided by the billing period (12-month term + MONTHLY = 12),
 * the first instalment is due on `firstDueDate`, and any rounding remainder
 * (e.g. 100.00 / 3) is added to the FIRST instalment.
 */
export function buildSchedule(
  totalMinor: number,
  frequency: BillingFrequency,
  termStart: Date,
  termEnd: Date,
  firstDueDate: Date,
): ScheduleLine[] {
  const period = PERIOD_MONTHS[frequency];
  const count = period === 0 ? 1 : Math.max(1, Math.ceil(monthsBetween(termStart, termEnd) / period));
  const base = Math.floor(totalMinor / count);
  const remainder = totalMinor - base * count;
  const lines: ScheduleLine[] = [];
  for (let i = 0; i < count; i++) {
    lines.push({
      installmentNumber: i + 1,
      dueDate: addMonthsUtc(firstDueDate, i * period),
      amountMinor: base + (i === 0 ? remainder : 0),
    });
  }
  return lines;
}

export function startOfTodayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Flags unpaid instalments whose due date has passed as OVERDUE.
 * GUESS: no grace period -- an instalment is overdue the day after its due date.
 * Called whenever a billing screen loads, so the lists are always current
 * without needing a background job.
 */
export async function syncOverdueInstallments(): Promise<number> {
  const result = await prisma.installment.updateMany({
    where: { status: { in: ["SCHEDULED", "INVOICED"] }, dueDate: { lt: startOfTodayUtc() } },
    data: { status: "OVERDUE" },
  });
  return result.count;
}

export function formatMoney(currency: string, value: Prisma.Decimal | number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const n = Number(value.toString());
  return (
    currency +
    " " +
    n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  );
}

/** Formats a { currency: minorUnits } map as "GBP 1,200.00 · USD 50.00". */
export function formatTotals(totals: Record<string, number>): string {
  const entries = Object.entries(totals).filter(([, v]) => v !== 0);
  if (entries.length === 0) return "0.00";
  return entries.map(([cur, minor]) => formatMoney(cur, minor / 100)).join(" · ");
}

export function formatDate(d: Date | null | undefined): string {
  return d ? d.toISOString().slice(0, 10) : "—";
}

export function invoiceNumber(policyNumber: string, installmentNumber: number): string {
  return "INV-" + policyNumber + "-" + String(installmentNumber).padStart(2, "0");
}

/** Outstanding amount on one instalment, in minor units. */
export function outstandingMinor(inst: { amount: Prisma.Decimal; paidAmount: Prisma.Decimal | null; status: InstallmentStatus }): number {
  if (inst.status === "PAID" || inst.status === "WAIVED" || inst.status === "CANCELLED") return 0;
  return Math.max(0, toMinor(inst.amount) - toMinor(inst.paidAmount));
}

export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

export function partyDisplayName(party: { partyType: string; organizationName: string | null; firstName: string | null; lastName: string | null }): string {
  if (party.partyType === "ORGANIZATION") return party.organizationName ?? "—";
  return [party.firstName, party.lastName].filter(Boolean).join(" ") || "—";
}
