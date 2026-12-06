-- CreateEnum
CREATE TYPE "CalculationKind" AS ENUM ('PREMIUM', 'ELIGIBILITY', 'DERIVED');

-- CreateTable
CREATE TABLE "calculation_rules" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "kind" "CalculationKind" NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "formula" TEXT NOT NULL,
    "outputType" "AttributeDataType" NOT NULL DEFAULT 'NUMBER',
    "resultField" TEXT,
    "failureMessage" TEXT,
    "helpText" TEXT,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calculation_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "calculation_rules_productId_key_key" ON "calculation_rules"("productId", "key");

-- AddForeignKey
ALTER TABLE "calculation_rules" ADD CONSTRAINT "calculation_rules_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
