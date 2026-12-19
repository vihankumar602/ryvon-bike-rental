-- User-controlled verification submissions, document versioning & submission linkage
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'INVALID_DOCUMENT';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'UNVERIFIED';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'VERIFICATION_FAILED';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'SUBMITTED_FOR_REVIEW';

CREATE TABLE IF NOT EXISTS "verification_submissions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "userId" UUID NOT NULL,
  "submissionReference" TEXT NOT NULL,
  "riderResidency" "RiderResidency" NOT NULL DEFAULT 'INDIAN',
  "status" "VerificationStatus" NOT NULL DEFAULT 'SUBMITTED_FOR_REVIEW',
  "drivingLicenceDocId" UUID,
  "identityDocId" UUID,
  "drivingLicenceStatus" "VerificationStatus" NOT NULL,
  "identityStatus" "VerificationStatus" NOT NULL,
  "consentVersion" TEXT NOT NULL,
  "consentPurpose" TEXT,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "invalidatedAt" TIMESTAMP(3),
  "invalidationReason" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewerId" UUID,
  "reviewerNotes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "verification_submissions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "verification_submissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "verification_submissions_submissionReference_key"
  ON "verification_submissions"("submissionReference");

CREATE INDEX IF NOT EXISTS "verification_submissions_userId_status_idx"
  ON "verification_submissions"("userId", "status");

ALTER TABLE "verification_documents"
  ADD COLUMN IF NOT EXISTS "issuingAuthority" TEXT,
  ADD COLUMN IF NOT EXISTS "inspectionStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "submissionId" UUID;

ALTER TABLE "verification_documents"
  DROP CONSTRAINT IF EXISTS "verification_documents_submissionId_fkey";

ALTER TABLE "verification_documents"
  ADD CONSTRAINT "verification_documents_submissionId_fkey"
  FOREIGN KEY ("submissionId") REFERENCES "verification_submissions"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "verification_documents_submissionId_idx"
  ON "verification_documents"("submissionId");
