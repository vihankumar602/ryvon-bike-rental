-- Production Upgrade Migration: sessions, tokens, KYC/DL verification, physical assets,
-- maintenance, handover checklists, payments ledger, notifications, support inbox, audit logs.

CREATE TYPE "UserRole" AS ENUM ('RIDER', 'STAFF', 'ADMIN');
CREATE TYPE "AuthTokenPurpose" AS ENUM ('EMAIL_VERIFY', 'PHONE_OTP', 'PASSWORD_RESET');
CREATE TYPE "VerificationKind" AS ENUM ('IDENTITY', 'DRIVING_LICENCE', 'OPERATOR_APPROVAL');
CREATE TYPE "VerificationStatus" AS ENUM (
  'NOT_STARTED',
  'CONSENT_REQUIRED',
  'PENDING_PROVIDER',
  'NEEDS_MANUAL_REVIEW',
  'RESUBMISSION_REQUIRED',
  'VERIFIED',
  'REJECTED',
  'EXPIRED',
  'PROVIDER_UNAVAILABLE'
);
CREATE TYPE "RiderResidency" AS ENUM ('INDIAN', 'FOREIGN');
CREATE TYPE "DocumentScanStatus" AS ENUM ('PENDING', 'CLEAN', 'INFECTED', 'UNAVAILABLE');
CREATE TYPE "AssetStatus" AS ENUM ('ACTIVE', 'MAINTENANCE', 'INACTIVE', 'RETIRED');
CREATE TYPE "OperationalStatus" AS ENUM (
  'PENDING_ELIGIBILITY',
  'PENDING_PAYMENT',
  'PENDING_OPERATOR_APPROVAL',
  'HOLD_EXPIRED',
  'APPROVED',
  'HANDED_OVER',
  'RETURNED',
  'CANCELLED',
  'REJECTED'
);
CREATE TYPE "ChecklistPhase" AS ENUM ('PRE_HANDOVER', 'RETURN');
CREATE TYPE "PaymentTransactionType" AS ENUM ('CHARGE', 'DEPOSIT_HOLD', 'REFUND');
CREATE TYPE "PaymentTransactionStatus" AS ENUM (
  'CREATED',
  'AUTHORIZED',
  'CAPTURED',
  'FAILED',
  'REFUND_PENDING',
  'REFUNDED',
  'DISPUTED'
);
CREATE TYPE "NotificationChannel" AS ENUM ('EMAIL', 'SMS');
CREATE TYPE "NotificationStatus" AS ENUM ('QUEUED', 'SENT', 'FAILED', 'PROVIDER_UNAVAILABLE');
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'WAITING_RIDER', 'RESOLVED', 'CLOSED');

ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'FAILED';

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "role" "UserRole" NOT NULL DEFAULT 'RIDER',
  ADD COLUMN IF NOT EXISTS "emailVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "phoneVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "phoneVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "mfaEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "mfaSecretEncrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "user_sessions" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "csrfSecret" TEXT NOT NULL,
  "userAgent" TEXT,
  "ipAddress" TEXT,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "user_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "user_sessions_tokenHash_key" ON "user_sessions"("tokenHash");
CREATE INDEX "user_sessions_userId_revokedAt_idx" ON "user_sessions"("userId", "revokedAt");

CREATE TABLE "auth_tokens" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "purpose" "AuthTokenPurpose" NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "target" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "auth_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "auth_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "auth_tokens_userId_purpose_consumedAt_idx" ON "auth_tokens"("userId", "purpose", "consumedAt");
CREATE INDEX "auth_tokens_tokenHash_purpose_idx" ON "auth_tokens"("tokenHash", "purpose");

CREATE TABLE "rider_verifications" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "kind" "VerificationKind" NOT NULL,
  "status" "VerificationStatus" NOT NULL DEFAULT 'NOT_STARTED',
  "riderResidency" "RiderResidency" NOT NULL DEFAULT 'INDIAN',
  "issuingCountry" TEXT NOT NULL DEFAULT 'IN',
  "documentType" TEXT,
  "documentRefMasked" TEXT,
  "licenceClass" TEXT,
  "validFrom" DATE,
  "expiresAt" DATE,
  "idpRequired" BOOLEAN NOT NULL DEFAULT false,
  "idpReferenceMasked" TEXT,
  "providerName" TEXT,
  "providerRef" TEXT,
  "consentVersion" TEXT,
  "consentPurpose" TEXT,
  "consentedAt" TIMESTAMP(3),
  "reviewerId" UUID,
  "reviewedAt" TIMESTAMP(3),
  "reasonCode" TEXT,
  "reviewerNotes" TEXT,
  "inPersonMatchRequired" BOOLEAN NOT NULL DEFAULT true,
  "inPersonVerifiedAt" TIMESTAMP(3),
  "inPersonVerifiedBy" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rider_verifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rider_verifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "rider_verifications_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "rider_verifications_userId_kind_key" ON "rider_verifications"("userId", "kind");
CREATE INDEX "rider_verifications_status_kind_idx" ON "rider_verifications"("status", "kind");

CREATE TABLE "verification_documents" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "verificationId" UUID,
  "documentKind" TEXT NOT NULL,
  "storageKey" TEXT NOT NULL,
  "originalName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "malwareScanStatus" "DocumentScanStatus" NOT NULL DEFAULT 'PENDING',
  "metadataStripped" BOOLEAN NOT NULL DEFAULT false,
  "retentionUntil" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "verification_documents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "verification_documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "verification_documents_verificationId_fkey" FOREIGN KEY ("verificationId") REFERENCES "rider_verifications"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "verification_documents_storageKey_key" ON "verification_documents"("storageKey");
CREATE INDEX "verification_documents_userId_deletedAt_idx" ON "verification_documents"("userId", "deletedAt");

CREATE TABLE "physical_bike_assets" (
  "id" UUID NOT NULL,
  "bikeModelId" TEXT NOT NULL,
  "registrationNumber" TEXT NOT NULL,
  "vinOrFrameNo" TEXT,
  "hubName" TEXT NOT NULL,
  "status" "AssetStatus" NOT NULL DEFAULT 'ACTIVE',
  "conditionGrade" TEXT NOT NULL DEFAULT 'A',
  "odometerKm" INTEGER NOT NULL DEFAULT 0,
  "insuranceExpiresAt" DATE,
  "pucExpiresAt" DATE,
  "fitnessExpiresAt" DATE,
  "lastServiceAt" TIMESTAMP(3),
  "nextServiceDueKm" INTEGER,
  "operatorOwner" TEXT NOT NULL DEFAULT 'RYVON Fleet Operations',
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "physical_bike_assets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "physical_bike_assets_bikeModelId_fkey" FOREIGN KEY ("bikeModelId") REFERENCES "bikes"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "physical_bike_assets_registrationNumber_key" ON "physical_bike_assets"("registrationNumber");
CREATE INDEX "physical_bike_assets_bikeModelId_hubName_status_idx" ON "physical_bike_assets"("bikeModelId", "hubName", "status");

CREATE TABLE "maintenance_records" (
  "id" UUID NOT NULL,
  "assetId" UUID NOT NULL,
  "type" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "blocksRental" BOOLEAN NOT NULL DEFAULT true,
  "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "clearedAt" TIMESTAMP(3),
  "createdById" UUID,
  "clearedById" UUID,
  CONSTRAINT "maintenance_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "maintenance_records_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "physical_bike_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "maintenance_records_assetId_clearedAt_idx" ON "maintenance_records"("assetId", "clearedAt");

CREATE TABLE "rental_agreement_versions" (
  "version" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "termsText" TEXT NOT NULL,
  "termsHash" TEXT NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "active" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "rental_agreement_versions_pkey" PRIMARY KEY ("version")
);

ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "assetId" UUID,
  ADD COLUMN IF NOT EXISTS "operationalStatus" "OperationalStatus" NOT NULL DEFAULT 'PENDING_ELIGIBILITY',
  ADD COLUMN IF NOT EXISTS "holdExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "approvedById" UUID,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectedReason" TEXT,
  ADD COLUMN IF NOT EXISTS "cancellationReason" TEXT,
  ADD CONSTRAINT "bookings_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "physical_bike_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "bookings_assetId_startDate_endDate_idx" ON "bookings"("assetId", "startDate", "endDate");
CREATE INDEX "bookings_operationalStatus_holdExpiresAt_idx" ON "bookings"("operationalStatus", "holdExpiresAt");

-- Enforce physical asset non-overlap at the PostgreSQL level too
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_asset_no_overlap"
  EXCLUDE USING gist (
    "assetId" WITH =,
    daterange("startDate", "endDate", '[]') WITH &&
  )
  WHERE ("assetId" IS NOT NULL AND "status" <> 'CANCELLED' AND "operationalStatus" NOT IN ('CANCELLED', 'REJECTED', 'HOLD_EXPIRED'));

CREATE TABLE "rental_agreement_acceptances" (
  "id" UUID NOT NULL,
  "bookingId" TEXT NOT NULL,
  "userId" UUID NOT NULL,
  "version" TEXT NOT NULL,
  "termsHash" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  CONSTRAINT "rental_agreement_acceptances_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_agreement_acceptances_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "rental_agreement_acceptances_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "rental_agreement_acceptances_version_fkey" FOREIGN KEY ("version") REFERENCES "rental_agreement_versions"("version") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "rental_agreement_acceptances_bookingId_key" ON "rental_agreement_acceptances"("bookingId");

CREATE TABLE "handover_checklists" (
  "id" UUID NOT NULL,
  "bookingId" TEXT NOT NULL,
  "phase" "ChecklistPhase" NOT NULL,
  "odometerKm" INTEGER NOT NULL,
  "fuelPercent" INTEGER NOT NULL,
  "accessoriesJson" JSONB NOT NULL,
  "damageNotes" TEXT,
  "photoRefsJson" JSONB NOT NULL,
  "inPersonIdMatched" BOOLEAN NOT NULL DEFAULT false,
  "riderAcknowledgedAt" TIMESTAMP(3),
  "staffUserId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "handover_checklists_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "handover_checklists_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "handover_checklists_bookingId_phase_key" ON "handover_checklists"("bookingId", "phase");

CREATE TABLE "payment_transactions" (
  "id" UUID NOT NULL,
  "bookingId" TEXT NOT NULL,
  "userId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "providerOrderId" TEXT,
  "providerPaymentId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "type" "PaymentTransactionType" NOT NULL,
  "amount" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" "PaymentTransactionStatus" NOT NULL DEFAULT 'CREATED',
  "failureReason" TEXT,
  "rawMeta" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_transactions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "payment_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "payment_transactions_idempotencyKey_key" ON "payment_transactions"("idempotencyKey");
CREATE INDEX "payment_transactions_bookingId_type_idx" ON "payment_transactions"("bookingId", "type");
CREATE INDEX "payment_transactions_providerOrderId_idx" ON "payment_transactions"("providerOrderId");

CREATE TABLE "payment_events" (
  "id" UUID NOT NULL,
  "transactionId" UUID,
  "provider" TEXT NOT NULL,
  "providerEventId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_events_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "payment_events_providerEventId_key" ON "payment_events"("providerEventId");

CREATE TABLE "notification_outbox" (
  "id" UUID NOT NULL,
  "userId" UUID,
  "channel" "NotificationChannel" NOT NULL,
  "template" TEXT NOT NULL,
  "recipientMasked" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "status" "NotificationStatus" NOT NULL DEFAULT 'QUEUED',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "providerRef" TEXT,
  "lastError" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_outbox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "notification_outbox_idempotencyKey_key" ON "notification_outbox"("idempotencyKey");
CREATE INDEX "notification_outbox_status_createdAt_idx" ON "notification_outbox"("status", "createdAt");

CREATE TABLE "support_tickets" (
  "id" UUID NOT NULL,
  "userId" UUID,
  "bookingId" TEXT,
  "contactName" TEXT NOT NULL,
  "contactEmail" TEXT NOT NULL,
  "contactPhone" TEXT,
  "category" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
  "priority" TEXT NOT NULL DEFAULT 'NORMAL',
  "assignedToId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_tickets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "support_tickets_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "support_tickets_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "support_tickets_status_createdAt_idx" ON "support_tickets"("status", "createdAt");
CREATE INDEX "support_tickets_userId_createdAt_idx" ON "support_tickets"("userId", "createdAt");

CREATE TABLE "support_messages" (
  "id" UUID NOT NULL,
  "ticketId" UUID NOT NULL,
  "senderUserId" UUID,
  "senderRole" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "internalNote" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "support_messages_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "support_messages_ticketId_createdAt_idx" ON "support_messages"("ticketId", "createdAt");

CREATE TABLE "audit_logs" (
  "id" UUID NOT NULL,
  "requestId" TEXT,
  "actorId" UUID,
  "actorRole" TEXT,
  "action" TEXT NOT NULL,
  "resourceType" TEXT NOT NULL,
  "resourceId" TEXT,
  "ipAddress" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "audit_logs_actorId_createdAt_idx" ON "audit_logs"("actorId", "createdAt");
CREATE INDEX "audit_logs_resourceType_resourceId_idx" ON "audit_logs"("resourceType", "resourceId");
