const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const prisma = require('../db');
const config = require('../config');
const logger = require('../utils/logger');
const { AppError, badRequest, notFound, serviceUnavailable } = require('../utils/errors');
const { isDateExpired } = require('../services/verification/crypto.utils');
const { inspectUploadedGovernmentDocument } = require('../services/verification/inspection/documentAuthenticity.service');
const { verifyUniversalQr, buildStructuredQrAuthSummary } = require('../services/verification/inspection/universalQrVerification.service');
const {
  slotSpecificInvalidMessage,
  toExpectedDocumentType,
  toCanonicalDocumentType,
} = require('../services/verification/inspection/documentClassifier.service');
const { evaluateSandboxDemo } = require('../services/verification/sandboxDemo.service');

const UPLOAD_SLOT_LOCKS = new Map();

async function withUploadSlotLock(userId, slotKey, taskFn) {
  const lockKey = `${String(userId || 'anon')}:${String(slotKey || 'AUTO')}`;
  const prev = UPLOAD_SLOT_LOCKS.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  UPLOAD_SLOT_LOCKS.set(lockKey, chained);
  await prev;
  try {
    return await taskFn();
  } finally {
    release();
    if (UPLOAD_SLOT_LOCKS.get(lockKey) === chained) {
      UPLOAD_SLOT_LOCKS.delete(lockKey);
    }
  }
}
const { recordAudit } = require('../utils/audit');
const { evaluateForeignLicenceRule } = require('../data/foreignLicenceRules');
const {
  maskDocumentRef,
  verifyIndianDrivingLicence,
  verifyAadhaarOfflineXmlBoundary,
} = require('../adapters/kycProvider');
const documentStorage = require('../adapters/documentStorage');
const { dispatchNotification } = require('../adapters/notificationProvider');
const verificationService = require('../services/verification/verification.service');
const digilockerService = require('../services/verification/digilocker/digilocker.service');
const dlService = require('../services/verification/drivingLicense/drivingLicense.service');
const { DrivingLicenceVerificationService } = require('../services/verification/drivingLicenceVerification.service');
const passportService = require('../services/verification/passport/passport.service');

const STATUS_HTTP_MAP = {
  REJECTED: 200,
  DOCUMENT_REJECTED: 400,
  DOCUMENT_TYPE_MISMATCH: 400,
  EXPIRED: 200,
  VERIFIED: 200,
  DOCUMENT_RECOGNIZED: 200,
  AUTHENTICITY_PENDING: 200,
  MANUAL_REVIEW_REQUIRED: 200,
  NOT_UPLOADED: 200,
  PENDING_MANUAL_REVIEW: 200,
  PENDING_ISSUER_VERIFICATION: 200,
  PENDING_CONFIGURATION: 503,
  TEMPORARILY_UNAVAILABLE: 503,
  PROVIDER_UNAVAILABLE: 503,
  VERIFICATION_UNAVAILABLE: 503,
};

async function reconcileDocumentInspection(doc, user) {
  if (!doc) return doc;
  const meta = doc.extractedIdentityMasked || null;
  if (meta && meta.inspectorVersion === 3) {
    return doc;
  }

  let inspection = null;
  const storageAvail = documentStorage.getStorageAvailability();
  if (storageAvail.provider === 'local_private' && doc.storageKey) {
    try {
      const rawBuffer = documentStorage.readLocalVaultBytes(doc.storageKey);
      if (rawBuffer) {
        inspection = await inspectUploadedGovernmentDocument({
          rawBuffer,
          declaredMime: doc.mimeType,
          originalName: doc.originalName,
          documentKind: doc.documentKind,
          user,
        });
      }
    } catch {
      inspection = null;
    }
  }

  if (inspection && inspection.accepted) {
    const nextMeta = inspection.extractedIdentityMasked;
    const cryptoOk = Boolean(inspection.cryptographicProof === true && inspection.status === 'VERIFIED');
    const nextDocStatus = cryptoOk ? 'VERIFIED' : 'DOCUMENT_UPLOADED';
    const expectedType = inspection.expectedDocumentType || toExpectedDocumentType(doc.documentKind);
    const detectedType = inspection.detectedDocumentType || toCanonicalDocumentType(nextMeta?.detectedType);
    const nextMethod = nextMeta?.verificationMethod || 'INSPECTION';
    const nextIssuerAuth = cryptoOk ? 'AUTHENTICATED' : 'PENDING';
    const verifiedTs = new Date();
    await prisma.verificationDocument.updateMany({
      where: { id: doc.id, userId: user.id },
      data: {
        verificationStatus: nextDocStatus,
        expectedDocumentType: expectedType,
        detectedDocumentType: detectedType,
        documentStatus: cryptoOk ? 'VERIFIED' : 'PENDING',
        verificationMethod: nextMethod,
        issuerAuthenticationStatus: nextIssuerAuth,
        verificationTimestamp: verifiedTs,
        provider: cryptoOk ? (inspection.providerName || doc.provider) : doc.provider,
        providerReference: cryptoOk ? (inspection.providerRef || doc.providerReference) : doc.providerReference,
        verifiedAt: cryptoOk ? (doc.verifiedAt || verifiedTs) : doc.verifiedAt,
        rejectionReason: null,
        extractedIdentityMasked: nextMeta,
      },
    }).catch(() => {});
    return {
      ...doc,
      verificationStatus: nextDocStatus,
      expectedDocumentType: expectedType,
      detectedDocumentType: detectedType,
      documentStatus: cryptoOk ? 'VERIFIED' : 'PENDING',
      verificationMethod: nextMethod,
      issuerAuthenticationStatus: nextIssuerAuth,
      verificationTimestamp: verifiedTs,
      rejectionReason: null,
      extractedIdentityMasked: nextMeta,
    };
  }

  const message =
    (inspection && inspection.message) ||
    slotSpecificInvalidMessage(
      doc.documentKind,
      'This previously uploaded file failed document validation.'
    );
  const reasonCode = (inspection && inspection.reasonCode) || 'UNVALIDATED_DOCUMENT';
  const workflowState = (inspection && inspection.workflowState) || 'DOCUMENT_TYPE_MISMATCH';
  const expectedType = (inspection && inspection.expectedDocumentType) || toExpectedDocumentType(doc.documentKind);
  const detectedType = (inspection && inspection.detectedDocumentType) || toCanonicalDocumentType(inspection?.details?.detectedType);
  const mappedDbStatus = inspection?.needsReview ? 'NEEDS_REVIEW' : workflowState === 'DOCUMENT_TYPE_MISMATCH' ? 'INVALID_DOCUMENT_TYPE' : 'REJECTED';
  const verifiedTs = new Date();
  const nextMeta = {
    inspectorVersion: 3,
    rejected: true,
    workflowState,
    reasonCode,
    expectedDocumentType: expectedType,
    detectedDocumentType: detectedType,
    detectedType: inspection?.details?.detectedType || 'UNKNOWN',
    message,
  };

  await prisma.verificationDocument.updateMany({
    where: { id: doc.id, userId: user.id },
    data: {
      verificationStatus: 'REJECTED',
      expectedDocumentType: expectedType,
      detectedDocumentType: detectedType,
      documentStatus: mappedDbStatus,
      issuerAuthenticationStatus: 'FAILED',
      verificationTimestamp: verifiedTs,
      rejectionReason: message,
      extractedIdentityMasked: nextMeta,
    },
  }).catch(() => {});

  return {
    ...doc,
    verificationStatus: 'REJECTED',
    expectedDocumentType: expectedType,
    detectedDocumentType: detectedType,
    documentStatus: mappedDbStatus,
    issuerAuthenticationStatus: 'FAILED',
    verificationTimestamp: verifiedTs,
    rejectionReason: message,
    extractedIdentityMasked: nextMeta,
  };
}

const newSubmissionRef = () => `SUB-${new Date().getUTCFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

function pickLatestDocForKinds(documents, kinds) {
  for (const kind of kinds) {
    const match = documents.find((d) => d.documentKind === kind);
    if (match) return match;
  }
  return null;
}

function buildVerificationSummaryForResidency({ residency, verifications, documents, activeSubmission }) {
  const isForeign = residency === 'FOREIGN';
  const dlKinds = isForeign ? ['FOREIGN_DRIVING_LICENCE', 'DRIVING_LICENCE_FRONT'] : ['DRIVING_LICENCE_FRONT'];
  const idKinds = isForeign ? ['PASSPORT'] : ['AADHAAR_CARD'];

  const dlDoc = pickLatestDocForKinds(documents, dlKinds);
  const idDoc = pickLatestDocForKinds(documents, idKinds);

  const rawDlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE') || null;
  const rawIdVerif = verifications.find((v) => v.kind === 'IDENTITY') || null;
  const dlVerif = rawDlVerif && (!rawDlVerif.riderResidency || rawDlVerif.riderResidency === residency) ? rawDlVerif : null;
  const idVerif = rawIdVerif && (!rawIdVerif.riderResidency || rawIdVerif.riderResidency === residency) ? rawIdVerif : null;

  const dlStatus = verificationService.normalizeUiDocumentStatus(dlDoc, dlVerif);
  const idStatus = verificationService.normalizeUiDocumentStatus(idDoc, idVerif);

  const verifiedCount = (dlStatus === 'VERIFIED' ? 1 : 0) + (idStatus === 'VERIFIED' ? 1 : 0);
  const progressLabel =
    verifiedCount === 2
      ? '2/2 — All documents verified'
      : verifiedCount === 1
        ? '1/2 — One document verified'
        : '0/2 — No documents verified';

  const missingOrUnverified = [];
  if (dlStatus !== 'VERIFIED') {
    missingOrUnverified.push(`Driving Licence (${dlStatus})`);
  }
  if (idStatus !== 'VERIFIED') {
    missingOrUnverified.push(`${isForeign ? 'Passport' : 'Aadhaar Card'} (${idStatus})`);
  }

  const subMatchesResidency = Boolean(
    activeSubmission &&
      activeSubmission.status === 'SUBMITTED_FOR_REVIEW' &&
      !activeSubmission.invalidatedAt &&
      (!activeSubmission.riderResidency || activeSubmission.riderResidency === residency)
  );

  return {
    riderResidency: residency,
    verifiedCount,
    totalRequired: 2,
    progressLabel,
    readyToSubmit: verifiedCount === 2 && !subMatchesResidency,
    alreadySubmitted: subMatchesResidency,
    missingOrUnverified,
    drivingLicence: {
      documentId: dlDoc?.id || null,
      documentKind: dlDoc?.documentKind || dlKinds[0],
      status: dlStatus,
      rawStatus: dlDoc?.verificationStatus || dlVerif?.status || 'NOT_STARTED',
      originalName: dlDoc?.originalName || null,
      maskedReference: dlDoc?.maskedDocumentReference || dlDoc?.extractedIdentityMasked?.maskedReference || dlVerif?.documentRefMasked || null,
      issuingAuthority: dlDoc?.issuingAuthority || dlDoc?.provider || dlVerif?.providerName || null,
      verificationMethod: dlDoc?.verificationMethod || dlDoc?.extractedIdentityMasked?.verificationMethod || dlVerif?.documentType || null,
      lastVerifiedAt: dlDoc?.verifiedAt || dlDoc?.verificationTimestamp || dlVerif?.updatedAt || null,
      expiresAt: dlDoc?.expiryDate || dlVerif?.expiresAt || null,
      rejectionReason: dlDoc?.rejectionReason || (dlStatus === 'INVALID_DOCUMENT' || dlStatus === 'EXPIRED' ? dlVerif?.reviewerNotes : null) || null,
    },
    identity: {
      documentId: idDoc?.id || null,
      documentKind: idDoc?.documentKind || idKinds[0],
      status: idStatus,
      rawStatus: idDoc?.verificationStatus || idVerif?.status || 'NOT_STARTED',
      originalName: idDoc?.originalName || null,
      maskedReference: idDoc?.maskedDocumentReference || idDoc?.extractedIdentityMasked?.maskedReference || idVerif?.documentRefMasked || null,
      issuingAuthority: idDoc?.issuingAuthority || idDoc?.provider || idVerif?.providerName || null,
      verificationMethod: idDoc?.verificationMethod || idDoc?.extractedIdentityMasked?.verificationMethod || idVerif?.documentType || null,
      lastVerifiedAt: idDoc?.verifiedAt || idDoc?.verificationTimestamp || idVerif?.updatedAt || null,
      expiresAt: idDoc?.expiryDate || idVerif?.expiresAt || null,
      rejectionReason: idDoc?.rejectionReason || (idStatus === 'INVALID_DOCUMENT' || idStatus === 'EXPIRED' ? idVerif?.reviewerNotes : null) || null,
    },
    submission: subMatchesResidency
      ? {
          id: activeSubmission.id,
          referenceId: activeSubmission.submissionReference,
          submissionReference: activeSubmission.submissionReference,
          status: activeSubmission.status,
          riderResidency: activeSubmission.riderResidency,
          drivingLicenceDocId: activeSubmission.drivingLicenceDocId,
          identityDocId: activeSubmission.identityDocId,
          submittedAt: activeSubmission.submittedAt,
        }
      : null,
  };
}

async function fetchActiveSubmissionForUser(userId) {
  if (!prisma.verificationSubmission || typeof prisma.verificationSubmission.findFirst !== 'function') {
    return null;
  }
  return prisma.verificationSubmission
    .findFirst({
      where: { userId, status: 'SUBMITTED_FOR_REVIEW', invalidatedAt: null },
      orderBy: { submittedAt: 'desc' },
    })
    .catch(() => null);
}

function isMatchingVerificationForDocKind(verif, documentKind) {
  if (!verif) return false;
  const isDlDoc = ['DRIVING_LICENCE_FRONT', 'DRIVING_LICENCE_BACK', 'FOREIGN_DRIVING_LICENCE'].includes(documentKind);
  if (isDlDoc) {
    if (verif.kind !== 'DRIVING_LICENCE') return false;
    if (documentKind === 'FOREIGN_DRIVING_LICENCE' && verif.riderResidency && verif.riderResidency !== 'FOREIGN') return false;
    if (documentKind !== 'FOREIGN_DRIVING_LICENCE' && verif.riderResidency === 'FOREIGN') return false;
    return true;
  }
  if (verif.kind !== 'IDENTITY') return false;
  if (documentKind === 'PASSPORT') {
    return verif.documentType === 'PASSPORT' || verif.riderResidency === 'FOREIGN';
  }
  if (documentKind === 'AADHAAR_CARD') {
    return verif.documentType !== 'PASSPORT' && (!verif.riderResidency || verif.riderResidency === 'INDIAN');
  }
  return true;
}

async function getMyVerification(req, res) {
  const [verifications, rawDocuments, capabilities, activeSubmission] = await Promise.all([
    prisma.riderVerification.findMany({
      where: { userId: req.user.id },
      orderBy: { kind: 'asc' },
    }),
    prisma.verificationDocument.findMany({
      where: { userId: req.user.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        documentKind: true,
        storageKey: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        malwareScanStatus: true,
        metadataStripped: true,
        verificationStatus: true,
        expectedDocumentType: true,
        detectedDocumentType: true,
        documentStatus: true,
        classificationStatus: true,
        authenticityStatus: true,
        classificationConfidence: true,
        classificationEvidence: true,
        maskedDocumentReference: true,
        isSandboxSimulation: true,
        verificationMethod: true,
        issuerAuthenticationStatus: true,
        issuingAuthority: true,
        inspectionStatus: true,
        submissionId: true,
        verificationTimestamp: true,
        provider: true,
        providerReference: true,
        verifiedAt: true,
        expiryDate: true,
        rejectionReason: true,
        extractedIdentityMasked: true,
        retentionUntil: true,
        createdAt: true,
      },
    }),
    verificationService.getCapabilities(req.user.id),
    fetchActiveSubmissionForUser(req.user.id),
  ]);

  // Part 7 Rule 8: Expired documents/verifications must never remain VERIFIED
  const nowIso = new Date().toISOString().slice(0, 10);
  for (const v of verifications) {
    const expStr = v.expiresAt ? new Date(v.expiresAt).toISOString().slice(0, 10) : null;
    if (v.status === 'VERIFIED' && expStr && isDateExpired(expStr) && expStr < nowIso) {
      v.status = 'EXPIRED';
      v.reasonCode = 'DOCUMENT_EXPIRED';
      if (prisma.riderVerification && typeof prisma.riderVerification.updateMany === 'function') {
        await prisma.riderVerification.updateMany({
          where: { id: v.id, userId: req.user.id },
          data: { status: 'EXPIRED', reasonCode: 'DOCUMENT_EXPIRED' },
        }).catch(() => {});
      }
    }
  }

  const documents = [];
  for (const d of rawDocuments) {
    let checked = await reconcileDocumentInspection(d, req.user);
    const docExp = checked.expiryDate ? new Date(checked.expiryDate).toISOString().slice(0, 10) : null;
    if (checked.verificationStatus === 'VERIFIED' && docExp && isDateExpired(docExp) && docExp < nowIso) {
      checked = {
        ...checked,
        verificationStatus: 'EXPIRED',
        rejectionReason: 'Document expired and must be replaced with a current valid document.',
      };
      await prisma.verificationDocument.updateMany({
        where: { id: checked.id, userId: req.user.id },
        data: { verificationStatus: 'EXPIRED', rejectionReason: checked.rejectionReason },
      }).catch(() => {});
    }
    const { storageKey: _omitStorageKey, ...safeDoc } = checked;
    const matchingVerif = verifications.find((v) => isMatchingVerificationForDocKind(v, safeDoc.documentKind)) || null;
    safeDoc.uiStatus = verificationService.normalizeUiDocumentStatus(safeDoc, matchingVerif);
    documents.push(safeDoc);
  }

  const documentSummaries = documents.map((d) => ({
    id: d.id,
    documentType: d.documentKind,
    expectedDocumentType: d.expectedDocumentType || toExpectedDocumentType(d.documentKind),
    documentTypeExpected: d.expectedDocumentType || toExpectedDocumentType(d.documentKind),
    detectedDocumentType: d.detectedDocumentType || d.extractedIdentityMasked?.detectedDocumentType || toCanonicalDocumentType(d.extractedIdentityMasked?.detectedType),
    documentTypeDetected: d.detectedDocumentType || d.extractedIdentityMasked?.detectedDocumentType || toCanonicalDocumentType(d.extractedIdentityMasked?.detectedType),
    classificationStatus: d.classificationStatus || (d.extractedIdentityMasked?.rejected ? 'INVALID_DOCUMENT_TYPE' : 'MATCHED'),
    authenticityStatus: d.authenticityStatus || d.documentStatus || d.verificationStatus,
    classificationConfidence: d.classificationConfidence ?? d.extractedIdentityMasked?.confidenceScore ?? null,
    classificationEvidence: d.classificationEvidence || d.extractedIdentityMasked?.classificationEvidence || [],
    classificationReason: d.extractedIdentityMasked?.classificationReason || null,
    maskedDocumentReference: d.maskedDocumentReference || d.extractedIdentityMasked?.maskedReference || null,
    isSandboxSimulation: Boolean(d.isSandboxSimulation),
    documentStatus: d.documentStatus || d.verificationStatus,
    uiStatus: d.uiStatus || verificationService.normalizeUiDocumentStatus(d, null),
    verificationMethod: d.verificationMethod || d.extractedIdentityMasked?.verificationMethod || null,
    issuerAuthenticationStatus: d.issuerAuthenticationStatus || (d.verificationStatus === 'VERIFIED' ? 'AUTHENTICATED' : 'PENDING'),
    issuerVerificationStatus: d.issuerAuthenticationStatus || (d.verificationStatus === 'VERIFIED' ? 'AUTHENTICATED' : 'PENDING'),
    issuingAuthority: d.issuingAuthority || d.provider || null,
    verificationTimestamp: d.verificationTimestamp || d.verifiedAt || d.createdAt,
    submissionId: d.submissionId || null,
    uploadStatus: d.extractedIdentityMasked?.rejected ? 'REJECTED' : 'UPLOADED',
    inspectionStatus: d.inspectionStatus || (d.extractedIdentityMasked?.rejected
      ? (d.extractedIdentityMasked?.workflowState || 'DOCUMENT_TYPE_MISMATCH')
      : 'PASSED'),
    verificationStatus: d.verificationStatus,
    provider: d.provider || null,
    providerReference: d.providerReference || null,
    verifiedAt: d.verifiedAt || null,
    expiryDate: d.expiryDate || null,
    rejectionReason: d.rejectionReason || null,
    verificationReason: d.rejectionReason || null,
  }));

  let transactions = [];
  if (prisma.verificationTransaction && typeof prisma.verificationTransaction.findMany === 'function') {
    transactions = await prisma.verificationTransaction.findMany({
      where: { userId: req.user.id },
      orderBy: { initiatedAt: 'desc' },
      take: 20,
      select: {
        id: true,
        userDocumentId: true,
        documentType: true,
        provider: true,
        transactionReference: true,
        status: true,
        initiatedAt: true,
        completedAt: true,
        errorCode: true,
        errorMessage: true,
        metadata: true,
      },
    });
  }

  const dlVerifRec = verifications.find((v) => v.kind === 'DRIVING_LICENCE') || null;
  const latestDlTxn = transactions.find((t) => String(t.documentType || '').includes('DRIVING_LICENCE')) || null;
  const drivingLicenceSummary = dlVerifRec
    ? {
        verificationMethod: latestDlTxn?.metadata?.verificationMethod || dlVerifRec.documentType || 'DRIVING_LICENCE',
        processingStatus: latestDlTxn?.metadata?.processingStatus || dlVerifRec.reasonCode || dlVerifRec.status,
        issuingAuthority: latestDlTxn?.metadata?.issuingAuthority || dlVerifRec.providerName || null,
        maskedReference: dlVerifRec.documentRefMasked || null,
        verificationResult: latestDlTxn?.metadata?.strictStatus || dlVerifRec.status,
        reason: dlVerifRec.reviewerNotes || latestDlTxn?.errorMessage || null,
        reasonCode: dlVerifRec.reasonCode || null,
        lastVerificationAt: latestDlTxn?.completedAt || dlVerifRec.updatedAt || dlVerifRec.consentedAt || null,
        expiresAt: dlVerifRec.expiresAt || null,
      }
    : null;

  const summaryByResidency = {
    INDIAN: buildVerificationSummaryForResidency({ residency: 'INDIAN', verifications, documents, activeSubmission }),
    FOREIGN: buildVerificationSummaryForResidency({ residency: 'FOREIGN', verifications, documents, activeSubmission }),
  };

  res.json({
    data: {
      verifications,
      documents,
      documentSummaries,
      transactions,
      capabilities,
      drivingLicenceSummary,
      submission: activeSubmission
        ? {
            id: activeSubmission.id,
            referenceId: activeSubmission.submissionReference,
            submissionReference: activeSubmission.submissionReference,
            status: activeSubmission.status,
            riderResidency: activeSubmission.riderResidency,
            drivingLicenceDocId: activeSubmission.drivingLicenceDocId,
            identityDocId: activeSubmission.identityDocId,
            submittedAt: activeSubmission.submittedAt,
          }
        : null,
      verificationSummary: summaryByResidency,
    },
  });
}

async function getVerificationStatusHandler(req, res) {
  const residency = String(req.query?.residency || 'INDIAN').toUpperCase() === 'FOREIGN' ? 'FOREIGN' : 'INDIAN';
  const [verifications, rawDocuments, activeSubmission] = await Promise.all([
    prisma.riderVerification.findMany({ where: { userId: req.user.id }, orderBy: { kind: 'asc' } }),
    prisma.verificationDocument.findMany({ where: { userId: req.user.id, deletedAt: null }, orderBy: { createdAt: 'desc' } }),
    fetchActiveSubmissionForUser(req.user.id),
  ]);
  const documents = [];
  for (const d of rawDocuments) {
    const checked = await reconcileDocumentInspection(d, req.user);
    const { storageKey: _omitStorageKey, ...safeDoc } = checked;
    documents.push(safeDoc);
  }
  const summary = buildVerificationSummaryForResidency({ residency, verifications, documents, activeSubmission });
  return res.json({ data: summary });
}

async function listMyTransactions(req, res) {
  if (!prisma.verificationTransaction || typeof prisma.verificationTransaction.findMany !== 'function') {
    return res.json({ data: [] });
  }
  const items = await prisma.verificationTransaction.findMany({
    where: { userId: req.user.id },
    orderBy: { initiatedAt: 'desc' },
    take: 50,
    select: {
      id: true,
      userDocumentId: true,
      verificationId: true,
      documentType: true,
      provider: true,
      transactionReference: true,
      status: true,
      consentVersion: true,
      consentRecordedAt: true,
      initiatedAt: true,
      completedAt: true,
      errorCode: true,
      errorMessage: true,
    },
  });
  res.json({ data: items });
}

async function verifyAadhaarHandler(req, res) {
  const input = req.body;
  if (!input.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit user consent is mandatory for Aadhaar verification.' },
    });
  }
  const { record, outcome, transactionRef } = await verificationService.verifyAadhaar({ req, input });
  const httpStatus = STATUS_HTTP_MAP[outcome.status] || 200;
  return res.status(httpStatus).json({
    data: record,
    outcome: {
      status: outcome.status,
      provider: outcome.providerName,
      reasonCode: outcome.reasonCode,
      message: outcome.message,
      transactionRef,
      maskedReference: outcome.maskedReference || null,
    },
    ...(httpStatus >= 400 ? { error: { code: outcome.reasonCode, message: outcome.message } } : {}),
  });
}

async function verifyDrivingLicenceHandler(req, res) {
  const input = req.body;
  if (!input.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit user consent is mandatory for Driving Licence verification.' },
    });
  }
  const { record, outcome, transactionRef } = await verificationService.verifyDrivingLicence({ req, input });
  const httpStatus = STATUS_HTTP_MAP[outcome.status] || 200;
  return res.status(httpStatus).json({
    data: record,
    outcome: {
      status: outcome.status,
      provider: outcome.providerName,
      reasonCode: outcome.reasonCode,
      message: outcome.message,
      transactionRef,
      maskedReference: outcome.maskedReference || null,
      licenceClass: outcome.licenceClass || null,
      expiresAt: outcome.expiresAt || null,
    },
    ...(httpStatus >= 400 ? { error: { code: outcome.reasonCode, message: outcome.message } } : {}),
  });
}

async function verifyPassportHandler(req, res) {
  const input = req.body;
  if (!input.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit user consent is mandatory for Passport verification.' },
    });
  }
  const { record, outcome, transactionRef } = await verificationService.verifyPassport({ req, input });
  const httpStatus = STATUS_HTTP_MAP[outcome.status] || 200;
  return res.status(httpStatus).json({
    data: record,
    outcome: {
      status: outcome.status,
      provider: outcome.providerName,
      reasonCode: outcome.reasonCode,
      message: outcome.message,
      transactionRef,
      maskedReference: outcome.maskedReference || null,
      expiresAt: outcome.expiresAt || null,
    },
    ...(httpStatus >= 400 ? { error: { code: outcome.reasonCode, message: outcome.message } } : {}),
  });
}

async function getDigilockerStatusHandler(req, res) {
  const status = await digilockerService.getConnectionStatus(req.user.id);
  res.json({ data: status });
}

async function authorizeDigilockerHandler(req, res) {
  if (!req.body?.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit consent is required to connect DigiLocker.' },
    });
  }
  const result = await digilockerService.initiateAuthorization({
    userId: req.user.id,
    scope: req.body?.scope,
  });
  if (!result.ok) {
    return res.status(503).json({
      error: { code: result.reasonCode, message: result.message },
      data: { status: result.status },
    });
  }
  await recordAudit({
    req,
    action: 'DIGILOCKER_AUTH_INITIATED',
    resourceType: 'DigilockerSession',
    resourceId: result.sessionId,
  });
  return res.json({ data: result });
}

async function digilockerCallbackHandler(req, res) {
  const { code, state, error: oauthError, error_description: oauthDesc } = req.query;
  const appBase = (config.appPublicUrl || 'http://localhost:5173').replace(/\/+$/, '');
  const wantsJson = (req.headers.accept || '').includes('application/json') && !req.headers.accept?.includes('text/html');

  if (oauthError) {
    if (wantsJson) {
      return res.status(400).json({
        error: { code: 'DIGILOCKER_CONSENT_DENIED', message: String(oauthDesc || oauthError) },
      });
    }
    return res.redirect(`${appBase}/profile?tab=documents&digilocker=error&reason=${encodeURIComponent(String(oauthError))}`);
  }

  const exchanged = await digilockerService.exchangeCodeForToken({
    code: code ? String(code) : '',
    state: state ? String(state) : '',
    userId: req.user ? req.user.id : null,
  });

  if (!exchanged.ok) {
    if (wantsJson) {
      return res.status(exchanged.status === 'PENDING_CONFIGURATION' ? 503 : 400).json({
        error: { code: exchanged.reasonCode, message: exchanged.message },
      });
    }
    return res.redirect(`${appBase}/profile?tab=documents&digilocker=error&reason=${encodeURIComponent(exchanged.reasonCode || 'CALLBACK_FAILED')}`);
  }

  await recordAudit({
    req,
    actorId: exchanged.userId,
    action: 'DIGILOCKER_CONNECTED',
    resourceType: 'DigilockerSession',
    resourceId: exchanged.sessionId,
  });

  if (wantsJson) {
    return res.json({ data: { connected: true, expiresAt: exchanged.expiresAt } });
  }
  return res.redirect(`${appBase}/profile?tab=documents&digilocker=connected`);
}

async function getDigilockerIssuedHandler(req, res) {
  const listed = await digilockerService.listIssuedDocuments(req.user.id);
  if (!listed.ok) {
    const status = listed.status === 'NOT_STARTED' ? 400 : 503;
    return res.status(status).json({
      error: { code: listed.reasonCode, message: listed.message },
      data: { status: listed.status, items: [] },
    });
  }
  res.json({ data: { items: listed.items } });
}

async function revokeDigilockerHandler(req, res) {
  await digilockerService.revokeSession(req.user.id);
  await recordAudit({
    req,
    action: 'DIGILOCKER_REVOKED',
    resourceType: 'User',
    resourceId: req.user.id,
  });
  res.json({ data: { revoked: true } });
}

async function submitVerificationHandler(req, res) {
  const input = req.body;

  if (!input.consentGiven) {
    const rec = await prisma.riderVerification.upsert({
      where: { userId_kind: { userId: req.user.id, kind: input.kind } },
      create: {
        userId: req.user.id,
        kind: input.kind,
        status: 'CONSENT_REQUIRED',
        riderResidency: input.riderResidency,
        issuingCountry: input.issuingCountry.toUpperCase(),
        reasonCode: 'CONSENT_REQUIRED',
      },
      update: {
        status: 'CONSENT_REQUIRED',
        reasonCode: 'CONSENT_REQUIRED',
      },
    });
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit consent is required before submitting verification data.' },
      data: rec,
    });
  }

  // Strict user-controlled Document Vault submission (ONLY enabled after BOTH mandatory docs are verified)
  if (input.submissionMode === 'DOCUMENTS' || Array.isArray(input.documentIds) || !input.documentReference) {
    return withUploadSlotLock(req.user.id, 'SUBMIT', async () => {
      const [activeDocs, existingDl, existingId, existingActiveSubmission] = await Promise.all([
        prisma.verificationDocument.findMany({
          where: { userId: req.user.id, deletedAt: null },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.riderVerification.findUnique({
          where: { userId_kind: { userId: req.user.id, kind: 'DRIVING_LICENCE' } },
        }),
        prisma.riderVerification.findUnique({
          where: { userId_kind: { userId: req.user.id, kind: 'IDENTITY' } },
        }),
        fetchActiveSubmissionForUser(req.user.id),
      ]);

      if (Array.isArray(input.documentIds) && input.documentIds.length > 0) {
        const ownedIds = new Set(activeDocs.map((d) => d.id));
        const invalidId = input.documentIds.find((id) => !ownedIds.has(id));
        if (invalidId) {
          throw new AppError(403, 'DOCUMENT_ACCESS_DENIED', 'One or more submitted document references are invalid or do not belong to your account.');
        }
      }

      const reconciledDocs = [];
      for (const d of activeDocs) {
        reconciledDocs.push(await reconcileDocumentInspection(d, req.user));
      }

      const dlKinds = input.riderResidency === 'FOREIGN'
        ? ['FOREIGN_DRIVING_LICENCE', 'DRIVING_LICENCE_FRONT']
        : ['DRIVING_LICENCE_FRONT'];
      const idKinds = input.riderResidency === 'FOREIGN'
        ? ['PASSPORT']
        : ['AADHAAR_CARD'];
      const dlDoc = pickLatestDocForKinds(reconciledDocs, dlKinds);
      const idDoc = pickLatestDocForKinds(reconciledDocs, idKinds);

      // Check for duplicate active submission first
      const fallbackDuplicate = Boolean(
        !existingActiveSubmission &&
        existingDl?.status === 'SUBMITTED_FOR_REVIEW' &&
        existingId?.status === 'SUBMITTED_FOR_REVIEW'
      );
      if (existingActiveSubmission || fallbackDuplicate) {
        return res.status(409).json({
          error: {
            code: 'DUPLICATE_SUBMISSION',
            message: 'Documents have already been submitted for review.',
          },
          data: existingActiveSubmission || existingDl,
          submission: existingActiveSubmission || null,
          referenceId: existingActiveSubmission?.submissionReference || existingDl?.id || null,
        });
      }

      // Independently inspect classification, expiry, and verified status of BOTH mandatory slots
      const preCheckSummary = buildVerificationSummaryForResidency({
        residency: input.riderResidency,
        verifications: [existingDl, existingId].filter(Boolean),
        documents: reconciledDocs,
        activeSubmission: null,
      });

      for (const doc of [dlDoc, idDoc].filter(Boolean)) {
        const slotKey = (doc.documentKind === 'AADHAAR_CARD' || doc.documentKind === 'PASSPORT') ? 'identity' : 'drivingLicence';
        if (preCheckSummary[slotKey]?.status === 'VERIFIED') {
          continue;
        }
        const expectedDocType = toExpectedDocumentType(doc.documentKind);
        const detectedDocType = toCanonicalDocumentType(doc.detectedDocumentType || doc.extractedIdentityMasked?.detectedType);
        const slotMismatch = Boolean(expectedDocType && detectedDocType !== expectedDocType);
        if (slotMismatch || doc.classificationStatus === 'INVALID_DOCUMENT_TYPE' || doc.extractedIdentityMasked?.rejected) {
          const errMsg = doc.rejectionReason || doc.extractedIdentityMasked?.message || slotSpecificInvalidMessage(doc.documentKind);
          throw new AppError(
            400,
            slotMismatch ? 'DOCUMENT_TYPE_MISMATCH' : (doc.extractedIdentityMasked?.reasonCode || 'INVALID_UPLOADED_DOCUMENTS'),
            errMsg,
            {
              documentId: doc.id,
              documentKind: doc.documentKind,
              expectedDocumentType: expectedDocType,
              detectedDocumentType: detectedDocType,
              status: 'INVALID_DOCUMENT',
            }
          );
        }
      }

      if (preCheckSummary.drivingLicence.status === 'EXPIRED' || preCheckSummary.identity.status === 'EXPIRED') {
        const expWhich = preCheckSummary.drivingLicence.status === 'EXPIRED' ? 'Driving Licence' : (input.riderResidency === 'FOREIGN' ? 'Passport' : 'Aadhaar Card');
        throw new AppError(
          400,
          'DOCUMENT_EXPIRED',
          `${expWhich} is expired and cannot be submitted. Please upload a valid, unexpired document.`,
          {
            drivingLicenceStatus: preCheckSummary.drivingLicence.status,
            identityStatus: preCheckSummary.identity.status,
          }
        );
      }

      if (preCheckSummary.drivingLicence.status !== 'VERIFIED' || preCheckSummary.identity.status !== 'VERIFIED') {
        throw new AppError(
          400,
          'VERIFICATION_INCOMPLETE',
          `Both mandatory documents must be successfully verified before submitting for review (${preCheckSummary.missingOrUnverified.join(', ')}).`,
          {
            verifiedCount: preCheckSummary.verifiedCount,
            totalRequired: 2,
            drivingLicenceStatus: preCheckSummary.drivingLicence.status,
            identityStatus: preCheckSummary.identity.status,
            missingOrUnverified: preCheckSummary.missingOrUnverified,
          }
        );
      }

      const submittedAt = new Date();
      const submissionReference = newSubmissionRef();

      const txResult = await (async () => {
        const runTx = async (tx) => {
          const subRepo = tx.verificationSubmission || prisma.verificationSubmission;
          let createdSub = null;
          if (subRepo && typeof subRepo.findFirst === 'function' && typeof subRepo.create === 'function') {
            const raceExisting = await subRepo.findFirst({
              where: { userId: req.user.id, status: 'SUBMITTED_FOR_REVIEW', invalidatedAt: null },
            }).catch(() => null);
            if (raceExisting) {
              return { duplicate: raceExisting };
            }
            createdSub = await subRepo.create({
              data: {
                userId: req.user.id,
                submissionReference,
                riderResidency: input.riderResidency,
                status: 'SUBMITTED_FOR_REVIEW',
                drivingLicenceDocId: dlDoc?.id || null,
                identityDocId: idDoc?.id || null,
                drivingLicenceStatus: 'VERIFIED',
                identityStatus: 'VERIFIED',
                consentVersion: input.consentVersion,
                consentPurpose: input.consentPurpose,
                submittedAt,
              },
            });
          } else {
            createdSub = {
              id: crypto.randomUUID(),
              userId: req.user.id,
              submissionReference,
              riderResidency: input.riderResidency,
              status: 'SUBMITTED_FOR_REVIEW',
              drivingLicenceDocId: dlDoc?.id || null,
              identityDocId: idDoc?.id || null,
              drivingLicenceStatus: 'VERIFIED',
              identityStatus: 'VERIFIED',
              consentVersion: input.consentVersion,
              consentPurpose: input.consentPurpose,
              submittedAt,
            };
          }

          const linkedIds = [dlDoc?.id, idDoc?.id].filter(Boolean);
          if (linkedIds.length > 0 && tx.verificationDocument && typeof tx.verificationDocument.updateMany === 'function') {
            await tx.verificationDocument.updateMany({
              where: { id: { in: linkedIds }, userId: req.user.id },
              data: { submissionId: createdSub.id },
            }).catch(() => {});
          }

          // Mark consent timestamps on RiderVerification while keeping verified statuses intact
          const country = input.riderResidency === 'FOREIGN'
            ? (input.issuingCountry && input.issuingCountry.toUpperCase() !== 'IN' ? input.issuingCountry.toUpperCase() : 'INTL')
            : 'IN';
          if (tx.riderVerification && typeof tx.riderVerification.upsert === 'function') {
            await tx.riderVerification.upsert({
              where: { userId_kind: { userId: req.user.id, kind: 'DRIVING_LICENCE' } },
              create: {
                userId: req.user.id,
                kind: 'DRIVING_LICENCE',
                status: 'VERIFIED',
                riderResidency: input.riderResidency,
                issuingCountry: country,
                documentType: 'DRIVING_LICENCE',
                documentRefMasked: dlDoc?.maskedDocumentReference || existingDl?.documentRefMasked || 'VERIFIED',
                providerName: dlDoc?.provider || existingDl?.providerName || 'trusted_issuer',
                providerRef: dlDoc?.providerReference || existingDl?.providerRef || submissionReference,
                consentVersion: input.consentVersion,
                consentPurpose: input.consentPurpose,
                consentedAt: submittedAt,
                reasonCode: 'SUBMITTED_FOR_REVIEW',
                reviewerNotes: 'Both verified documents submitted for review.',
                inPersonMatchRequired: true,
              },
              update: {
                consentVersion: input.consentVersion,
                consentPurpose: input.consentPurpose,
                consentedAt: submittedAt,
              },
            }).catch(() => {});
            await tx.riderVerification.upsert({
              where: { userId_kind: { userId: req.user.id, kind: 'IDENTITY' } },
              create: {
                userId: req.user.id,
                kind: 'IDENTITY',
                status: 'VERIFIED',
                riderResidency: input.riderResidency,
                issuingCountry: country,
                documentType: input.riderResidency === 'FOREIGN' ? 'PASSPORT' : 'NATIONAL_ID',
                documentRefMasked: idDoc?.maskedDocumentReference || existingId?.documentRefMasked || 'VERIFIED',
                providerName: idDoc?.provider || existingId?.providerName || 'trusted_issuer',
                providerRef: idDoc?.providerReference || existingId?.providerRef || submissionReference,
                consentVersion: input.consentVersion,
                consentPurpose: input.consentPurpose,
                consentedAt: submittedAt,
                reasonCode: 'SUBMITTED_FOR_REVIEW',
                reviewerNotes: 'Both verified documents submitted for review.',
                inPersonMatchRequired: true,
              },
              update: {
                consentVersion: input.consentVersion,
                consentPurpose: input.consentPurpose,
                consentedAt: submittedAt,
              },
            }).catch(() => {});
          }

          return { created: createdSub };
        };

        if (typeof prisma.$transaction === 'function') {
          return prisma.$transaction(runTx);
        }
        return runTx(prisma);
      })();

      if (txResult?.duplicate) {
        return res.status(409).json({
          error: { code: 'DUPLICATE_SUBMISSION', message: 'Documents have already been submitted for review.' },
          data: txResult.duplicate,
          submission: txResult.duplicate,
          referenceId: txResult.duplicate.submissionReference,
        });
      }

      const submission = txResult.created;

      await recordAudit({
        req,
        action: 'VERIFICATION_SUBMITTED',
        resourceType: 'VerificationSubmission',
        resourceId: submission.id,
        metadata: {
          mode: 'DOCUMENTS',
          residency: input.riderResidency,
          submissionReference: submission.submissionReference,
          drivingLicenceDocId: dlDoc?.id || null,
          identityDocId: idDoc?.id || null,
          status: 'SUBMITTED_FOR_REVIEW',
        },
      });

      return res.json({
        data: submission,
        submission,
        status: 'SUBMITTED_FOR_REVIEW',
        workflowState: 'SUBMITTED_FOR_REVIEW',
        message: 'Documents submitted successfully. Your verification request is now under review.',
        referenceId: submission.submissionReference,
        submissionRef: submission.submissionReference,
        submittedAt: submittedAt.toISOString(),
      });
    });
  }

  // Never store raw 12-digit Aadhaar numbers.
  if (input.documentType === 'AADHAAR_OFFLINE_XML') {
    if (/^\d{12}$/.test(String(input.documentReference || '').replace(/\s+/g, ''))) {
      throw badRequest('Do not enter a 12-digit Aadhaar number. Use a non-Aadhaar ID or UIDAI Offline e-KYC reference only when OVSE is enabled.');
    }
    const ovse = verifyAadhaarOfflineXmlBoundary({
      consentGiven: input.consentGiven,
      consentVersion: input.consentVersion,
    });
    const rec = await prisma.riderVerification.upsert({
      where: { userId_kind: { userId: req.user.id, kind: input.kind } },
      create: {
        userId: req.user.id,
        kind: input.kind,
        status: ovse.status,
        riderResidency: input.riderResidency,
        issuingCountry: 'IN',
        documentType: input.documentType,
        documentRefMasked: maskDocumentRef(input.documentReference),
        providerName: ovse.providerName,
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: new Date(),
        reasonCode: ovse.reasonCode,
        reviewerNotes: ovse.message,
      },
      update: {
        status: ovse.status,
        documentType: input.documentType,
        documentRefMasked: maskDocumentRef(input.documentReference),
        providerName: ovse.providerName,
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: new Date(),
        reasonCode: ovse.reasonCode,
        reviewerNotes: ovse.message,
      },
    });
    await recordAudit({
      req,
      action: 'VERIFICATION_SUBMITTED',
      resourceType: 'RiderVerification',
      resourceId: rec.id,
      metadata: { kind: input.kind, status: rec.status, reasonCode: rec.reasonCode },
    });
    return res.status(ovse.status === 'PROVIDER_UNAVAILABLE' ? 503 : 200).json({
      data: rec,
      ...(ovse.status === 'PROVIDER_UNAVAILABLE'
        ? { error: { code: ovse.reasonCode, message: ovse.message } }
        : {}),
    });
  }

  let outcome;
  let idpRequired = false;

  if (input.riderResidency === 'FOREIGN') {
    const matrix = evaluateForeignLicenceRule({
      issuingCountry: input.issuingCountry,
      hasIdp: Boolean(input.hasIdp || input.idpReference),
      hasHomeMotorcycleEndorsement: input.hasHomeMotorcycleEndorsement !== false,
      intendedStayDays: input.intendedStayDays || 14,
    });
    idpRequired = Boolean(matrix.idpRequired);
    outcome = {
      status: matrix.outcome === 'RESUBMISSION_REQUIRED' ? 'RESUBMISSION_REQUIRED' : 'NEEDS_MANUAL_REVIEW',
      providerName: 'foreign_rules_matrix',
      reasonCode: matrix.reasonCode,
      message: matrix.guidance,
      licenceClass: input.licenceClass || null,
    };
  } else {
    outcome = await verifyIndianDrivingLicence({
      licenceNumber: input.documentReference,
      dateOfBirth: input.dateOfBirth,
      consentGiven: input.consentGiven,
    });
  }

  const record = await prisma.riderVerification.upsert({
    where: { userId_kind: { userId: req.user.id, kind: input.kind } },
    create: {
      userId: req.user.id,
      kind: input.kind,
      status: outcome.status,
      riderResidency: input.riderResidency,
      issuingCountry: input.issuingCountry.toUpperCase(),
      documentType: input.documentType,
      documentRefMasked: maskDocumentRef(input.documentReference),
      licenceClass: outcome.licenceClass || input.licenceClass || null,
      validFrom: outcome.validFrom ? new Date(`${outcome.validFrom}T00:00:00Z`) : input.validFrom ? new Date(`${input.validFrom}T00:00:00Z`) : null,
      expiresAt: outcome.expiresAt ? new Date(`${outcome.expiresAt}T00:00:00Z`) : input.expiresAt ? new Date(`${input.expiresAt}T00:00:00Z`) : null,
      idpRequired,
      idpReferenceMasked: input.idpReference ? maskDocumentRef(input.idpReference) : null,
      providerName: outcome.providerName,
      providerRef: outcome.providerRef || null,
      consentVersion: input.consentVersion,
      consentPurpose: input.consentPurpose,
      consentedAt: new Date(),
      reasonCode: outcome.reasonCode,
      reviewerNotes: outcome.message,
      inPersonMatchRequired: true,
    },
    update: {
      status: outcome.status,
      riderResidency: input.riderResidency,
      issuingCountry: input.issuingCountry.toUpperCase(),
      documentType: input.documentType,
      documentRefMasked: maskDocumentRef(input.documentReference),
      licenceClass: outcome.licenceClass || input.licenceClass || null,
      validFrom: outcome.validFrom ? new Date(`${outcome.validFrom}T00:00:00Z`) : input.validFrom ? new Date(`${input.validFrom}T00:00:00Z`) : null,
      expiresAt: outcome.expiresAt ? new Date(`${outcome.expiresAt}T00:00:00Z`) : input.expiresAt ? new Date(`${input.expiresAt}T00:00:00Z`) : null,
      idpRequired,
      idpReferenceMasked: input.idpReference ? maskDocumentRef(input.idpReference) : null,
      providerName: outcome.providerName,
      providerRef: outcome.providerRef || null,
      consentVersion: input.consentVersion,
      consentPurpose: input.consentPurpose,
      consentedAt: new Date(),
      reasonCode: outcome.reasonCode,
      reviewerNotes: outcome.message,
    },
  });

  await recordAudit({
    req,
    action: 'VERIFICATION_SUBMITTED',
    resourceType: 'RiderVerification',
    resourceId: record.id,
    metadata: { kind: input.kind, residency: input.riderResidency, status: record.status, reasonCode: record.reasonCode },
  });

  res.json({ data: record });
}

function extractFilePayloadFromRequest(req) {
  const { originalName, mimeType, base64Data } = req.body || {};
  let rawBuffer = null;
  if (req.file && Buffer.isBuffer(req.file.buffer) && req.file.buffer.length > 0) {
    rawBuffer = req.file.buffer;
  } else if (base64Data) {
    const cleanB64 = String(base64Data).replace(/^data:[^;]+;base64,/, '');
    rawBuffer = Buffer.from(cleanB64, 'base64');
  }
  const resolvedMime = mimeType || req.file?.mimetype || '';
  const resolvedName = originalName || req.file?.originalname || 'document';
  return { rawBuffer, originalName: resolvedName, mimeType: resolvedMime };
}

async function runUploadAndInspectSlot({ req, verificationId = null, documentKind, originalName, mimeType, rawBuffer, replacingDoc = null }) {
  return withUploadSlotLock(req.user.id, documentKind, async () => {
    // Uploading or replacing any document invalidates any prior submitted-for-review package
    await verificationService.invalidateActiveSubmissions({
      userId: req.user.id,
      reason: replacingDoc ? 'DOCUMENT_REPLACED' : 'DOCUMENT_UPLOADED',
    });

    // Automated Multi-Layer Inspection (Layer 1 Integrity -> Layer 2 Type Classifier -> Layer 3 OCR -> Layer 4 Authenticity)
    const inspection = await inspectUploadedGovernmentDocument({
      rawBuffer,
      declaredMime: mimeType,
      originalName,
      documentKind,
      user: req.user,
    });

    if (!inspection.accepted) {
      logger.warn('verification.upload_rejected', {
        userId: req.user.id,
        fileReceived: String(originalName || 'document').slice(0, 80),
        documentKind,
        fileTypeDetected: mimeType,
        processingResult: `FAILED_LAYER_${inspection.layerFailed || 0}`,
        pagesProcessed: inspection.details?.pageCount || 1,
        ocrExtractionResult: inspection.details?.ocrEngine || null,
        qrDetectionResult: Boolean(inspection.details?.qrDetected),
        qrDecodingResult: inspection.details?.decodingSucceeded ? 'DECODED' : 'NONE_OR_FAILED',
        issuerIdentified: null,
        signatureValidationResult: inspection.reasonCode || 'FAILED',
        officialApiResponse: null,
        finalDecision: inspection.status === 'EXPIRED' ? 'EXPIRED' : 'INVALID',
        failureReason: inspection.reasonCode || 'DOCUMENT_INSPECTION_FAILED',
      });
      await recordAudit({
        req,
        action: 'DOCUMENT_INSPECTION_REJECTED',
        resourceType: 'VerificationDocument',
        metadata: {
          documentKind,
          workflowState: inspection.workflowState || 'DOCUMENT_REJECTED',
          reasonCode: inspection.reasonCode,
          layerFailed: inspection.layerFailed,
          detectedType: inspection.details?.detectedType || null,
        },
      }).catch(() => {});

      throw new AppError(
        inspection.httpStatus || 400,
        inspection.reasonCode || 'DOCUMENT_INSPECTION_FAILED',
        inspection.message,
        {
          ...(inspection.details || {}),
          expectedDocumentType: inspection.expectedDocumentType || inspection.details?.expectedDocumentType || toExpectedDocumentType(documentKind),
          detectedDocumentType: inspection.detectedDocumentType || inspection.details?.detectedDocumentType || 'UNKNOWN',
          status: inspection.status || inspection.details?.status || 'DOCUMENT_REJECTED',
          layerFailed: inspection.layerFailed,
          workflowState: inspection.workflowState || 'DOCUMENT_REJECTED',
        }
      );
    }

    const safeExt = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'application/pdf' ? 'pdf' : 'jpg';
    const storageKey = `kyc/${req.user.id}/${crypto.randomUUID()}.${safeExt}`;

    let storeResult;
    try {
      storeResult = await documentStorage.storeDocumentBytes({
        storageKey,
        rawBuffer,
        declaredMime: mimeType,
      });
    } catch (err) {
      const isClientFileError = /Empty document|5 MB|Unsupported|Declared MIME/i.test(String(err?.message || ''));
      if (isClientFileError) {
        throw badRequest(err.message);
      }
      throw serviceUnavailable('STORAGE_UNAVAILABLE', 'Unable to store your document. Please try again.');
    }

    if (!storeResult.stored) {
      throw serviceUnavailable(
        'STORAGE_NOT_CONFIGURED',
        'Unable to store your document. Private encrypted document storage is not configured on this server.'
      );
    }

    if (replacingDoc) {
      await documentStorage.deleteDocumentBytes(replacingDoc.storageKey).catch(() => {});
      await prisma.verificationDocument.update({
        where: { id: replacingDoc.id },
        data: { deletedAt: new Date(), submissionId: null },
      }).catch(() => {});
    }

    const retentionUntil = new Date(Date.now() + config.documentRetentionDays * 24 * 3600 * 1000);
    const extractedExpiry = inspection.extractedIdentityMasked?.expiresAt
      ? new Date(`${inspection.extractedIdentityMasked.expiresAt}T00:00:00Z`)
      : null;
    const safeExpiryDate = extractedExpiry && !Number.isNaN(extractedExpiry.getTime()) ? extractedExpiry : null;

    let cryptoVerified = Boolean(inspection.cryptographicProof === true && inspection.status === 'VERIFIED');
    let persistedDocStatus = cryptoVerified ? 'VERIFIED' : 'DOCUMENT_UPLOADED';
    let persistedProvider = cryptoVerified
      ? (inspection.providerName || 'uidai_pdf_signature')
      : (inspection.extractedIdentityMasked?.ocrEngine || 'tesseract.js');
    let finalProviderRef = cryptoVerified ? (inspection.providerRef || null) : null;
    let finalWorkflowState = inspection.workflowState || 'DOCUMENT_RECOGNIZED';
    let finalMessage = inspection.message || 'Document recognized successfully. Official issuer verification is pending.';

    const isDlUpload = documentKind === 'DRIVING_LICENCE_FRONT' || documentKind === 'DRIVING_LICENCE_BACK';
    const extractedDlNum = inspection.ephemeralForProviderCheck?.licenceNumber || '';
    const hasDigilocker = isDlUpload && !cryptoVerified && req.user?.id
      ? await digilockerService.getConnectionStatus(req.user.id).then((c) => Boolean(c?.connected)).catch(() => false)
      : false;
    if (!cryptoVerified && isDlUpload && ((extractedDlNum && dlService.getDlConfigStatus().providerReady) || hasDigilocker)) {
      let rawIssuerOut = extractedDlNum && dlService.getDlConfigStatus().providerReady
        ? await DrivingLicenceVerificationService.issuerAdapter.queryOfficialIssuerRecord({
            user: req.user,
            countryCode: 'IN',
            licenceNumber: extractedDlNum,
            dateOfBirth: inspection.ephemeralForProviderCheck?.dob || null,
            method: 'PROVIDER',
            consentGiven: true,
          }).catch(() => null)
        : null;

      if ((!rawIssuerOut || rawIssuerOut.status === 'PENDING_CONFIGURATION') && hasDigilocker) {
        rawIssuerOut = await DrivingLicenceVerificationService.issuerAdapter.queryOfficialIssuerRecord({
          user: req.user,
          countryCode: 'IN',
          licenceNumber: extractedDlNum,
          dateOfBirth: inspection.ephemeralForProviderCheck?.dob || null,
          method: 'DIGILOCKER',
          consentGiven: true,
        }).catch(() => rawIssuerOut);
      }

      const issuerOut = DrivingLicenceVerificationService.licenceIssuerVerification.crossCheckDocumentWithIssuerRecord({
        issuerOutcome: rawIssuerOut,
        docFields: {
          licenceNumber: extractedDlNum,
          holderName: inspection.extractedIdentityMasked?.holderName,
          dob: inspection.ephemeralForProviderCheck?.dob,
          vehicleClasses: inspection.extractedIdentityMasked?.vehicleClasses,
        },
        user: req.user,
      });

      if (issuerOut && issuerOut.status === 'VERIFIED') {
        cryptoVerified = true;
        persistedDocStatus = 'VERIFIED';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalProviderRef = issuerOut.providerRef || null;
        finalWorkflowState = 'VERIFIED';
        finalMessage = '✓ Driving Licence Successfully Verified.';
      } else if (issuerOut && issuerOut.status === 'EXPIRED') {
        persistedDocStatus = 'EXPIRED';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalWorkflowState = 'EXPIRED';
        finalMessage = 'Driving Licence Verified but Expired.';
      } else if (issuerOut && (issuerOut.status === 'REJECTED' || issuerOut.status === 'REVOKED')) {
        persistedDocStatus = 'REJECTED';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalWorkflowState = issuerOut.status === 'REVOKED' ? 'REVOKED' : 'DOCUMENT_REJECTED';
        finalMessage = issuerOut.status === 'REVOKED' ? '✕ Invalid Driving Licence.' : (issuerOut.message || '✕ Invalid Driving Licence.');
      } else if (issuerOut && issuerOut.status === 'MANUAL_REVIEW') {
        persistedDocStatus = 'PENDING_MANUAL_REVIEW';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalWorkflowState = 'PENDING_MANUAL_REVIEW';
        finalMessage = issuerOut.message || 'Additional verification is required.';
      } else if (issuerOut && (issuerOut.status === 'TEMPORARILY_UNAVAILABLE' || issuerOut.status === 'PENDING_CONFIGURATION')) {
        persistedDocStatus = 'PENDING_ISSUER_VERIFICATION';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalWorkflowState = issuerOut.status === 'PENDING_CONFIGURATION' ? 'PENDING_CONFIGURATION' : 'PENDING_VERIFICATION';
        finalMessage = issuerOut.status === 'TEMPORARILY_UNAVAILABLE'
          ? 'Verification service temporarily unavailable. Please retry.'
          : 'Authenticity Verification Pending.';
      }
    }

    if (inspection.workflowState === 'UNSUPPORTED_QR_FORMAT') {
      persistedDocStatus = 'PENDING_MANUAL_REVIEW';
      finalWorkflowState = 'UNSUPPORTED_QR_FORMAT';
      finalMessage = 'QR Detected, but Issuer Authentication Is Not Supported.';
    }

    const expectedDocType = inspection.expectedDocumentType || toExpectedDocumentType(documentKind);
    const detectedDocType = inspection.detectedDocumentType || toCanonicalDocumentType(inspection.extractedIdentityMasked?.detectedType);

    let demoResult = null;
    if (!cryptoVerified && !['EXPIRED', 'REJECTED'].includes(persistedDocStatus)) {
      demoResult = evaluateSandboxDemo({
        expectedDocumentType: expectedDocType,
        detectedDocumentType: detectedDocType,
        originalName,
        licenceNumber: extractedDlNum,
        maskedReference: inspection.extractedIdentityMasked?.maskedReference || null,
      });
      if (demoResult) {
        persistedDocStatus = demoResult.persistedDocStatus;
        persistedProvider = demoResult.providerName;
        finalProviderRef = demoResult.providerRef;
        finalWorkflowState = demoResult.status;
        finalMessage = demoResult.message;
        if (demoResult.status === 'VERIFIED') {
          cryptoVerified = true;
        }
      }
    }

    const strictUploadResult = demoResult
      ? demoResult.status
      : cryptoVerified
        ? 'VERIFIED'
        : persistedDocStatus === 'EXPIRED'
          ? 'EXPIRED'
          : persistedDocStatus === 'REJECTED'
            ? 'INVALID_DOCUMENT'
            : finalWorkflowState === 'UNSUPPORTED_QR_FORMAT'
              ? 'UNSUPPORTED'
              : (persistedDocStatus === 'PENDING_ISSUER_VERIFICATION' || persistedDocStatus === 'DOCUMENT_UPLOADED')
                ? 'PENDING_VERIFICATION'
                : 'PENDING_VERIFICATION';

    const resolvedMethod = inspection.extractedIdentityMasked?.verificationMethod || (inspection.detectedMime === 'application/pdf' ? 'PDF' : 'PHOTO');
    const resolvedIssuerAuthority = inspection.extractedIdentityMasked?.qrVerification?.issuerAuthority || inspection.extractedIdentityMasked?.issuingRto || (expectedDocType === 'AADHAAR' ? 'UIDAI' : null);
    const issuerAuthStatus = demoResult
      ? demoResult.issuerAuthenticationStatus
      : cryptoVerified
        ? 'AUTHENTICATED'
        : persistedDocStatus === 'REJECTED'
          ? 'FAILED'
          : persistedDocStatus === 'EXPIRED'
            ? 'EXPIRED'
            : 'PENDING_VERIFICATION';
    const verifTimestamp = new Date();
    const maskedDocRef = inspection.extractedIdentityMasked?.maskedReference || null;

    const doc = await prisma.verificationDocument.create({
      data: {
        userId: req.user.id,
        verificationId: verificationId || null,
        documentKind,
        storageKey,
        originalName: originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120),
        mimeType: storeResult.detectedMime,
        sizeBytes: storeResult.sizeBytes,
        sha256: storeResult.sha256,
        malwareScanStatus: storeResult.malwareScanStatus,
        metadataStripped: storeResult.metadataStripped,
        verificationStatus: persistedDocStatus,
        expectedDocumentType: expectedDocType,
        detectedDocumentType: detectedDocType,
        documentStatus: strictUploadResult,
        classificationStatus: 'MATCHED',
        authenticityStatus: demoResult ? demoResult.authenticityStatus : strictUploadResult,
        classificationConfidence: inspection.classificationConfidence ?? null,
        classificationEvidence: inspection.classificationEvidence ?? [],
        maskedDocumentReference: maskedDocRef,
        isSandboxSimulation: Boolean(demoResult?.simulated),
        verificationMethod: resolvedMethod,
        issuerAuthenticationStatus: issuerAuthStatus,
        issuingAuthority: resolvedIssuerAuthority,
        inspectionStatus: finalWorkflowState,
        verificationTimestamp: verifTimestamp,
        submissionId: null,
        provider: persistedProvider,
        providerReference: finalProviderRef,
        verifiedAt: cryptoVerified ? verifTimestamp : null,
        expiryDate: safeExpiryDate,
        rejectionReason: ['REJECTED', 'EXPIRED', 'DOCUMENT_REJECTED', 'INVALID_DOCUMENT_TYPE', 'PROVIDER_UNAVAILABLE'].includes(persistedDocStatus) ? finalMessage : null,
        extractedIdentityMasked: inspection.extractedIdentityMasked
          ? {
              ...inspection.extractedIdentityMasked,
              workflowState: finalWorkflowState,
              cryptographicProof: cryptoVerified,
              isSandboxSimulation: Boolean(demoResult?.simulated),
              demoNotice: demoResult?.demoNotice || null,
            }
          : null,
        retentionUntil,
      },
    });

    const isDlSlotUpload = documentKind === 'DRIVING_LICENCE_FRONT' || documentKind === 'FOREIGN_DRIVING_LICENCE';
    if (documentKind === 'AADHAAR_CARD' || documentKind === 'PASSPORT') {
      const isPassportSlot = documentKind === 'PASSPORT';
      const syncedIdStatus = cryptoVerified
        ? 'VERIFIED'
        : persistedDocStatus === 'EXPIRED'
          ? 'EXPIRED'
          : persistedDocStatus === 'REJECTED'
            ? 'REJECTED'
            : 'DOCUMENT_RECOGNIZED';
      await verificationService.upsertVerificationOutcome({
        userId: req.user.id,
        kind: 'IDENTITY',
        riderResidency: isPassportSlot ? 'FOREIGN' : 'INDIAN',
        issuingCountry: isPassportSlot ? (inspection.extractedIdentityMasked?.nationality || '') : 'IN',
        documentType: isPassportSlot ? 'PASSPORT' : 'AADHAAR_PDF',
        forceRecalculate: true,
        outcome: {
          status: syncedIdStatus,
          providerName: cryptoVerified ? persistedProvider : (inspection.extractedIdentityMasked?.ocrEngine || 'ocr_inspector'),
          providerRef: (cryptoVerified && (inspection.providerRef || doc.id)) || null,
          holderName: inspection.extractedIdentityMasked?.holderName || '',
          holderDob: inspection.extractedIdentityMasked?.holderDob || null,
          maskedReference: inspection.extractedIdentityMasked?.maskedReference || '****',
          expiresAt: inspection.extractedIdentityMasked?.expiresAt || null,
          reasonCode: cryptoVerified
            ? (isPassportSlot ? 'PASSPORT_CRYPTO_VERIFIED' : 'UIDAI_PDF_SIGNATURE_VERIFIED')
            : finalWorkflowState,
          message: finalMessage,
          extractedIdentityMasked: inspection.extractedIdentityMasked,
        },
        consentVersion: '2026.1',
        consentPurpose: 'RIDER_IDENTITY_AND_DRIVING_ELIGIBILITY',
      }).catch(() => {});
    } else if (isDlSlotUpload) {
      const isPdfSig = persistedProvider === 'digilocker_pdf_signature';
      const isQrSig = persistedProvider === 'digilocker_signed_qr';
      const syncedVerifStatus = persistedDocStatus === 'DOCUMENT_UPLOADED' ? 'DOCUMENT_RECOGNIZED' : persistedDocStatus;
      await verificationService.upsertVerificationOutcome({
        userId: req.user.id,
        kind: 'DRIVING_LICENCE',
        riderResidency: documentKind === 'FOREIGN_DRIVING_LICENCE' ? 'FOREIGN' : 'INDIAN',
        issuingCountry: documentKind === 'FOREIGN_DRIVING_LICENCE' ? '' : 'IN',
        documentType: documentKind === 'FOREIGN_DRIVING_LICENCE' ? 'FOREIGN_DRIVING_LICENCE' : 'INDIAN_DRIVING_LICENCE',
        forceRecalculate: true,
        outcome: {
          status: syncedVerifStatus,
          providerName: persistedProvider,
          providerRef: finalProviderRef || doc.id,
          holderName: inspection.extractedIdentityMasked?.holderName || '',
          holderDob: inspection.extractedIdentityMasked?.holderDob || null,
          maskedReference: inspection.extractedIdentityMasked?.maskedReference || '****',
          expiresAt: inspection.extractedIdentityMasked?.expiresAt || null,
          reasonCode: cryptoVerified
            ? (isPdfSig ? 'DIGILOCKER_PDF_SIGNATURE_VERIFIED' : isQrSig ? 'DIGILOCKER_SIGNED_QR_VERIFIED' : 'DL_PROVIDER_VERIFIED')
            : finalWorkflowState,
          message: finalMessage,
          extractedIdentityMasked: inspection.extractedIdentityMasked,
        },
        consentVersion: '2026.1',
        consentPurpose: 'RIDER_IDENTITY_AND_DRIVING_ELIGIBILITY',
      }).catch(() => {});
    }

    await verificationService.createTransaction({
      userId: req.user.id,
      userDocumentId: doc.id,
      verificationId: verificationId || null,
      documentType: documentKind,
      provider: persistedProvider,
      transactionReference: finalProviderRef || undefined,
      status: persistedDocStatus,
      metadata: {
        detectedType: inspection.extractedIdentityMasked?.detectedType,
        confidenceScore: inspection.extractedIdentityMasked?.confidenceScore,
        cryptographicProof: cryptoVerified,
        warnings: inspection.extractedIdentityMasked?.warnings || [],
        verificationMethod: resolvedMethod,
        processingStatus: finalWorkflowState,
        issuingAuthority: resolvedIssuerAuthority || 'Transport Department',
        strictStatus: strictUploadResult,
      },
    }).catch(() => {});

    logger.info('verification.upload_completed', {
      userId: req.user.id,
      fileReceived: doc.originalName,
      documentKind,
      fileTypeDetected: doc.mimeType,
      processingResult: finalWorkflowState,
      pagesProcessed: inspection.extractedIdentityMasked?.pageCount || 1,
      ocrExtractionResult: inspection.extractedIdentityMasked?.ocrEngine || null,
      qrDetectionResult: Boolean(inspection.extractedIdentityMasked?.qrVerification?.qrDetected || inspection.extractedIdentityMasked?.qrOnlyUpload),
      qrDecodingResult: inspection.extractedIdentityMasked?.qrVerification?.qrDetected ? 'DECODED' : 'NONE',
      issuerIdentified: resolvedIssuerAuthority,
      signatureValidationResult: cryptoVerified ? 'VALID' : 'UNVERIFIED',
      officialApiResponse: persistedProvider,
      finalDecision: strictUploadResult,
      failureReason: cryptoVerified ? null : finalMessage,
    });

    await recordAudit({
      req,
      action: replacingDoc
        ? 'DOCUMENT_REPLACED'
        : cryptoVerified
          ? (isDlUpload ? 'DRIVING_LICENCE_VERIFIED' : 'AADHAAR_PDF_AUTHENTICATED')
          : 'DOCUMENT_UPLOADED',
      resourceType: 'VerificationDocument',
      resourceId: doc.id,
      metadata: {
        documentKind,
        replacedDocumentId: replacingDoc?.id || null,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        metadataStripped: doc.metadataStripped,
        detectedType: inspection.extractedIdentityMasked?.detectedType,
        ocrEngine: inspection.extractedIdentityMasked?.ocrEngine,
        cryptographicProof: cryptoVerified,
      },
    });

    const uiStatus = verificationService.normalizeUiDocumentStatus(doc, null);

    return {
      id: doc.id,
      documentKind: doc.documentKind,
      expectedDocumentType: doc.expectedDocumentType || expectedDocType,
      documentTypeExpected: doc.expectedDocumentType || expectedDocType,
      detectedDocumentType: doc.detectedDocumentType || detectedDocType,
      documentTypeDetected: doc.detectedDocumentType || detectedDocType,
      documentStatus: doc.documentStatus || strictUploadResult,
      uiStatus,
      classificationStatus: doc.classificationStatus || 'MATCHED',
      authenticityStatus: doc.authenticityStatus || strictUploadResult,
      classificationConfidence: doc.classificationConfidence ?? inspection.classificationConfidence ?? null,
      classificationEvidence: doc.classificationEvidence || inspection.classificationEvidence || [],
      classificationReason: inspection.classificationReason || null,
      maskedDocumentReference: doc.maskedDocumentReference || maskedDocRef,
      isSandboxSimulation: Boolean(demoResult?.simulated),
      demoNotice: demoResult?.demoNotice || null,
      verificationMethod: doc.verificationMethod || resolvedMethod,
      issuerAuthenticationStatus: doc.issuerAuthenticationStatus || issuerAuthStatus,
      issuerVerificationStatus: doc.issuerAuthenticationStatus || issuerAuthStatus,
      issuingAuthority: doc.issuingAuthority || resolvedIssuerAuthority,
      inspectionStatus: doc.inspectionStatus || finalWorkflowState,
      verificationTimestamp: doc.verificationTimestamp || verifTimestamp,
      submissionId: null,
      rejectionReason: doc.rejectionReason || null,
      verificationReason: doc.rejectionReason || null,
      originalName: doc.originalName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      malwareScanStatus: doc.malwareScanStatus,
      metadataStripped: doc.metadataStripped,
      verificationStatus: doc.verificationStatus || 'DOCUMENT_UPLOADED',
      workflowState: finalWorkflowState,
      message: finalMessage,
      expiryDate: doc.expiryDate,
      extractedIdentityMasked: doc.extractedIdentityMasked || null,
      retentionUntil: doc.retentionUntil,
      replacedDocumentId: replacingDoc?.id || null,
      autoSubmitted: false,
    };
  });
}

async function uploadDocumentHandler(req, res) {
  const { verificationId, documentKind } = req.body;
  const { rawBuffer, originalName, mimeType } = extractFilePayloadFromRequest(req);
  if (!rawBuffer || !rawBuffer.length) {
    throw badRequest('Document file payload is required.');
  }
  const data = await runUploadAndInspectSlot({
    req,
    verificationId,
    documentKind,
    originalName,
    mimeType,
    rawBuffer,
  });
  return res.status(201).json({ data });
}

async function replaceDocumentHandler(req, res) {
  const existing = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!existing) throw notFound('Document not found');
  if (existing.userId !== req.user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Access denied.');
  }
  const { rawBuffer, originalName, mimeType } = extractFilePayloadFromRequest(req);
  if (!rawBuffer || !rawBuffer.length) {
    throw badRequest('Replacement document file payload is required.');
  }
  if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(mimeType)) {
    throw badRequest('Unsupported file format. Only PDF, JPG, JPEG, PNG, or WEBP are allowed.');
  }
  // Invalidate prior slot verification status immediately before processing replacement
  const isIdentityDoc = existing.documentKind === 'AADHAAR_CARD' || existing.documentKind === 'PASSPORT';
  const targetVerifKind = isIdentityDoc ? 'IDENTITY' : 'DRIVING_LICENCE';
  await verificationService.invalidateActiveSubmissions({ userId: req.user.id, reason: 'DOCUMENT_REPLACED' });
  if (prisma.riderVerification && typeof prisma.riderVerification.updateMany === 'function') {
    await prisma.riderVerification.updateMany({
      where: { userId: req.user.id, kind: targetVerifKind },
      data: {
        status: 'NOT_STARTED',
        reasonCode: 'REPLACED_AWAITING_VERIFICATION',
        reviewerNotes: null,
        documentRefMasked: null,
        expiresAt: null,
      },
    }).catch(() => {});
  }

  const data = await runUploadAndInspectSlot({
    req,
    verificationId: existing.verificationId || null,
    documentKind: existing.documentKind,
    originalName,
    mimeType,
    rawBuffer,
    replacingDoc: existing,
  });
  return res.status(200).json({ data });
}

async function listMyDocumentsHandler(req, res) {
  const [rawDocuments, verifications] = await Promise.all([
    prisma.verificationDocument.findMany({
      where: { userId: req.user.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.riderVerification.findMany({
      where: { userId: req.user.id },
      orderBy: { kind: 'asc' },
    }),
  ]);
  const docs = [];
  for (const d of rawDocuments) {
    const checked = await reconcileDocumentInspection(d, req.user);
    const { storageKey: _omit, ...safeDoc } = checked;
    const matchingVerif = verifications.find((v) => isMatchingVerificationForDocKind(v, safeDoc.documentKind)) || null;
    safeDoc.uiStatus = verificationService.normalizeUiDocumentStatus(safeDoc, matchingVerif);
    docs.push(safeDoc);
  }
  return res.json({ data: docs });
}

async function getDocumentHandler(req, res) {
  const doc = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!doc) throw notFound('Document not found');
  const isStaff = req.user.role === 'STAFF' || req.user.role === 'ADMIN';
  if (doc.userId !== req.user.id && !isStaff) {
    throw new AppError(403, 'FORBIDDEN', 'Access denied.');
  }
  if (isStaff && doc.userId !== req.user.id && config.staffMfaRequired && !req.user.mfaEnabled) {
    throw new AppError(403, 'STAFF_MFA_REQUIRED', 'Staff MFA required to view rider verification documents.');
  }
  const { storageKey: _omit, ...safeDoc } = doc;
  safeDoc.uiStatus = verificationService.normalizeUiDocumentStatus(safeDoc, null);
  return res.json({ data: safeDoc });
}

async function inspectDocumentHandler(req, res) {
  const doc = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!doc) throw notFound('Document not found');
  if (doc.userId !== req.user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Access denied.');
  }

  return withUploadSlotLock(req.user.id, doc.documentKind, async () => {
    const storageAvail = documentStorage.getStorageAvailability();
    let rawBuffer = null;
    if (storageAvail.configured && doc.storageKey) {
      try {
        rawBuffer = await documentStorage.readDocumentBytes(doc.storageKey);
      } catch {
        rawBuffer = null;
      }
    }
    if (!rawBuffer || !rawBuffer.length) {
      throw notFound('Stored document bytes are missing or unavailable. Please click Replace to re-upload this document.');
    }

    const inspection = await inspectUploadedGovernmentDocument({
      rawBuffer,
      declaredMime: doc.mimeType,
      originalName: doc.originalName,
      documentKind: doc.documentKind,
      user: req.user,
    });

    let cryptoVerified = Boolean(inspection.accepted && inspection.cryptographicProof === true && inspection.status === 'VERIFIED');
    let persistedDocStatus = !inspection.accepted
      ? (inspection.status === 'EXPIRED' ? 'EXPIRED' : 'REJECTED')
      : cryptoVerified
        ? 'VERIFIED'
        : 'DOCUMENT_UPLOADED';
    let persistedProvider = cryptoVerified
      ? (inspection.providerName || 'uidai_pdf_signature')
      : (inspection.extractedIdentityMasked?.ocrEngine || doc.provider || 'tesseract.js');
    let finalProviderRef = cryptoVerified ? (inspection.providerRef || doc.providerReference || null) : null;
    let finalWorkflowState = inspection.workflowState || (inspection.accepted ? 'DOCUMENT_RECOGNIZED' : 'DOCUMENT_REJECTED');
    let finalMessage = inspection.message || 'Document inspection completed.';

    const isDlUpload = doc.documentKind === 'DRIVING_LICENCE_FRONT' || doc.documentKind === 'DRIVING_LICENCE_BACK';
    const extractedDlNum = inspection.ephemeralForProviderCheck?.licenceNumber || '';
    if (inspection.accepted && !cryptoVerified && isDlUpload && extractedDlNum && dlService.getDlConfigStatus().providerReady) {
      const rawIssuerOut = await DrivingLicenceVerificationService.issuerAdapter.queryOfficialIssuerRecord({
        user: req.user,
        countryCode: 'IN',
        licenceNumber: extractedDlNum,
        dateOfBirth: inspection.ephemeralForProviderCheck?.dob || null,
        method: 'PROVIDER',
        consentGiven: true,
      }).catch(() => null);
      const issuerOut = DrivingLicenceVerificationService.licenceIssuerVerification.crossCheckDocumentWithIssuerRecord({
        issuerOutcome: rawIssuerOut,
        docFields: {
          licenceNumber: extractedDlNum,
          holderName: inspection.extractedIdentityMasked?.holderName,
          dob: inspection.ephemeralForProviderCheck?.dob,
          vehicleClasses: inspection.extractedIdentityMasked?.vehicleClasses,
        },
        user: req.user,
      });
      if (issuerOut && issuerOut.status === 'VERIFIED') {
        cryptoVerified = true;
        persistedDocStatus = 'VERIFIED';
        persistedProvider = issuerOut.providerName || config.dlProvider;
        finalProviderRef = issuerOut.providerRef || null;
        finalWorkflowState = 'VERIFIED';
        finalMessage = '✓ Driving Licence Successfully Verified.';
      } else if (issuerOut && issuerOut.status === 'EXPIRED') {
        persistedDocStatus = 'EXPIRED';
        finalWorkflowState = 'EXPIRED';
        finalMessage = 'Driving Licence Verified but Expired.';
      } else if (issuerOut && (issuerOut.status === 'REJECTED' || issuerOut.status === 'REVOKED')) {
        persistedDocStatus = 'REJECTED';
        finalWorkflowState = 'DOCUMENT_REJECTED';
        finalMessage = issuerOut.message || '✕ Invalid Driving Licence.';
      }
    }

    const expectedDocType = inspection.expectedDocumentType || toExpectedDocumentType(doc.documentKind);
    const detectedDocType = inspection.detectedDocumentType || toCanonicalDocumentType(inspection.extractedIdentityMasked?.detectedType || inspection.details?.detectedType);
    const demoResult = (!cryptoVerified && inspection.accepted && !['EXPIRED', 'REJECTED'].includes(persistedDocStatus))
      ? evaluateSandboxDemo({
          expectedDocumentType: expectedDocType,
          detectedDocumentType: detectedDocType,
          originalName: doc.originalName,
          licenceNumber: extractedDlNum,
          maskedReference: inspection.extractedIdentityMasked?.maskedReference || doc.maskedDocumentReference || null,
        })
      : null;
    if (demoResult) {
      persistedDocStatus = demoResult.persistedDocStatus;
      persistedProvider = demoResult.providerName;
      finalProviderRef = demoResult.providerRef;
      finalWorkflowState = demoResult.status;
      finalMessage = demoResult.message;
      if (demoResult.status === 'VERIFIED') cryptoVerified = true;
    }

    const strictResult = demoResult
      ? demoResult.status
      : cryptoVerified
        ? 'VERIFIED'
        : persistedDocStatus === 'EXPIRED'
          ? 'EXPIRED'
          : !inspection.accepted || persistedDocStatus === 'REJECTED'
            ? (inspection.status === 'INVALID_DOCUMENT_TYPE' ? 'INVALID_DOCUMENT_TYPE' : 'INVALID_DOCUMENT')
            : 'PENDING_VERIFICATION';
    const verifTimestamp = new Date();
    const updatedMeta = {
      ...(inspection.extractedIdentityMasked || {}),
      workflowState: finalWorkflowState,
      rejected: !inspection.accepted || persistedDocStatus === 'REJECTED',
      reasonCode: inspection.reasonCode || finalWorkflowState,
      cryptographicProof: cryptoVerified,
      isSandboxSimulation: Boolean(demoResult?.simulated),
      demoNotice: demoResult?.demoNotice || null,
    };

    await prisma.verificationDocument.updateMany({
      where: { id: doc.id, userId: req.user.id },
      data: {
        verificationStatus: persistedDocStatus,
        expectedDocumentType: expectedDocType,
        detectedDocumentType: detectedDocType,
        documentStatus: strictResult,
        classificationStatus: inspection.accepted ? 'MATCHED' : (inspection.status === 'INVALID_DOCUMENT_TYPE' ? 'INVALID_DOCUMENT_TYPE' : 'FAILED'),
        authenticityStatus: strictResult,
        inspectionStatus: finalWorkflowState,
        issuerAuthenticationStatus: cryptoVerified ? 'AUTHENTICATED' : persistedDocStatus === 'REJECTED' ? 'FAILED' : persistedDocStatus === 'EXPIRED' ? 'EXPIRED' : 'PENDING_VERIFICATION',
        verificationTimestamp: verifTimestamp,
        provider: persistedProvider,
        providerReference: finalProviderRef,
        verifiedAt: cryptoVerified ? verifTimestamp : null,
        rejectionReason: ['REJECTED', 'EXPIRED', 'DOCUMENT_REJECTED', 'INVALID_DOCUMENT_TYPE'].includes(persistedDocStatus) ? finalMessage : null,
        extractedIdentityMasked: updatedMeta,
      },
    }).catch(() => {});

    if (doc.documentKind === 'AADHAAR_CARD' || doc.documentKind === 'PASSPORT' || isDlUpload || doc.documentKind === 'FOREIGN_DRIVING_LICENCE') {
      const targetKind = doc.documentKind === 'AADHAAR_CARD' || doc.documentKind === 'PASSPORT' ? 'IDENTITY' : 'DRIVING_LICENCE';
      const isForeign = doc.documentKind === 'PASSPORT' || doc.documentKind === 'FOREIGN_DRIVING_LICENCE';
      await verificationService.upsertVerificationOutcome({
        userId: req.user.id,
        kind: targetKind,
        riderResidency: isForeign ? 'FOREIGN' : 'INDIAN',
        issuingCountry: isForeign ? '' : 'IN',
        documentType: targetKind === 'IDENTITY' ? (isForeign ? 'PASSPORT' : 'AADHAAR_PDF') : 'DRIVING_LICENCE',
        forceRecalculate: true,
        outcome: {
          status: persistedDocStatus === 'DOCUMENT_UPLOADED' ? 'DOCUMENT_RECOGNIZED' : persistedDocStatus,
          providerName: persistedProvider,
          providerRef: finalProviderRef || doc.id,
          maskedReference: inspection.extractedIdentityMasked?.maskedReference || doc.maskedDocumentReference || '****',
          expiresAt: inspection.extractedIdentityMasked?.expiresAt || null,
          reasonCode: cryptoVerified ? 'CRYPTO_OR_ISSUER_VERIFIED' : finalWorkflowState,
          message: finalMessage,
          extractedIdentityMasked: updatedMeta,
        },
        consentVersion: '2026.1',
        consentPurpose: 'RIDER_IDENTITY_AND_DRIVING_ELIGIBILITY',
      }).catch(() => {});
    }

    await recordAudit({
      req,
      action: 'DOCUMENT_REINSPECTED',
      resourceType: 'VerificationDocument',
      resourceId: doc.id,
      metadata: { strictResult, finalWorkflowState, cryptographicProof: cryptoVerified },
    }).catch(() => {});

    const refreshed = await prisma.verificationDocument.findFirst({ where: { id: doc.id, deletedAt: null } }) || doc;
    const { storageKey: _omit, ...safeDoc } = refreshed;
    safeDoc.uiStatus = verificationService.normalizeUiDocumentStatus(safeDoc, null);
    safeDoc.autoSubmitted = false;
    return res.json({ data: safeDoc, message: finalMessage });
  });
}

async function accessDocumentHandler(req, res) {
  const doc = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!doc) throw notFound('Document not found');

  const isStaff = req.user.role === 'STAFF' || req.user.role === 'ADMIN';
  if (doc.userId !== req.user.id && !isStaff) {
    throw notFound('Document not found');
  }
  if (isStaff && doc.userId !== req.user.id && config.staffMfaRequired && !req.user.mfaEnabled) {
    return res.status(403).json({
      error: { code: 'STAFF_MFA_REQUIRED', message: 'Staff MFA required to access rider verification documents.' },
    });
  }

  await recordAudit({
    req,
    action: 'DOCUMENT_ACCESSED',
    resourceType: 'VerificationDocument',
    resourceId: doc.id,
    metadata: { ownerId: doc.userId, viewerRole: req.user.role },
  });

  const availability = documentStorage.getStorageAvailability();
  if (availability.provider === 's3') {
    const signedUrl = documentStorage.createS3PresignedUrl({ method: 'GET', key: doc.storageKey, expiresSeconds: 120 });
    return res.json({ data: { signedUrl, expiresInSeconds: 120 } });
  }
  if (availability.provider === 'local_private') {
    let plainBytes;
    try {
      plainBytes = documentStorage.readLocalVaultBytes(doc.storageKey);
    } catch {
      throw new AppError(
        404,
        'DOCUMENT_BYTES_MISSING',
        'Stored document bytes are missing or unreadable. Click Replace to upload this document again.'
      );
    }
    if (!plainBytes) {
      throw new AppError(
        404,
        'DOCUMENT_BYTES_MISSING',
        'Stored document bytes are missing from the vault. Click Replace to upload this document again.'
      );
    }
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Content-Disposition', `inline; filename="${doc.originalName}"`);
    return res.send(plainBytes);
  }
  throw serviceUnavailable('STORAGE_NOT_CONFIGURED', 'Document storage is unavailable.');
}

async function deleteDocumentHandler(req, res) {
  const doc = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!doc) throw notFound('Document not found');
  if (doc.userId !== req.user.id && req.user.role !== 'ADMIN') {
    throw notFound('Document not found');
  }

  return withUploadSlotLock(doc.userId, doc.documentKind, async () => {
    await documentStorage.deleteDocumentBytes(doc.storageKey);
    await prisma.verificationDocument.update({
      where: { id: doc.id },
      data: { deletedAt: new Date(), submissionId: null },
    });

    await verificationService.invalidateActiveSubmissions({
      userId: doc.userId,
      reason: 'MANDATORY_DOCUMENT_DELETED',
    });

    // Recalculate stale verification state when user deletes a document
    const isIdentityDoc = doc.documentKind === 'AADHAAR_CARD' || doc.documentKind === 'PASSPORT';
    const targetVerifKind = isIdentityDoc ? 'IDENTITY' : 'DRIVING_LICENCE';
    const remainingUserDocs = prisma.verificationDocument && typeof prisma.verificationDocument.findMany === 'function'
      ? await prisma.verificationDocument.findMany({ where: { userId: doc.userId, deletedAt: null } }).catch(() => [])
      : [];
    const samePrimarySlotRemaining = remainingUserDocs.filter((d) => {
      if (d.id === doc.id || d.deletedAt) return false;
      if (doc.documentKind === 'AADHAAR_CARD' || doc.documentKind === 'PASSPORT') {
        return d.documentKind === doc.documentKind;
      }
      if (doc.documentKind === 'DRIVING_LICENCE_FRONT' || doc.documentKind === 'FOREIGN_DRIVING_LICENCE') {
        return d.documentKind === doc.documentKind;
      }
      return d.documentKind === doc.documentKind;
    });

    const hasVerifiedReplacement = samePrimarySlotRemaining.some((d) => d.verificationStatus === 'VERIFIED');
    if ((samePrimarySlotRemaining.length === 0 || (doc.verificationStatus === 'VERIFIED' && !hasVerifiedReplacement)) &&
        prisma.riderVerification && typeof prisma.riderVerification.updateMany === 'function') {
      await prisma.riderVerification.updateMany({
        where: { userId: doc.userId, kind: targetVerifKind },
        data: {
          status: samePrimarySlotRemaining.length === 0 ? 'NOT_STARTED' : 'DOCUMENT_RECOGNIZED',
          reasonCode: null,
          reviewerNotes: null,
          documentRefMasked: null,
          expiresAt: null,
        },
      }).catch(() => {});
    }

    await recordAudit({ req, action: 'DOCUMENT_DELETED', resourceType: 'VerificationDocument', resourceId: doc.id });
    res.json({ data: { deleted: true } });
  });
}

async function verifyQrCredentialHandler(req, res) {
  const input = req.body || {};
  if (!input.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit user consent is mandatory for QR identity authentication.' },
    });
  }

  let rawBuffer = null;
  if (req.file && Buffer.isBuffer(req.file.buffer) && req.file.buffer.length > 0) {
    rawBuffer = req.file.buffer;
  } else if (input.base64Data) {
    const cleanB64 = String(input.base64Data).replace(/^data:[^;]+;base64,/, '').trim();
    rawBuffer = Buffer.from(cleanB64, 'base64');
    if (!rawBuffer.length) {
      throw badRequest('Invalid or empty QR document payload.');
    }
  }

  const outcome = await verifyUniversalQr({
    user: req.user,
    qrPayload: input.qrPayload || '',
    rawBuffer,
    declaredMime: input.mimeType || 'image/png',
    originalName: input.originalName || 'qr-scan.png',
    documentSlot: input.documentSlot || 'AUTO',
    dateOfBirth: input.dateOfBirth || null,
    consentGiven: true,
  });

  if (['DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH', 'INVALID_DOCUMENT_TYPE', 'REJECTED'].includes(outcome.status) &&
      ['NO_QR_CODE_FOUND', 'QR_UNREADABLE_OR_DAMAGED', 'MISSING_QR_INPUT', 'DOCUMENT_TYPE_MISMATCH', 'INVALID_DOCUMENT_TYPE', 'CORRUPTED_DOCUMENT', 'IMAGE_RESOLUTION_TOO_LOW', 'BLANK_OR_UNREADABLE_DOCUMENT', 'MALICIOUS_DOCUMENT'].includes(outcome.reasonCode)) {
    await recordAudit({
      req,
      action: 'QR_CREDENTIAL_REJECTED',
      resourceType: 'RiderVerification',
      resourceId: req.user.id,
      metadata: {
        documentSlot: input.documentSlot || 'AUTO',
        sourceMode: outcome.sourceMode,
        reasonCode: outcome.reasonCode,
        expectedDocumentType: outcome.expectedDocumentType || null,
        detectedDocumentType: outcome.detectedDocumentType || null,
      },
    });
    return res.status(400).json({
      success: false,
      expectedDocumentType: outcome.expectedDocumentType || null,
      detectedDocumentType: outcome.detectedDocumentType || null,
      classificationConfidence: outcome.classificationConfidence ?? null,
      classificationEvidence: outcome.classificationEvidence || [],
      classificationReason: outcome.classificationReason || null,
      status: outcome.status === 'DOCUMENT_TYPE_MISMATCH' ? 'INVALID_DOCUMENT_TYPE' : outcome.status,
      message: outcome.message,
      error: {
        code: outcome.reasonCode,
        message: outcome.message,
        details: {
          expectedDocumentType: outcome.expectedDocumentType || null,
          detectedDocumentType: outcome.detectedDocumentType || null,
          classificationConfidence: outcome.classificationConfidence ?? null,
          classificationEvidence: outcome.classificationEvidence || [],
          classificationReason: outcome.classificationReason || null,
          status: outcome.status,
        },
      },
      outcome,
    });
  }

  let effectiveOutcome = outcome;
  if (outcome.universalDecision === 'PENDING' || outcome.status === 'AUTHENTICITY_PENDING' || outcome.status === 'PENDING_CONFIGURATION') {
    const slotExpected = input.documentSlot && input.documentSlot !== 'AUTO'
      ? toExpectedDocumentType(input.documentSlot)
      : 'DRIVING_LICENCE';
    const detectedType = outcome.detectedDocumentType || (outcome.documentType?.includes('AADHAAR') ? 'AADHAAR' : outcome.documentType?.includes('PASSPORT') ? 'PASSPORT' : 'DRIVING_LICENCE');
    const qrDemo = evaluateSandboxDemo({
      expectedDocumentType: slotExpected,
      detectedDocumentType: detectedType,
      originalName: input.originalName || '',
      qrPayload: input.qrPayload || '',
      maskedReference: outcome.maskedReference || null,
    });
    if (qrDemo) {
      effectiveOutcome = {
        ...outcome,
        accepted: !['INVALID_DOCUMENT', 'EXPIRED'].includes(qrDemo.status),
        universalDecision: qrDemo.status === 'VERIFIED' ? 'VERIFIED' : qrDemo.status === 'INVALID_DOCUMENT' ? 'INVALID' : 'PENDING',
        cryptographicProof: qrDemo.status === 'VERIFIED',
        status: qrDemo.status,
        providerName: qrDemo.providerName,
        providerRef: qrDemo.providerRef,
        reasonCode: qrDemo.reasonCode,
        message: qrDemo.message,
        isSandbox: true,
        demoNotice: qrDemo.demoNotice,
      };
    }
  }

  let record = null;
  if (effectiveOutcome.universalDecision === 'VERIFIED' || effectiveOutcome.status === 'PENDING_MANUAL_REVIEW' || effectiveOutcome.status === 'EXPIRED' || effectiveOutcome.status === 'REJECTED' || effectiveOutcome.status === 'INVALID_DOCUMENT') {
    const riderResidency = effectiveOutcome.documentType === 'PASSPORT_VC_QR' ? 'FOREIGN' : 'INDIAN';
    const issuingCountry = effectiveOutcome.documentType === 'PASSPORT_VC_QR' ? (effectiveOutcome.issuingState || '') : 'IN';
    record = await verificationService.upsertVerificationOutcome({
      userId: req.user.id,
      kind: effectiveOutcome.verificationKind || 'DRIVING_LICENCE',
      riderResidency,
      issuingCountry,
      documentType: effectiveOutcome.documentType || 'DRIVING_LICENCE_QR',
      forceRecalculate: true,
      outcome: {
        status: effectiveOutcome.status === 'INVALID_DOCUMENT' ? 'REJECTED' : effectiveOutcome.status,
        providerName: effectiveOutcome.providerName || 'qr_inspector',
        providerRef: effectiveOutcome.providerRef || null,
        holderName: effectiveOutcome.holderName || '',
        holderDob: effectiveOutcome.holderDob || null,
        maskedReference: effectiveOutcome.maskedReference || '****',
        expiresAt: effectiveOutcome.expiresAt || null,
        vehicleClasses: effectiveOutcome.vehicleClasses || undefined,
        issuingState: effectiveOutcome.issuingState || undefined,
        reasonCode: effectiveOutcome.reasonCode,
        message: effectiveOutcome.message,
      },
      consentVersion: input.consentVersion || 'dpdp-kyc-v2026.1',
      consentPurpose: 'RIDER_IDENTITY_AND_DRIVING_ELIGIBILITY',
    }).catch(() => null);
  }

  await verificationService.createTransaction({
    userId: req.user.id,
    verificationId: record?.id || null,
    documentType: effectiveOutcome.documentType || 'QR_CREDENTIAL',
    provider: effectiveOutcome.providerName || 'qr_inspector',
    transactionReference: effectiveOutcome.providerRef || undefined,
    status: effectiveOutcome.status === 'INVALID_DOCUMENT' ? 'REJECTED' : effectiveOutcome.status === 'SERVICE_ERROR' ? 'PROVIDER_UNAVAILABLE' : effectiveOutcome.status,
    consentVersion: input.consentVersion || 'dpdp-kyc-v2026.1',
    consentRecordedAt: new Date(),
    errorCode: effectiveOutcome.universalDecision === 'VERIFIED' ? null : effectiveOutcome.reasonCode,
    errorMessage: effectiveOutcome.universalDecision === 'VERIFIED' ? null : effectiveOutcome.message,
    metadata: {
      sourceMode: effectiveOutcome.sourceMode,
      universalDecision: effectiveOutcome.universalDecision,
      payloadsDetected: effectiveOutcome.payloadsDetected,
      issuerAuthority: effectiveOutcome.issuerAuthority,
      isSandbox: Boolean(effectiveOutcome.isSandbox),
    },
  }).catch(() => {});

  await recordAudit({
    req,
    action: effectiveOutcome.universalDecision === 'VERIFIED' ? 'QR_CREDENTIAL_VERIFIED' : 'QR_CREDENTIAL_INSPECTED',
    resourceType: 'RiderVerification',
    resourceId: record?.id || req.user.id,
    metadata: {
      universalDecision: effectiveOutcome.universalDecision,
      status: effectiveOutcome.status,
      reasonCode: effectiveOutcome.reasonCode,
      sourceMode: effectiveOutcome.sourceMode,
      documentType: effectiveOutcome.documentType,
      isSandbox: Boolean(effectiveOutcome.isSandbox),
    },
  });

  const summary = buildStructuredQrAuthSummary(effectiveOutcome);
  logger.info('verification.qr_completed', {
    userId: req.user.id,
    fileReceived: String(input.originalName || 'camera-qr').slice(0, 80),
    fileTypeDetected: rawBuffer ? (input.mimeType || 'image/png') : 'qr_payload',
    processingResult: effectiveOutcome.universalDecision,
    pagesProcessed: 1,
    ocrExtractionResult: null,
    qrDetectionResult: Boolean(effectiveOutcome.diagnostics?.qrDetected),
    qrDecodingResult: effectiveOutcome.diagnostics?.decodingSucceeded ? 'DECODED' : (effectiveOutcome.diagnostics?.qrDetected ? 'UNREADABLE' : 'NONE'),
    decodeStrategies: effectiveOutcome.diagnostics?.decodeStrategies || [],
    issuerIdentified: effectiveOutcome.issuerAuthority || null,
    signatureValidationResult: effectiveOutcome.diagnostics?.signatureVerified ? 'VALID' : 'UNVERIFIED',
    officialApiResponse: effectiveOutcome.providerName || null,
    finalDecision: summary.status,
    failureReason: summary.status === 'VERIFIED' ? null : (effectiveOutcome.reasonCode || effectiveOutcome.message || null),
  });

  return res.status(200).json({
    ...summary,
    isSandbox: Boolean(effectiveOutcome.isSandbox),
    demoNotice: effectiveOutcome.demoNotice || null,
    data: record,
    outcome: {
      ...effectiveOutcome,
      ...summary,
    },
  });
}

async function adminQueueHandler(req, res) {
  const items = await prisma.riderVerification.findMany({
    where: {
      status: {
        in: [
          'NEEDS_MANUAL_REVIEW',
          'PENDING_MANUAL_REVIEW',
          'PENDING_PROVIDER',
          'PROCESSING',
          'PENDING_CONFIGURATION',
          'TEMPORARILY_UNAVAILABLE',
          'PROVIDER_UNAVAILABLE',
          'RESUBMISSION_REQUIRED',
        ],
      },
    },
    include: {
      user: { select: { id: true, name: true, email: true, phone: true, emailVerified: true, phoneVerified: true } },
      documents: {
        where: { deletedAt: null },
        select: {
          id: true,
          documentKind: true,
          mimeType: true,
          sizeBytes: true,
          malwareScanStatus: true,
          verificationStatus: true,
          createdAt: true,
        },
      },
    },
    orderBy: { updatedAt: 'asc' },
    take: 50,
  });
  res.json({ data: items });
}

async function adminDecisionHandler(req, res) {
  const target = await prisma.riderVerification.findUnique({
    where: { id: req.params.id },
    include: { user: true },
  });
  if (!target) throw notFound('Verification record not found');

  const updated = await prisma.riderVerification.update({
    where: { id: target.id },
    data: {
      status: req.body.status,
      reasonCode: req.body.reasonCode,
      reviewerNotes: req.body.reviewerNotes || null,
      reviewerId: req.user.id,
      reviewedAt: new Date(),
      ...(req.body.inPersonVerified
        ? { inPersonVerifiedAt: new Date(), inPersonVerifiedBy: req.user.id }
        : {}),
    },
  });

  if (prisma.verificationDocument && typeof prisma.verificationDocument.updateMany === 'function') {
    await prisma.verificationDocument.updateMany({
      where: { verificationId: target.id, deletedAt: null },
      data: {
        verificationStatus: req.body.status,
        verifiedAt: req.body.status === 'VERIFIED' ? new Date() : null,
        rejectionReason: ['REJECTED', 'EXPIRED', 'RESUBMISSION_REQUIRED'].includes(req.body.status)
          ? req.body.reviewerNotes || req.body.reasonCode
          : null,
      },
    }).catch(() => {});
  }

  await prisma.riderVerification.upsert({
    where: { userId_kind: { userId: target.userId, kind: 'OPERATOR_APPROVAL' } },
    create: {
      userId: target.userId,
      kind: 'OPERATOR_APPROVAL',
      status: req.body.status,
      riderResidency: target.riderResidency,
      issuingCountry: target.issuingCountry,
      reviewerId: req.user.id,
      reviewedAt: new Date(),
      reasonCode: req.body.reasonCode,
      reviewerNotes: req.body.reviewerNotes || null,
      inPersonVerifiedAt: req.body.inPersonVerified ? new Date() : null,
      inPersonVerifiedBy: req.body.inPersonVerified ? req.user.id : null,
    },
    update: {
      status: req.body.status,
      reviewerId: req.user.id,
      reviewedAt: new Date(),
      reasonCode: req.body.reasonCode,
      reviewerNotes: req.body.reviewerNotes || null,
      ...(req.body.inPersonVerified
        ? { inPersonVerifiedAt: new Date(), inPersonVerifiedBy: req.user.id }
        : {}),
    },
  });

  await recordAudit({
    req,
    action: 'VERIFICATION_REVIEWED',
    resourceType: 'RiderVerification',
    resourceId: updated.id,
    metadata: { riderId: target.userId, decision: req.body.status, reasonCode: req.body.reasonCode },
  });

  if (target.user && target.user.email) {
    await dispatchNotification({
      userId: target.userId,
      channel: 'EMAIL',
      template: 'VERIFICATION_DECISION',
      recipient: target.user.email,
      payload: { kind: target.kind, status: req.body.status, reason: req.body.reviewerNotes || req.body.reasonCode },
      idempotencyKey: `verif-dec-${updated.id}-${updated.updatedAt.getTime()}`,
    });
  }

  res.json({ data: updated });
}

async function verifyDrivingLicenceUnifiedHandler(req, res) {
  const input = req.body || {};
  if (!input.consentGiven) {
    return res.status(400).json({
      error: { code: 'CONSENT_REQUIRED', message: 'Explicit user consent is mandatory for Driving Licence verification.' },
    });
  }

  let rawBuffer = null;
  if (req.file && Buffer.isBuffer(req.file.buffer) && req.file.buffer.length > 0) {
    rawBuffer = req.file.buffer;
  } else if (input.base64Data) {
    const cleanB64 = String(input.base64Data).replace(/^data:[^;]+;base64,/, '').trim();
    rawBuffer = Buffer.from(cleanB64, 'base64');
    if (!rawBuffer.length) {
      throw badRequest('Invalid or empty Driving Licence file payload.');
    }
  }

  if (input.method === 'NUMBER' && !input.licenceNumber) {
    return res.status(400).json({
      error: { code: 'MISSING_LICENCE_NUMBER', message: 'Please enter your Driving Licence number.' },
    });
  }

  const unified = await DrivingLicenceVerificationService.verifyUnified({
    user: req.user,
    method: input.method,
    licenceNumber: input.licenceNumber || '',
    dateOfBirth: input.dateOfBirth || null,
    countryCode: input.countryCode || 'IN',
    qrPayload: input.qrPayload || '',
    rawBuffer,
    declaredMime: input.mimeType || (input.method === 'PDF' ? 'application/pdf' : 'image/jpeg'),
    originalName: input.originalName || (input.method === 'QR' ? 'dl-qr.png' : input.method === 'PDF' ? 'dl.pdf' : 'dl-photo.jpg'),
    documentKind: input.documentKind || 'DRIVING_LICENCE_FRONT',
    consentGiven: true,
    consentVersion: input.consentVersion || 'dpdp-kyc-v2026.1',
    attemptIssuerLookup: true,
    allowDuplicateRepeat: input.allowDuplicateRepeat !== false,
  });

  if (unified.status === 'INVALID_DOCUMENT_TYPE') {
    await recordAudit({
      req,
      action: 'DRIVING_LICENCE_TYPE_MISMATCH',
      resourceType: 'RiderVerification',
      resourceId: req.user.id,
      metadata: {
        method: unified.verificationMethod,
        expectedDocumentType: unified.expectedDocumentType || 'DRIVING_LICENCE',
        detectedDocumentType: unified.detectedDocumentType || 'UNKNOWN',
        reasonCode: unified.reasonCode,
      },
    }).catch(() => {});
    return res.status(400).json({
      success: false,
      status: 'INVALID_DOCUMENT_TYPE',
      expectedDocumentType: unified.expectedDocumentType || 'DRIVING_LICENCE',
      detectedDocumentType: unified.detectedDocumentType || 'UNKNOWN',
      classificationConfidence: unified.classificationConfidence ?? null,
      classificationEvidence: unified.classificationEvidence || [],
      classificationReason: unified.classificationReason || unified.message,
      message: unified.message,
      error: {
        code: unified.reasonCode || 'DOCUMENT_TYPE_MISMATCH',
        message: unified.message,
        details: {
          expectedDocumentType: unified.expectedDocumentType || 'DRIVING_LICENCE',
          detectedDocumentType: unified.detectedDocumentType || 'UNKNOWN',
          status: 'INVALID_DOCUMENT_TYPE',
        },
      },
      outcome: unified,
    });
  }

  const dbStatusMap = {
    VERIFIED: 'VERIFIED',
    EXPIRED: 'EXPIRED',
    REVOKED: 'REJECTED',
    INVALID: 'REJECTED',
    REJECTED: 'REJECTED',
    NEEDS_REVIEW: 'NEEDS_REVIEW',
    PENDING_VERIFICATION: 'PENDING_ISSUER_VERIFICATION',
    MANUAL_REVIEW: 'PENDING_MANUAL_REVIEW',
    UNSUPPORTED: 'PENDING_MANUAL_REVIEW',
  };
  const persistedStatus = dbStatusMap[unified.status] || 'PENDING_MANUAL_REVIEW';

  // Store accepted photo/PDF upload securely in vault alongside extracted masked identity
  let storedDoc = null;
  if (rawBuffer && ['PHOTO', 'PDF'].includes(unified.verificationMethod) && unified.inspection?.accepted) {
    const detectedMime = unified.inspection.detectedMime || input.mimeType || 'image/jpeg';
    const safeExt = detectedMime === 'image/png' ? 'png' : detectedMime === 'image/webp' ? 'webp' : detectedMime === 'application/pdf' ? 'pdf' : 'jpg';
    const storageKey = `kyc/${req.user.id}/${crypto.randomUUID()}.${safeExt}`;
    try {
      const storeRes = await documentStorage.storeDocumentBytes({
        storageKey,
        rawBuffer,
        declaredMime: detectedMime,
      });
      if (storeRes.stored && prisma.verificationDocument && typeof prisma.verificationDocument.create === 'function') {
        const retentionUntil = new Date(Date.now() + config.documentRetentionDays * 24 * 3600 * 1000);
        const extractedExp = unified.expiresAt ? new Date(`${unified.expiresAt}T00:00:00Z`) : null;
        const dlVerifTs = new Date();
        storedDoc = await prisma.verificationDocument.create({
          data: {
            userId: req.user.id,
            documentKind: input.documentKind || 'DRIVING_LICENCE_FRONT',
            storageKey,
            originalName: (input.originalName || `dl.${safeExt}`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120),
            mimeType: storeRes.detectedMime,
            sizeBytes: storeRes.sizeBytes,
            sha256: storeRes.sha256,
            malwareScanStatus: storeRes.malwareScanStatus,
            metadataStripped: storeRes.metadataStripped,
            verificationStatus: unified.status === 'VERIFIED' ? 'VERIFIED' : persistedStatus,
            expectedDocumentType: toExpectedDocumentType(input.documentKind || 'DRIVING_LICENCE_FRONT'),
            detectedDocumentType: unified.inspection.detectedDocumentType || 'DRIVING_LICENCE',
            documentStatus: unified.status,
            classificationStatus: 'MATCHED',
            authenticityStatus: unified.status,
            classificationConfidence: unified.inspection.classificationConfidence ?? null,
            classificationEvidence: unified.inspection.classificationEvidence ?? [],
            maskedDocumentReference: unified.maskedReference || unified.inspection.extractedIdentityMasked?.maskedReference || null,
            isSandboxSimulation: Boolean(unified.isSandbox),
            verificationMethod: unified.verificationMethod,
            issuerAuthenticationStatus: unified.status === 'VERIFIED' ? 'AUTHENTICATED' : (['REJECTED', 'INVALID', 'REVOKED'].includes(unified.status) ? 'FAILED' : 'PENDING'),
            verificationTimestamp: dlVerifTs,
            rejectionReason: ['REJECTED', 'EXPIRED', 'REVOKED', 'INVALID'].includes(unified.status) ? unified.message : null,
            provider: unified.providerName || 'ocr_inspector',
            providerReference: unified.providerRef || null,
            verifiedAt: unified.status === 'VERIFIED' ? dlVerifTs : null,
            expiryDate: extractedExp && !Number.isNaN(extractedExp.getTime()) ? extractedExp : null,
            extractedIdentityMasked: {
              ...(unified.inspection.extractedIdentityMasked || {}),
              verificationMethod: unified.verificationMethod,
              issuingAuthority: unified.issuingAuthority,
              strictStatus: unified.status,
              lastVerificationAt: unified.lastVerificationAt,
            },
            retentionUntil,
          },
        });
      }
    } catch {
      // Non-fatal if vault write is unavailable in minimal test harness
    }
  }

  const record = await verificationService.upsertVerificationOutcome({
    userId: req.user.id,
    kind: 'DRIVING_LICENCE',
    riderResidency: unified.countryCode && unified.countryCode !== 'IN' ? 'FOREIGN' : 'INDIAN',
    issuingCountry: unified.countryCode || 'IN',
    documentType: `DRIVING_LICENCE_${unified.verificationMethod}`,
    forceRecalculate: Boolean(rawBuffer),
    outcome: {
      status: persistedStatus,
      providerName: unified.providerName || unified.issuingAuthority || 'dl_verification_engine',
      providerRef: unified.providerRef || null,
      maskedReference: unified.maskedReference || '****',
      licenceClass: unified.licenceClass || (Array.isArray(unified.vehicleClasses) ? unified.vehicleClasses.join(', ') : null),
      validFrom: unified.validFrom || null,
      expiresAt: unified.expiresAt || null,
      reasonCode: unified.reasonCode,
      message: unified.message,
    },
    consentVersion: input.consentVersion || 'dpdp-kyc-v2026.1',
    consentPurpose: 'Verify driving licence via independent Number, QR, or Photo/PDF verification.',
  }).catch(() => null);

  await verificationService.createTransaction({
    userId: req.user.id,
    userDocumentId: storedDoc?.id || null,
    verificationId: record?.id || null,
    documentType: `DRIVING_LICENCE_${unified.verificationMethod}`,
    provider: unified.providerName || unified.issuingAuthority || 'dl_verification_engine',
    transactionReference: unified.providerRef || undefined,
    status: persistedStatus,
    consentVersion: input.consentVersion || 'dpdp-kyc-v2026.1',
    consentRecordedAt: new Date(),
    errorCode: unified.status === 'VERIFIED' ? null : unified.reasonCode,
    errorMessage: unified.status === 'VERIFIED' ? null : unified.message,
    metadata: {
      verificationMethod: unified.verificationMethod,
      processingStatus: unified.processingStatus,
      issuingAuthority: unified.issuingAuthority,
      strictStatus: unified.status,
      stageReport: unified.stageReport,
    },
  }).catch(() => {});

  await recordAudit({
    req,
    action: unified.status === 'VERIFIED' ? 'DRIVING_LICENCE_VERIFIED' : 'DRIVING_LICENCE_INSPECTED',
    resourceType: 'RiderVerification',
    resourceId: record?.id || req.user.id,
    metadata: {
      method: unified.verificationMethod,
      strictStatus: unified.status,
      reasonCode: unified.reasonCode,
      issuingAuthority: unified.issuingAuthority,
    },
  }).catch(() => {});

  const cardQrMeta = unified.inspection?.extractedIdentityMasked?.qrVerification || null;
  const resolvedDiag = unified.qrDetails?.diagnostics || (cardQrMeta
    ? {
        qrDetected: Boolean(cardQrMeta.qrDetected),
        decodingSucceeded: Boolean(cardQrMeta.qrDetected),
        signatureVerified: Boolean(cardQrMeta.status === 'VERIFIED' || unified.cryptographicProof),
        signaturePresent: Boolean(cardQrMeta.signedFormat),
      }
    : undefined);

  logger.info('verification.dl_unified_completed', {
    userId: req.user.id,
    fileReceived: String(input.originalName || input.method || 'dl').slice(0, 80),
    method: unified.verificationMethod,
    fileTypeDetected: unified.inspection?.detectedMime || input.mimeType || 'text/plain',
    processingResult: unified.processingStatus,
    pagesProcessed: unified.inspection?.extractedIdentityMasked?.pageCount || 1,
    ocrExtractionResult: unified.inspection?.extractedIdentityMasked?.ocrEngine || null,
    qrDetectionResult: Boolean(resolvedDiag?.qrDetected),
    qrDecodingResult: resolvedDiag?.decodingSucceeded ? 'DECODED' : 'NONE',
    issuerIdentified: unified.issuingAuthority || null,
    signatureValidationResult: unified.cryptographicProof ? 'VALID' : 'UNVERIFIED',
    officialApiResponse: unified.providerName || null,
    finalDecision: unified.status,
    failureReason: unified.status === 'VERIFIED' ? null : (unified.reasonCode || unified.message || null),
  });

  return res.status(200).json({
    data: record,
    document: storedDoc ? (({ storageKey: _s, ...safe }) => safe)(storedDoc) : null,
    outcome: {
      ...buildStructuredQrAuthSummary({
        ...unified,
        issuerAuthority: unified.issuingAuthority,
        sourceMode: unified.verificationMethod,
        diagnostics: resolvedDiag,
      }),
      status: unified.status,
      persistedStatus,
      verificationMethod: unified.verificationMethod,
      processingStatus: unified.processingStatus,
      issuingAuthority: unified.issuingAuthority,
      maskedReference: unified.maskedReference,
      verificationResult: unified.verificationResult,
      reason: unified.reason,
      reasonCode: unified.reasonCode,
      message: unified.message,
      expiresAt: unified.expiresAt || null,
      vehicleClasses: unified.vehicleClasses || [],
      lastVerificationAt: unified.lastVerificationAt,
      offerAlternativeMethods: unified.offerAlternativeMethods || [],
      cryptographicProof: Boolean(unified.cryptographicProof),
      stageReport: unified.stageReport,
      qrDetails: unified.qrDetails || null,
    },
  });
}

module.exports = {
  getMyVerification,
  getVerificationStatusHandler,
  listMyDocumentsHandler,
  getDocumentHandler,
  listMyTransactions,
  verifyAadhaarHandler,
  verifyDrivingLicenceHandler,
  verifyDrivingLicenceUnifiedHandler,
  verifyPassportHandler,
  verifyQrCredentialHandler,
  getDigilockerStatusHandler,
  authorizeDigilockerHandler,
  digilockerCallbackHandler,
  getDigilockerIssuedHandler,
  revokeDigilockerHandler,
  submitVerificationHandler,
  uploadDocumentHandler,
  replaceDocumentHandler,
  inspectDocumentHandler,
  accessDocumentHandler,
  deleteDocumentHandler,
  adminQueueHandler,
  adminDecisionHandler,
};
