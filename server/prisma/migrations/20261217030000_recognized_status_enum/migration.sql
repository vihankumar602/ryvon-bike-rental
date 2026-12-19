-- Additive enum values for granular document recognition and availability states (safe idempotent Postgres DDL)
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'NOT_UPLOADED';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'DOCUMENT_RECOGNIZED';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'VERIFICATION_UNAVAILABLE';
