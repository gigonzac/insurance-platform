-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN', 'PAID', 'VOID');

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "installmentId" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "issueDate" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
    "issuedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "installmentId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "paidDate" TIMESTAMP(3) NOT NULL,
    "method" TEXT,
    "reference" TEXT,
    "notes" TEXT,
    "recordedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "invoices_installmentId_key" ON "invoices"("installmentId");

-- CreateIndex
CREATE INDEX "invoices_policyId_idx" ON "invoices"("policyId");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_tenantId_invoiceNumber_key" ON "invoices"("tenantId", "invoiceNumber");

-- CreateIndex
CREATE INDEX "payments_policyId_idx" ON "payments"("policyId");

-- CreateIndex
CREATE INDEX "payments_installmentId_idx" ON "payments"("installmentId");

-- CreateIndex
CREATE INDEX "payments_paidDate_idx" ON "payments"("paidDate");

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_installmentId_fkey" FOREIGN KEY ("installmentId") REFERENCES "installments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_installmentId_fkey" FOREIGN KEY ("installmentId") REFERENCES "installments"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Backfill from data recorded before these tables existed.
-- ---------------------------------------------------------------------------

-- Instalments already marked INVOICED get an invoice record (issue date = today, as the real date wasn't stored).
INSERT INTO "invoices" ("id", "tenantId", "policyId", "installmentId", "invoiceNumber", "issueDate", "dueDate", "amount", "currency", "status", "createdAt", "updatedAt")
SELECT 'bf_inv_' || i."id", p."tenantId", p."id", i."id",
       'INV-' || p."policyNumber" || '-' || LPAD(i."installmentNumber"::text, 2, '0'),
       CURRENT_TIMESTAMP, i."dueDate", i."amount", p."currency", 'OPEN', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "installments" i JOIN "policies" p ON p."id" = i."policyId"
WHERE i."status" = 'INVOICED';

-- Money already recorded on an instalment becomes a single payment record.
INSERT INTO "payments" ("id", "tenantId", "policyId", "installmentId", "invoiceId", "amount", "currency", "paidDate", "notes", "createdAt")
SELECT 'bf_pay_' || i."id", p."tenantId", p."id", i."id", inv."id",
       COALESCE(i."paidAmount", i."amount"), p."currency", COALESCE(i."paidDate", i."dueDate"),
       'Carried over from the instalment record when payment history was introduced', CURRENT_TIMESTAMP
FROM "installments" i
JOIN "policies" p ON p."id" = i."policyId"
LEFT JOIN "invoices" inv ON inv."installmentId" = i."id"
WHERE COALESCE(i."paidAmount", 0) > 0 OR i."status" = 'PAID';

-- Keep the instalment running totals in step with the payments created above.
UPDATE "installments" SET "paidAmount" = "amount", "paidDate" = COALESCE("paidDate", "dueDate")
WHERE "status" = 'PAID' AND "paidAmount" IS NULL;
