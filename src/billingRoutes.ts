/**
 * Back office BILLING module (/admin/billing).
 *
 *   GET  /admin/billing                          overview: totals, overdue, due soon, policies with no schedule
 *   GET  /admin/billing/overdue                  every overdue instalment
 *   GET  /admin/billing/invoices                 every issued invoice (Invoice table)
 *   GET  /admin/billing/invoices/:installmentId  one printable invoice (a preview if not issued yet)
 *   GET  /admin/billing/payments                 every payment received (Payment table)
 *   GET  /admin/billing/policies/:policyId       a policy's payment schedule, payments, and actions
 *   POST /admin/billing/policies/:policyId/schedule      generate (or regenerate) the payment schedule
 *   POST /admin/billing/installments/:id/invoice         issue the invoice for one instalment
 *   POST /admin/billing/installments/:id/payment         record a (full or partial) payment
 *   POST /admin/billing/installments/:id/waive           waive an instalment (voids its invoice)
 *   POST /admin/billing/invoice-due                      issue invoices for everything due within N days
 *
 * Data model: Installment = what's due (the schedule). Invoice = issued for one
 * instalment, with its own number and issue date. Payment = one row per amount
 * received. Installment.paidAmount / paidDate are kept as running totals of
 * its payments so other screens (portal, policy detail) can read them directly.
 */
import express from "express";
import { BillingFrequency, InstallmentStatus, Prisma } from "@prisma/client";
import { prisma } from "./lib/prisma";
import {
  FREQUENCY_LABELS,
  OPEN_STATUSES,
  PAYMENT_METHODS,
  buildSchedule,
  daysBetween,
  formatDate,
  formatMoney,
  formatTotals,
  fromMinor,
  invoiceDisplayStatus,
  invoiceNumber,
  outstandingMinor,
  partyDisplayName,
  startOfTodayUtc,
  syncOverdueInstallments,
  toMinor,
} from "./lib/billing";

export const billingRouter = express.Router();

// Helpers available in every billing template.
billingRouter.use((req, res, next) => {
  res.locals.formatMoney = formatMoney;
  res.locals.formatDate = formatDate;
  res.locals.invoiceNumber = invoiceNumber;
  res.locals.invoiceDisplayStatus = invoiceDisplayStatus;
  res.locals.partyDisplayName = partyDisplayName;
  res.locals.outstanding = (i: Parameters<typeof outstandingMinor>[0]) => outstandingMinor(i) / 100;
  res.locals.frequencyLabels = FREQUENCY_LABELS;
  res.locals.paymentMethods = PAYMENT_METHODS;
  res.locals.msg = typeof req.query.msg === "string" ? req.query.msg : null;
  res.locals.err = typeof req.query.err === "string" ? req.query.err : null;
  next();
});

const policyWithHolder = {
  include: {
    product: true,
    parties: { where: { role: "POLICYHOLDER" as const }, include: { party: true } },
  },
} as const;

const installmentWithPolicy = {
  policy: policyWithHolder,
  invoice: true,
} satisfies Prisma.InstallmentInclude;

type WithPolicyHolder = { policy: { parties: { party: Parameters<typeof partyDisplayName>[0] }[] } };

function holderName(row: WithPolicyHolder): string {
  const pp = row.policy.parties[0];
  return pp ? partyDisplayName(pp.party) : "—";
}

function addToTotals(totals: Record<string, number>, currency: string, minor: number) {
  totals[currency] = (totals[currency] ?? 0) + minor;
}

function redirectWith(res: express.Response, url: string, kind: "msg" | "err", text: string) {
  res.redirect(url + (url.includes("?") ? "&" : "?") + kind + "=" + encodeURIComponent(text));
}

/** Creates the Invoice record for an instalment and marks it INVOICED. Returns the invoice number. */
async function issueInvoice(
  tx: Prisma.TransactionClient,
  inst: { id: string; installmentNumber: number; dueDate: Date; amount: Prisma.Decimal; status: InstallmentStatus },
  policy: { id: string; tenantId: string; policyNumber: string; currency: string },
): Promise<string> {
  const number = invoiceNumber(policy.policyNumber, inst.installmentNumber);
  await tx.invoice.create({
    data: {
      tenantId: policy.tenantId,
      policyId: policy.id,
      installmentId: inst.id,
      invoiceNumber: number,
      issueDate: startOfTodayUtc(),
      dueDate: inst.dueDate,
      amount: inst.amount,
      currency: policy.currency,
    },
  });
  // An overdue instalment stays OVERDUE once invoiced; a scheduled one becomes INVOICED.
  if (inst.status === "SCHEDULED") {
    await tx.installment.update({ where: { id: inst.id }, data: { status: "INVOICED" } });
  }
  return number;
}

// ----------------------------------------------------------------------------
// Overview
// ----------------------------------------------------------------------------
billingRouter.get("/", async (_req, res, next) => {
  try {
    await syncOverdueInstallments();
    const today = startOfTodayUtc();
    const in30 = new Date(today.getTime() + 30 * 86_400_000);
    const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));

    const [overdue, dueSoon, paymentsThisMonth, unscheduled] = await Promise.all([
      prisma.installment.findMany({ where: { status: "OVERDUE" }, include: installmentWithPolicy, orderBy: { dueDate: "asc" } }),
      prisma.installment.findMany({
        where: { status: { in: ["SCHEDULED", "INVOICED"] }, dueDate: { gte: today, lte: in30 } },
        include: installmentWithPolicy,
        orderBy: { dueDate: "asc" },
      }),
      prisma.payment.findMany({ where: { paidDate: { gte: monthStart } }, select: { amount: true, currency: true } }),
      prisma.policy.findMany({
        // GUESS: only QUOTED and ACTIVE policies need a schedule; cancelled/expired ones don't.
        where: { status: { in: ["QUOTED", "ACTIVE"] }, installments: { none: {} } },
        include: { product: true, parties: { where: { role: "POLICYHOLDER" }, include: { party: true } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const overdueTotals: Record<string, number> = {};
    overdue.forEach((i) => addToTotals(overdueTotals, i.policy.currency, outstandingMinor(i)));
    const dueSoonTotals: Record<string, number> = {};
    dueSoon.forEach((i) => addToTotals(dueSoonTotals, i.policy.currency, outstandingMinor(i)));
    const collectedTotals: Record<string, number> = {};
    paymentsThisMonth.forEach((p) => addToTotals(collectedTotals, p.currency, toMinor(p.amount)));

    const toInvoiceCount = dueSoon.filter((i) => !i.invoice).length;

    res.render("admin/billing/overview", {
      overdue: overdue.slice(0, 8),
      overdueCount: overdue.length,
      overdueTotal: formatTotals(overdueTotals),
      dueSoon,
      dueSoonTotal: formatTotals(dueSoonTotals),
      collectedTotal: formatTotals(collectedTotals),
      paymentsThisMonthCount: paymentsThisMonth.length,
      unscheduled,
      toInvoiceCount,
      holderName,
      today,
      daysBetween,
    });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Overdue list
// ----------------------------------------------------------------------------
billingRouter.get("/overdue", async (_req, res, next) => {
  try {
    await syncOverdueInstallments();
    const overdue = await prisma.installment.findMany({
      where: { status: "OVERDUE" },
      include: installmentWithPolicy,
      orderBy: { dueDate: "asc" },
    });
    const totals: Record<string, number> = {};
    overdue.forEach((i) => addToTotals(totals, i.policy.currency, outstandingMinor(i)));
    res.render("admin/billing/overdue", {
      overdue,
      total: formatTotals(totals),
      holderName,
      today: startOfTodayUtc(),
      daysBetween,
    });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Invoices
// ----------------------------------------------------------------------------
billingRouter.get("/invoices", async (req, res, next) => {
  try {
    await syncOverdueInstallments();
    const status = typeof req.query.status === "string" ? req.query.status : "";
    let where: Prisma.InvoiceWhereInput = {};
    if (status === "OPEN") where = { status: "OPEN", installment: { status: "INVOICED" } };
    else if (status === "OVERDUE") where = { status: "OPEN", installment: { status: "OVERDUE" } };
    else if (status === "PAID") where = { status: "PAID" };
    else if (status === "VOID") where = { OR: [{ status: "VOID" }, { installment: { status: { in: ["WAIVED", "CANCELLED"] } } }] };
    const invoices = await prisma.invoice.findMany({
      where,
      include: { installment: true, policy: policyWithHolder },
      orderBy: [{ issueDate: "desc" }, { invoiceNumber: "desc" }],
      take: 500,
    });
    res.render("admin/billing/invoices", { invoices, status, holderName });
  } catch (err) {
    next(err);
  }
});

billingRouter.get("/invoices/:installmentId", async (req, res, next) => {
  try {
    await syncOverdueInstallments();
    const inst = await prisma.installment.findUnique({
      where: { id: req.params.installmentId },
      include: {
        invoice: true,
        payments: { orderBy: { paidDate: "asc" } },
        policy: {
          include: {
            tenant: true,
            product: true,
            _count: { select: { installments: true } },
            parties: {
              where: { role: { in: ["PAYER", "POLICYHOLDER"] } },
              include: { party: { include: { addresses: true } } },
            },
          },
        },
      },
    });
    if (!inst) {
      res.status(404).render("admin/not-found", { policyId: req.params.installmentId });
      return;
    }
    // Bill the PAYER if there is one, otherwise the policyholder.
    const billTo =
      inst.policy.parties.find((p) => p.role === "PAYER") ?? inst.policy.parties.find((p) => p.role === "POLICYHOLDER");
    const address = billTo
      ? billTo.party.addresses.find((a) => a.type === "BILLING") ??
        billTo.party.addresses.find((a) => a.isPrimary) ??
        billTo.party.addresses[0]
      : undefined;
    res.render("admin/billing/invoice", { inst, billTo: billTo?.party ?? null, address: address ?? null });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Payments received
// ----------------------------------------------------------------------------
billingRouter.get("/payments", async (req, res, next) => {
  try {
    const from = typeof req.query.from === "string" && !Number.isNaN(Date.parse(req.query.from)) ? req.query.from : "";
    const to = typeof req.query.to === "string" && !Number.isNaN(Date.parse(req.query.to)) ? req.query.to : "";
    const paidDate: Prisma.DateTimeFilter = {};
    if (from) paidDate.gte = new Date(from);
    if (to) paidDate.lte = new Date(to);
    const payments = await prisma.payment.findMany({
      where: from || to ? { paidDate } : {},
      include: { installment: true, invoice: true, policy: policyWithHolder },
      orderBy: [{ paidDate: "desc" }, { createdAt: "desc" }],
      take: 500,
    });
    const totals: Record<string, number> = {};
    payments.forEach((p) => addToTotals(totals, p.currency, toMinor(p.amount)));
    res.render("admin/billing/payments", { payments, total: formatTotals(totals), from, to, holderName });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Policy billing: schedule + payments + actions
// ----------------------------------------------------------------------------
billingRouter.get("/policies/:policyId", async (req, res, next) => {
  try {
    await syncOverdueInstallments();
    const policy = await prisma.policy.findUnique({
      where: { id: req.params.policyId },
      include: {
        product: true,
        coverages: true,
        parties: { where: { role: "POLICYHOLDER" }, include: { party: true } },
        installments: { orderBy: { installmentNumber: "asc" }, include: { invoice: true } },
        payments: { orderBy: [{ paidDate: "desc" }, { createdAt: "desc" }], include: { installment: true, invoice: true } },
      },
    });
    if (!policy) {
      res.status(404).render("admin/not-found", { policyId: req.params.policyId });
      return;
    }

    const scheduledMinor = policy.installments
      .filter((i) => i.status !== "CANCELLED" && i.status !== "WAIVED")
      .reduce((s, i) => s + toMinor(i.amount), 0);
    const paidMinor = policy.payments.reduce((s, p) => s + toMinor(p.amount), 0);
    const outstanding = policy.installments.reduce((s, i) => s + outstandingMinor(i), 0);
    const locked = policy.payments.length > 0 || policy.installments.some((i) => i.invoice);

    // Suggested premium: the policy's total, else the sum of its coverage premiums.
    const coverageSum = policy.coverages.reduce((s, c) => s + toMinor(c.premium), 0);
    const suggestedPremium = policy.totalPremium
      ? policy.totalPremium.toString()
      : coverageSum > 0
        ? (coverageSum / 100).toFixed(2)
        : "";

    res.render("admin/billing/policy-billing", {
      policy,
      holder: policy.parties[0]?.party ?? null,
      scheduled: scheduledMinor / 100,
      paid: paidMinor / 100,
      outstandingTotal: outstanding / 100,
      locked,
      hasPayments: policy.payments.length > 0,
      suggestedPremium,
      todayIso: formatDate(startOfTodayUtc()),
    });
  } catch (err) {
    next(err);
  }
});

billingRouter.post("/policies/:policyId/schedule", async (req, res, next) => {
  const back = "/admin/billing/policies/" + req.params.policyId;
  try {
    const policy = await prisma.policy.findUnique({
      where: { id: req.params.policyId },
      include: { installments: { include: { invoice: true } }, _count: { select: { payments: true } } },
    });
    if (!policy) {
      res.status(404).render("admin/not-found", { policyId: req.params.policyId });
      return;
    }

    const totalMinor = toMinor(String(req.body.totalPremium ?? "").replace(/,/g, ""));
    const frequency = String(req.body.billingFrequency ?? "") as BillingFrequency;
    const firstDue = String(req.body.firstDueDate ?? "");

    if (!Number.isFinite(totalMinor) || totalMinor <= 0) {
      return redirectWith(res, back, "err", "Enter a total premium greater than zero.");
    }
    if (!(frequency in FREQUENCY_LABELS)) {
      return redirectWith(res, back, "err", "Choose a billing frequency.");
    }
    if (!firstDue || Number.isNaN(Date.parse(firstDue))) {
      return redirectWith(res, back, "err", "Enter a valid first due date.");
    }
    // GUESS: once an invoice has gone out or money has been received, the
    // schedule is locked. Changing it after that is an endorsement/adjustment.
    if (policy._count.payments > 0 || policy.installments.some((i) => i.invoice || toMinor(i.paidAmount) > 0)) {
      return redirectWith(res, back, "err", "Invoices or payments already exist for this policy, so its schedule can't be regenerated.");
    }

    const lines = buildSchedule(totalMinor, frequency, policy.effectiveDate, policy.expirationDate, new Date(firstDue));

    await prisma.$transaction([
      prisma.installment.deleteMany({ where: { policyId: policy.id } }),
      prisma.installment.createMany({
        data: lines.map((l) => ({
          policyId: policy.id,
          installmentNumber: l.installmentNumber,
          dueDate: l.dueDate,
          amount: fromMinor(l.amountMinor),
          status: "SCHEDULED" as const,
        })),
      }),
      prisma.policy.update({
        where: { id: policy.id },
        data: { totalPremium: fromMinor(totalMinor), billingFrequency: frequency },
      }),
    ]);
    await syncOverdueInstallments();

    redirectWith(
      res,
      back,
      "msg",
      (policy.installments.length > 0 ? "Schedule regenerated: " : "Schedule created: ") +
        lines.length +
        " instalment" +
        (lines.length === 1 ? "" : "s") +
        ".",
    );
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Instalment actions
// ----------------------------------------------------------------------------
async function loadInstallment(id: string) {
  return prisma.installment.findUnique({ where: { id }, include: { policy: true, invoice: true } });
}

function backTo(req: express.Request, policyId: string): string {
  const ret = typeof req.body.returnTo === "string" ? req.body.returnTo : "";
  // Only allow redirects back into the billing module.
  return ret.startsWith("/admin/billing") ? ret : "/admin/billing/policies/" + policyId;
}

billingRouter.post("/installments/:id/invoice", async (req, res, next) => {
  try {
    const inst = await loadInstallment(req.params.id);
    if (!inst) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
    const back = backTo(req, inst.policyId);
    if (inst.invoice) {
      return redirectWith(res, back, "err", "Invoice " + inst.invoice.invoiceNumber + " has already been issued.");
    }
    if (!OPEN_STATUSES.includes(inst.status)) {
      return redirectWith(res, back, "err", "Only unpaid instalments can be invoiced.");
    }
    const number = await prisma.$transaction((tx) => issueInvoice(tx, inst, inst.policy));
    redirectWith(res, back, "msg", "Invoice " + number + " issued.");
  } catch (err) {
    next(err);
  }
});

billingRouter.post("/installments/:id/payment", async (req, res, next) => {
  try {
    const inst = await loadInstallment(req.params.id);
    if (!inst) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
    const back = backTo(req, inst.policyId);

    if (!OPEN_STATUSES.includes(inst.status)) {
      return redirectWith(res, back, "err", "This instalment is " + inst.status.toLowerCase() + " and can't take a payment.");
    }
    const amountMinor = toMinor(String(req.body.amount ?? "").replace(/,/g, ""));
    const paidDateRaw = String(req.body.paidDate ?? "");
    const method = String(req.body.method ?? "").trim();
    const reference = String(req.body.reference ?? "").trim().slice(0, 120);
    const notes = String(req.body.notes ?? "").trim().slice(0, 500);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      return redirectWith(res, back, "err", "Enter a payment amount greater than zero.");
    }
    if (!paidDateRaw || Number.isNaN(Date.parse(paidDateRaw))) {
      return redirectWith(res, back, "err", "Enter a valid payment date.");
    }
    if (method && !(method in PAYMENT_METHODS)) {
      return redirectWith(res, back, "err", "Choose a payment method from the list.");
    }
    const due = outstandingMinor(inst);
    // GUESS: overpayments are refused rather than held as a credit, since there's no credit balance to put them in.
    if (amountMinor > due) {
      return redirectWith(
        res,
        back,
        "err",
        "That's more than the " + formatMoney(inst.policy.currency, due / 100) + " outstanding on this instalment.",
      );
    }

    const paidDate = new Date(paidDateRaw);
    const newPaidMinor = toMinor(inst.paidAmount) + amountMinor;
    const fullyPaid = newPaidMinor >= toMinor(inst.amount);
    const latestPaidDate = inst.paidDate && inst.paidDate > paidDate ? inst.paidDate : paidDate;

    await prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          tenantId: inst.policy.tenantId,
          policyId: inst.policyId,
          installmentId: inst.id,
          invoiceId: inst.invoice?.id ?? null,
          amount: fromMinor(amountMinor),
          currency: inst.policy.currency,
          paidDate,
          method: method || null,
          reference: reference || null,
          notes: notes || null,
        },
      });
      await tx.installment.update({
        where: { id: inst.id },
        data: {
          paidAmount: fromMinor(newPaidMinor),
          paidDate: latestPaidDate,
          // Partial payments keep the current status (and stay overdue if they were).
          ...(fullyPaid ? { status: "PAID" as const } : {}),
        },
      });
      if (fullyPaid && inst.invoice) {
        await tx.invoice.update({ where: { id: inst.invoice.id }, data: { status: "PAID" } });
      }
    });

    redirectWith(
      res,
      back,
      "msg",
      "Payment of " +
        formatMoney(inst.policy.currency, amountMinor / 100) +
        " recorded on instalment " +
        inst.installmentNumber +
        (fullyPaid ? " (now paid in full)." : " (part payment)."),
    );
  } catch (err) {
    next(err);
  }
});

billingRouter.post("/installments/:id/waive", async (req, res, next) => {
  try {
    const inst = await loadInstallment(req.params.id);
    if (!inst) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
    const back = backTo(req, inst.policyId);
    if (!OPEN_STATUSES.includes(inst.status)) {
      return redirectWith(res, back, "err", "Only unpaid instalments can be waived.");
    }
    await prisma.$transaction(async (tx) => {
      await tx.installment.update({ where: { id: inst.id }, data: { status: "WAIVED" } });
      if (inst.invoice) await tx.invoice.update({ where: { id: inst.invoice.id }, data: { status: "VOID" } });
    });
    redirectWith(res, back, "msg", "Instalment " + inst.installmentNumber + " waived" + (inst.invoice ? " and its invoice voided." : "."));
  } catch (err) {
    next(err);
  }
});

billingRouter.post("/invoice-due", async (req, res, next) => {
  try {
    await syncOverdueInstallments();
    // GUESS: invoices go out up to 30 days before the due date.
    const days = Math.min(365, Math.max(0, parseInt(String(req.body.days ?? "30"), 10) || 30));
    const until = new Date(startOfTodayUtc().getTime() + days * 86_400_000);
    const due = await prisma.installment.findMany({
      where: { status: { in: ["SCHEDULED", "INVOICED", "OVERDUE"] }, dueDate: { gte: startOfTodayUtc(), lte: until }, invoice: null },
      include: { policy: true },
    });
    await prisma.$transaction(async (tx) => {
      for (const inst of due) await issueInvoice(tx, inst, inst.policy);
    });
    redirectWith(res, "/admin/billing", "msg", due.length + " invoice" + (due.length === 1 ? "" : "s") + " issued.");
  } catch (err) {
    next(err);
  }
});
