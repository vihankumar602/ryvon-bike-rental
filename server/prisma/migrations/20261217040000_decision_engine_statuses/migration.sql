-- Additive enum values for 9-layer verification decision engine
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'AUTHENTICITY_PENDING';
ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'MANUAL_REVIEW_REQUIRED';
