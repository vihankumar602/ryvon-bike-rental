-- Step 2: Additive migration for real-time document authentication columns, KYC transactions, and DigiLocker OAuth sessions.
-- Preserves all existing verification_documents and rider_verifications data.

ALTER TABLE "verification_documents"
  ADD COLUMN IF NOT EXISTS "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'DOCUMENT_UPLOADED',
  ADD COLUMN IF NOT EXISTS "provider" TEXT,
  ADD COLUMN IF NOT EXISTS "providerReference" TEXT,
  ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "expiryDate" DATE,
  ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT,
  ADD COLUMN IF NOT EXISTS "extractedIdentityMasked" JSONB;

CREATE INDEX IF NOT EXISTS "verification_documents_userId_documentKind_verificationStatus_idx"
  ON "verification_documents"("userId", "documentKind", "verificationStatus");

CREATE TABLE IF NOT EXISTS "verification_transactions" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "userDocumentId" UUID,
  "verificationId" UUID,
  "documentType" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "transactionReference" TEXT NOT NULL,
  "status" "VerificationStatus" NOT NULL,
  "consentVersion" TEXT,
  "consentRecordedAt" TIMESTAMP(3),
  "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "errorCode" TEXT,
  "errorMessage" TEXT,
  "metadata" JSONB,

  CONSTRAINT "verification_transactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "verification_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "verification_transactions_userDocumentId_fkey" FOREIGN KEY ("userDocumentId") REFERENCES "verification_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "verification_transactions_verificationId_fkey" FOREIGN KEY ("verificationId") REFERENCES "rider_verifications"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "verification_transactions_transactionReference_key"
  ON "verification_transactions"("transactionReference");
CREATE INDEX IF NOT EXISTS "verification_transactions_userId_initiatedAt_idx"
  ON "verification_transactions"("userId", "initiatedAt");
CREATE INDEX IF NOT EXISTS "verification_transactions_userDocumentId_status_idx"
  ON "verification_transactions"("userDocumentId", "status");
CREATE INDEX IF NOT EXISTS "verification_transactions_verificationId_initiatedAt_idx"
  ON "verification_transactions"("verificationId", "initiatedAt");

CREATE TABLE IF NOT EXISTS "digilocker_sessions" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "stateHash" TEXT NOT NULL,
  "codeVerifierEncrypted" TEXT NOT NULL,
  "accessTokenEncrypted" TEXT,
  "refreshTokenEncrypted" TEXT,
  "digilockerId" TEXT,
  "tokenExpiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "consumedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),

  CONSTRAINT "digilocker_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "digilocker_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "digilocker_sessions_stateHash_key"
  ON "digilocker_sessions"("stateHash");
CREATE INDEX IF NOT EXISTS "digilocker_sessions_userId_status_createdAt_idx"
  ON "digilocker_sessions"("userId", "status", "createdAt");
