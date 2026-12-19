-- Additive enum expansion for granular document verification workflow states.
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'UPLOADED';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'PENDING_ISSUER_VERIFICATION';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'DOCUMENT_TYPE_MISMATCH';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'DOCUMENT_REJECTED';
