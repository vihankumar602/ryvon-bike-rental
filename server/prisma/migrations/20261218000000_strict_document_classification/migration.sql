-- Additive migration for strict independent document-type classification and status tracking
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'INVALID_DOCUMENT_TYPE';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'NEEDS_REVIEW';

ALTER TABLE "verification_documents"
  ADD COLUMN IF NOT EXISTS "expectedDocumentType" TEXT,
  ADD COLUMN IF NOT EXISTS "detectedDocumentType" TEXT,
  ADD COLUMN IF NOT EXISTS "documentStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "issuerAuthenticationStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationTimestamp" TIMESTAMP(3);
