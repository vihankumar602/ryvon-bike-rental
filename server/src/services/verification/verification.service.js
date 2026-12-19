const crypto = require('crypto');
const prisma = require('../../db');
const config = require('../../config');
const { recordAudit } = require('../../utils/audit');
const { LEGAL_RESEARCH_METADATA } = require('../../data/foreignLicenceRules');
const documentStorage = require('../../adapters/documentStorage');
const aadhaarService = require('./aadhaar/aadhaar.service');
const dlService = require('./drivingLicense/drivingLicense.service');
const passportService = require('./passport/passport.service');
const digilockerService = require('./digilocker/digilocker.service');

const { isDateExpired } = require('./crypto.utils');

const newTxnRef = () => `KYC-${new Date().getUTCFullYear()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

function normalizeUiDocumentStatus(doc, slotVerif = null) {
  const vs = String(doc?.verificationStatus || '').toUpperCase();
  const ds = String(doc?.documentStatus || '').toUpperCase();
  const vStatus = String(slotVerif?.status || '').toUpperCase();
  const expIso = doc?.expiryDate ? new Date(doc.expiryDate).toISOString().slice(0, 10) : null;
  const verifTime = slotVerif?.updatedAt || slotVerif?.consentedAt ? new Date(slotVerif.updatedAt || slotVerif.consentedAt).getTime() : 0;
  const docTime = doc?.createdAt ? new Date(doc.createdAt).getTime() : 0;
  const replacedAfterVerif = Boolean(doc && verifTime > 0 && docTime > verifTime);

  if (!doc) {
    if (vStatus === 'VERIFIED') {
      const vExp = slotVerif?.expiresAt ? new Date(slotVerif.expiresAt).toISOString().slice(0, 10) : null;
      return vExp && isDateExpired(vExp) ? 'EXPIRED' : 'VERIFIED';
    }
    if (vStatus === 'EXPIRED') return 'EXPIRED';
    if (['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW', 'NEEDS_REVIEW'].includes(vStatus)) {
      return 'MANUAL_REVIEW_REQUIRED';
    }
    if (['PENDING_ISSUER_VERIFICATION', 'PENDING_CONFIGURATION', 'PENDING_PROVIDER', 'AUTHENTICITY_PENDING', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE'].includes(vStatus)) {
      return 'PENDING_OFFICIAL_VERIFICATION';
    }
    if (['REJECTED', 'INVALID_DOCUMENT', 'DOCUMENT_REJECTED', 'INVALID_DOCUMENT_TYPE', 'DOCUMENT_TYPE_MISMATCH', 'RESUBMISSION_REQUIRED'].includes(vStatus)) {
      return 'REJECTED';
    }
    return 'NOT_UPLOADED';
  }

  if (vs === 'EXPIRED' || ds === 'EXPIRED' || (expIso && isDateExpired(expIso))) {
    return 'EXPIRED';
  }

  const slotMismatch = Boolean(doc.expectedDocumentType && doc.detectedDocumentType && doc.expectedDocumentType !== doc.detectedDocumentType);
  if (
    slotMismatch ||
    doc.classificationStatus === 'INVALID_DOCUMENT_TYPE' ||
    doc.extractedIdentityMasked?.rejected ||
    ['REJECTED', 'INVALID_DOCUMENT', 'DOCUMENT_REJECTED', 'INVALID_DOCUMENT_TYPE', 'DOCUMENT_TYPE_MISMATCH'].includes(vs) ||
    ['INVALID_DOCUMENT', 'INVALID_DOCUMENT_TYPE', 'DOCUMENT_REJECTED', 'REJECTED'].includes(ds)
  ) {
    return 'REJECTED';
  }

  if (vs === 'VERIFIED' || ds === 'VERIFIED' || (!replacedAfterVerif && vStatus === 'VERIFIED')) {
    return 'VERIFIED';
  }

  if (vs === 'PROCESSING' || ds === 'PROCESSING') return 'PROCESSING';
  if (
    ['NEEDS_REVIEW', 'PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW'].includes(vs) ||
    ['NEEDS_REVIEW', 'PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED'].includes(ds) ||
    ['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW', 'NEEDS_REVIEW'].includes(vStatus)
  ) {
    return 'MANUAL_REVIEW_REQUIRED';
  }
  if (['VERIFICATION_FAILED', 'SERVICE_ERROR'].includes(vs) || ['VERIFICATION_FAILED', 'SERVICE_ERROR'].includes(ds)) {
    return 'REJECTED';
  }

  const wfState = String(doc.extractedIdentityMasked?.workflowState || '').toUpperCase();
  if (
    ['PENDING_CONFIGURATION', 'PENDING_ISSUER_VERIFICATION', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'AUTHENTICITY_PENDING', 'PENDING_OFFICIAL_VERIFICATION'].includes(vs) ||
    ['PENDING_VERIFICATION', 'PENDING_OFFICIAL_VERIFICATION'].includes(ds) ||
    (wfState === 'DOCUMENT_RECOGNIZED' && doc.issuerAuthenticationStatus !== 'AUTHENTICATED')
  ) {
    return 'PENDING_OFFICIAL_VERIFICATION';
  }
  if (wfState === 'DOCUMENT_RECOGNIZED' || vs === 'DOCUMENT_RECOGNIZED') {
    return 'DOCUMENT_RECOGNIZED';
  }
  if (vs === 'UPLOADED' || vs === 'DOCUMENT_UPLOADED' || ds === 'UPLOADED') {
    return 'UPLOADED';
  }

  return 'PENDING_OFFICIAL_VERIFICATION';
}

async function invalidateActiveSubmissions({ userId, reason = 'DOCUMENT_UPDATED', tx = prisma }) {
  const repo = tx?.verificationSubmission || prisma.verificationSubmission;
  if (!repo || typeof repo.updateMany !== 'function') return 0;
  try {
    const res = await repo.updateMany({
      where: { userId, status: 'SUBMITTED_FOR_REVIEW', invalidatedAt: null },
      data: {
        status: 'RESUBMISSION_REQUIRED',
        invalidatedAt: new Date(),
        invalidationReason: reason,
      },
    });
    return res?.count || 0;
  } catch {
    return 0;
  }
}

async function getCapabilities(userId) {
  const digilocker = await digilockerService.getConnectionStatus(userId);
  const sandboxActive = Boolean(!config.isProd && config.sandboxMode === true);
  return {
    sandboxMode: sandboxActive,
    demoBanner: sandboxActive ? 'DEMO MODE — SIMULATED VERIFICATION' : null,
    kycProvider: config.kycProvider,
    aadhaarOvseEnabled: config.aadhaarOvseEnabled,
    storage: documentStorage.getStorageAvailability(),
    legalMetadata: LEGAL_RESEARCH_METADATA,
    digilocker,
    aadhaar: aadhaarService.getAadhaarConfigStatus(),
    drivingLicence: dlService.getDlConfigStatus(),
    passport: passportService.getPassportConfigStatus(),
  };
}

async function createTransaction({
  userId,
  userDocumentId = null,
  verificationId = null,
  documentType,
  provider,
  status,
  consentVersion = null,
  consentRecordedAt = null,
  errorCode = null,
  errorMessage = null,
  metadata = null,
}) {
  if (!prisma.verificationTransaction || typeof prisma.verificationTransaction.create !== 'function') {
    return null;
  }
  const transactionReference = newTxnRef();
  const isTerminal = !['PROCESSING', 'DOCUMENT_UPLOADED', 'NOT_STARTED'].includes(status);
  return prisma.verificationTransaction.create({
    data: {
      userId,
      userDocumentId,
      verificationId,
      documentType,
      provider: provider || 'unconfigured',
      transactionReference,
      status,
      consentVersion,
      consentRecordedAt,
      completedAt: isTerminal ? new Date() : null,
      errorCode,
      errorMessage,
      metadata,
    },
  });
}

async function completeTransaction(txnId, { status, provider, errorCode = null, errorMessage = null, metadata = null }) {
  if (!txnId || !prisma.verificationTransaction || typeof prisma.verificationTransaction.update !== 'function') {
    return null;
  }
  return prisma.verificationTransaction.update({
    where: { id: txnId },
    data: {
      status,
      ...(provider ? { provider } : {}),
      completedAt: new Date(),
      errorCode,
      errorMessage,
      metadata,
    },
  });
}

async function updateDocumentOutcome(userId, documentId, outcome, extra = {}) {
  if (!documentId || !prisma.verificationDocument || typeof prisma.verificationDocument.updateMany !== 'function') {
    return null;
  }
  const expiresAtDate = outcome.expiresAt ? new Date(`${outcome.expiresAt}T00:00:00Z`) : null;
  const isVerified = outcome.status === 'VERIFIED';
  const isExpired = outcome.status === 'EXPIRED';
  const isRejected = ['REJECTED', 'INVALID_DOCUMENT', 'DOCUMENT_REJECTED', 'INVALID_DOCUMENT_TYPE', 'RESUBMISSION_REQUIRED'].includes(outcome.status);
  const rejectionReason = (isExpired || isRejected)
    ? outcome.message || outcome.reasonCode
    : null;
  const docStatusValue = isVerified
    ? 'VERIFIED'
    : isExpired
      ? 'EXPIRED'
      : isRejected
        ? 'INVALID_DOCUMENT'
        : outcome.status === 'NEEDS_REVIEW' || outcome.status === 'VERIFICATION_FAILED'
          ? 'VERIFICATION_FAILED'
          : 'PENDING_VERIFICATION';
  const issuerAuth = isVerified ? 'AUTHENTICATED' : isExpired ? 'EXPIRED' : isRejected ? 'FAILED' : 'PENDING_VERIFICATION';

  return prisma.verificationDocument.updateMany({
    where: { id: documentId, userId, deletedAt: null },
    data: {
      verificationStatus: outcome.status === 'INVALID_DOCUMENT' ? 'REJECTED' : outcome.status,
      documentStatus: docStatusValue,
      authenticityStatus: docStatusValue,
      issuerAuthenticationStatus: issuerAuth,
      issuingAuthority: outcome.issuingAuthority || outcome.providerName || undefined,
      verificationMethod: extra.method || outcome.method || undefined,
      verificationTimestamp: new Date(),
      maskedDocumentReference: outcome.maskedReference || undefined,
      provider: outcome.providerName || null,
      providerReference: outcome.providerRef || null,
      verifiedAt: isVerified ? new Date() : null,
      expiryDate: expiresAtDate && !Number.isNaN(expiresAtDate.getTime()) ? expiresAtDate : null,
      rejectionReason,
      extractedIdentityMasked: outcome.extractedIdentityMasked || undefined,
    },
  });
}

const TRANSIENT_NON_DOWNGRADING_STATUSES = new Set([
  'DOCUMENT_UPLOADED',
  'DOCUMENT_RECOGNIZED',
  'PROCESSING',
  'AUTHENTICITY_PENDING',
  'PENDING_ISSUER_VERIFICATION',
  'PENDING_MANUAL_REVIEW',
  'PENDING_PROVIDER',
  'PENDING_CONFIGURATION',
  'TEMPORARILY_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'VERIFICATION_UNAVAILABLE',
  'NEEDS_MANUAL_REVIEW',
]);

async function upsertVerificationOutcome({
  userId,
  kind,
  riderResidency,
  issuingCountry,
  documentType,
  outcome,
  consentVersion,
  consentPurpose,
  forceRecalculate = false,
}) {
  if (!forceRecalculate && prisma.riderVerification && typeof prisma.riderVerification.findUnique === 'function') {
    const existing = await prisma.riderVerification.findUnique({
      where: { userId_kind: { userId, kind } },
    }).catch(() => null);
    if (existing && existing.status === 'VERIFIED' && TRANSIENT_NON_DOWNGRADING_STATUSES.has(outcome.status)) {
      return existing;
    }
  }

  const consentedAt = new Date();
  const validFromDate = outcome.validFrom ? new Date(`${outcome.validFrom}T00:00:00Z`) : null;
  const expiresAtDate = outcome.expiresAt ? new Date(`${outcome.expiresAt}T00:00:00Z`) : null;
  const safeValidFrom = validFromDate && !Number.isNaN(validFromDate.getTime()) ? validFromDate : null;
  const safeExpiresAt = expiresAtDate && !Number.isNaN(expiresAtDate.getTime()) ? expiresAtDate : null;

  return prisma.riderVerification.upsert({
    where: { userId_kind: { userId, kind } },
    create: {
      userId,
      kind,
      status: outcome.status,
      riderResidency,
      issuingCountry: String(issuingCountry || 'IN').toUpperCase(),
      documentType,
      documentRefMasked: outcome.maskedReference || 'VAULT_DOC',
      licenceClass: outcome.licenceClass || null,
      validFrom: safeValidFrom,
      expiresAt: safeExpiresAt,
      providerName: outcome.providerName || 'unconfigured',
      providerRef: outcome.providerRef || null,
      consentVersion,
      consentPurpose,
      consentedAt,
      reasonCode: outcome.reasonCode || null,
      reviewerNotes: outcome.message || null,
      inPersonMatchRequired: true,
    },
    update: {
      status: outcome.status,
      riderResidency,
      issuingCountry: String(issuingCountry || 'IN').toUpperCase(),
      documentType,
      documentRefMasked: outcome.maskedReference || 'VAULT_DOC',
      licenceClass: outcome.licenceClass || null,
      validFrom: safeValidFrom,
      expiresAt: safeExpiresAt,
      providerName: outcome.providerName || 'unconfigured',
      providerRef: outcome.providerRef || null,
      consentVersion,
      consentPurpose,
      consentedAt,
      reasonCode: outcome.reasonCode || null,
      reviewerNotes: outcome.message || null,
    },
  });
}

async function verifyAadhaar({ req, input }) {
  const user = req.user;
  const txn = await createTransaction({
    userId: user.id,
    userDocumentId: input.documentId || null,
    documentType: 'AADHAAR',
    provider: input.method || 'OFFLINE_XML',
    status: 'PROCESSING',
    consentVersion: input.consentVersion,
    consentRecordedAt: input.consentGiven ? new Date() : null,
  });

  const outcome = await aadhaarService.authenticateAadhaar({
    user,
    method: input.method,
    xmlContent: input.xmlContent,
    zipBase64: input.zipBase64,
    shareCode: input.shareCode,
    qrPayload: input.qrPayload,
    vidOrToken: input.vidOrToken,
    consentGiven: input.consentGiven,
    consentVersion: input.consentVersion,
    transactionRef: txn?.transactionReference || newTxnRef(),
    expectedDob: input.dateOfBirth,
  });

  const record = await upsertVerificationOutcome({
    userId: user.id,
    kind: 'IDENTITY',
    riderResidency: 'INDIAN',
    issuingCountry: 'IN',
    documentType: input.method === 'DIGILOCKER' ? 'DIGILOCKER_AADHAAR' : 'AADHAAR_OFFLINE_XML',
    forceRecalculate: ['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status),
    outcome,
    consentVersion: input.consentVersion,
    consentPurpose: input.consentPurpose,
  });

  await updateDocumentOutcome(user.id, input.documentId, outcome, { method: input.method });
  if (['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status)) {
    await invalidateActiveSubmissions({ userId: user.id, reason: 'AADHAAR_REVERIFIED' });
  }
  await completeTransaction(txn?.id, {
    status: outcome.status,
    provider: outcome.providerName,
    errorCode: outcome.status === 'VERIFIED' ? null : outcome.reasonCode,
    errorMessage: outcome.status === 'VERIFIED' ? null : outcome.message,
    metadata: { verificationId: record.id, method: input.method },
  });

  await recordAudit({
    req,
    action: 'KYC_AADHAAR_VERIFICATION',
    resourceType: 'RiderVerification',
    resourceId: record.id,
    metadata: {
      method: input.method,
      status: outcome.status,
      reasonCode: outcome.reasonCode,
      provider: outcome.providerName,
    },
  });

  return { record, outcome, transactionRef: txn?.transactionReference || null };
}

async function verifyDrivingLicence({ req, input }) {
  const user = req.user;
  const txn = await createTransaction({
    userId: user.id,
    userDocumentId: input.documentId || null,
    documentType: 'DRIVING_LICENCE',
    provider: input.method || config.dlProvider || 'unconfigured',
    status: 'PROCESSING',
    consentVersion: input.consentVersion,
    consentRecordedAt: input.consentGiven ? new Date() : null,
  });

  const outcome = await dlService.authenticateDrivingLicence({
    user,
    method: input.method,
    licenceNumber: input.licenceNumber,
    qrPayload: input.qrPayload,
    dateOfBirth: input.dateOfBirth,
    consentGiven: input.consentGiven,
    consentVersion: input.consentVersion,
  });

  const record = await upsertVerificationOutcome({
    userId: user.id,
    kind: 'DRIVING_LICENCE',
    riderResidency: 'INDIAN',
    issuingCountry: 'IN',
    documentType: input.method === 'DIGILOCKER' ? 'DIGILOCKER_DL' : 'DRIVING_LICENCE',
    forceRecalculate: ['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status),
    outcome,
    consentVersion: input.consentVersion,
    consentPurpose: input.consentPurpose,
  });

  await updateDocumentOutcome(user.id, input.documentId, outcome, { method: input.method });
  if (['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status)) {
    await invalidateActiveSubmissions({ userId: user.id, reason: 'DRIVING_LICENCE_REVERIFIED' });
  }
  await completeTransaction(txn?.id, {
    status: outcome.status,
    provider: outcome.providerName,
    errorCode: outcome.status === 'VERIFIED' ? null : outcome.reasonCode,
    errorMessage: outcome.status === 'VERIFIED' ? null : outcome.message,
    metadata: { verificationId: record.id, method: input.method },
  });

  await recordAudit({
    req,
    action: 'KYC_DRIVING_LICENCE_VERIFICATION',
    resourceType: 'RiderVerification',
    resourceId: record.id,
    metadata: {
      method: input.method,
      status: outcome.status,
      reasonCode: outcome.reasonCode,
      provider: outcome.providerName,
    },
  });

  return { record, outcome, transactionRef: txn?.transactionReference || null };
}

async function verifyPassport({ req, input }) {
  const user = req.user;
  const nationality = String(input.nationality || 'INTL').toUpperCase();
  const txn = await createTransaction({
    userId: user.id,
    userDocumentId: input.documentId || null,
    documentType: 'PASSPORT',
    provider: input.method || config.passportProvider || 'manual_passport_review',
    status: 'PROCESSING',
    consentVersion: input.consentVersion,
    consentRecordedAt: input.consentGiven ? new Date() : null,
  });

  const outcome = await passportService.authenticatePassport({
    user,
    method: input.method,
    passportNumber: input.passportNumber,
    nationality,
    dateOfBirth: input.dateOfBirth,
    expiryDate: input.expiryDate,
    consentGiven: input.consentGiven,
    consentVersion: input.consentVersion,
  });

  const record = await upsertVerificationOutcome({
    userId: user.id,
    kind: 'IDENTITY',
    riderResidency: nationality === 'IN' ? 'INDIAN' : 'FOREIGN',
    issuingCountry: nationality,
    documentType: 'PASSPORT',
    forceRecalculate: ['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status),
    outcome,
    consentVersion: input.consentVersion,
    consentPurpose: input.consentPurpose,
  });

  await updateDocumentOutcome(user.id, input.documentId, outcome, { method: input.method });
  if (['VERIFIED', 'REJECTED', 'EXPIRED'].includes(outcome.status)) {
    await invalidateActiveSubmissions({ userId: user.id, reason: 'PASSPORT_REVERIFIED' });
  }
  await completeTransaction(txn?.id, {
    status: outcome.status,
    provider: outcome.providerName,
    errorCode: outcome.status === 'VERIFIED' ? null : outcome.reasonCode,
    errorMessage: outcome.status === 'VERIFIED' ? null : outcome.message,
    metadata: { verificationId: record.id, nationality, method: input.method },
  });

  await recordAudit({
    req,
    action: 'KYC_PASSPORT_VERIFICATION',
    resourceType: 'RiderVerification',
    resourceId: record.id,
    metadata: {
      method: input.method,
      nationality,
      status: outcome.status,
      reasonCode: outcome.reasonCode,
      provider: outcome.providerName,
    },
  });

  return { record, outcome, transactionRef: txn?.transactionReference || null };
}

module.exports = {
  getCapabilities,
  createTransaction,
  completeTransaction,
  updateDocumentOutcome,
  upsertVerificationOutcome,
  invalidateActiveSubmissions,
  normalizeUiDocumentStatus,
  verifyAadhaar,
  verifyDrivingLicence,
  verifyPassport,
};
