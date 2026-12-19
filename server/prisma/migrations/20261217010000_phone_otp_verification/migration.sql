-- Additive migration for Indian mobile number validation & SMS OTP verification tracking.
-- Preserves all existing users and profile records.

CREATE TYPE "PhoneVerificationStatus" AS ENUM (
  'NOT_ADDED',
  'PENDING',
  'VERIFIED',
  'FAILED',
  'EXPIRED'
);

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "phoneCountryCode" TEXT NOT NULL DEFAULT '+91',
  ADD COLUMN IF NOT EXISTS "phoneVerificationStatus" "PhoneVerificationStatus" NOT NULL DEFAULT 'NOT_ADDED',
  ADD COLUMN IF NOT EXISTS "phoneProviderRef" TEXT;

-- Sync initial phoneVerificationStatus for existing users safely
UPDATE "users"
SET "phoneVerificationStatus" = CASE
  WHEN "phoneVerified" = true THEN 'VERIFIED'::"PhoneVerificationStatus"
  WHEN "phone" IS NOT NULL AND length(trim("phone")) > 0 THEN 'PENDING'::"PhoneVerificationStatus"
  ELSE 'NOT_ADDED'::"PhoneVerificationStatus"
END;

CREATE TABLE IF NOT EXISTS "phone_verifications" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "phone" TEXT NOT NULL,
  "countryCode" TEXT NOT NULL DEFAULT '+91',
  "status" "PhoneVerificationStatus" NOT NULL DEFAULT 'PENDING',
  "provider" TEXT NOT NULL,
  "providerReference" TEXT,
  "otpHash" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  "resendAvailableAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "verifiedAt" TIMESTAMP(3),
  "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "phone_verifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "phone_verifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "phone_verifications_userId_status_createdAt_idx"
  ON "phone_verifications"("userId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "phone_verifications_phone_status_idx"
  ON "phone_verifications"("phone", "status");
