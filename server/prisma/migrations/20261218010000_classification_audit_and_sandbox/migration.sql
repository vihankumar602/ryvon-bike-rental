-- Additive columns for full classification auditability, authenticity status separation, and isolated sandbox demonstration
ALTER TABLE "verification_documents"
  ADD COLUMN IF NOT EXISTS "classificationStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "authenticityStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "classificationConfidence" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "classificationEvidence" JSONB,
  ADD COLUMN IF NOT EXISTS "maskedDocumentReference" TEXT,
  ADD COLUMN IF NOT EXISTS "isSandboxSimulation" BOOLEAN NOT NULL DEFAULT false;
