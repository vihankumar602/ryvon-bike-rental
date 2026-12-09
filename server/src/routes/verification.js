const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const router = require('express').Router();
const prisma = require('../db');
const config = require('../config');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { badRequest, notFound, serviceUnavailable } = require('../utils/errors');
const { recordAudit } = require('../utils/audit');
const { evaluateForeignLicenceRule, LEGAL_RESEARCH_METADATA } = require('../data/foreignLicenceRules');
const {
  maskDocumentRef,
  verifyIndianDrivingLicence,
  verifyAadhaarOfflineXmlBoundary,
} = require('../adapters/kycProvider');
const documentStorage = require('../adapters/documentStorage');
const { dispatchNotification } = require('../adapters/notificationProvider');

router.use(requireAuth);

router.get('/me', asyncHandler(async (req, res) => {
  const [verifications, documents] = await Promise.all([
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
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        malwareScanStatus: true,
        metadataStripped: true,
        retentionUntil: true,
        createdAt: true,
      },
    }),
  ]);

  res.json({
    data: {
      verifications,
      documents,
      capabilities: {
        kycProvider: config.kycProvider,
        aadhaarOvseEnabled: config.aadhaarOvseEnabled,
        storage: documentStorage.getStorageAvailability(),
        legalMetadata: LEGAL_RESEARCH_METADATA,
      },
    },
  });
}));

router.post('/submit', requireCsrf, validate({ body: schemas.submitVerification }), asyncHandler(async (req, res) => {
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

  // Never store raw 12-digit Aadhaar numbers.
  if (input.documentType === 'AADHAAR_OFFLINE_XML') {
    if (/^\d{12}$/.test(input.documentReference.replace(/\s+/g, ''))) {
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
}));

router.post('/documents', requireCsrf, validate({ body: schemas.uploadDocument }), asyncHandler(async (req, res) => {
  const { verificationId, documentKind, originalName, mimeType, base64Data } = req.body;
  const cleanB64 = base64Data.replace(/^data:[^;]+;base64,/, '');
  const rawBuffer = Buffer.from(cleanB64, 'base64');

  const safeExt = mimeType === 'image/png' ? 'png' : mimeType === 'application/pdf' ? 'pdf' : 'jpg';
  const storageKey = `kyc/${req.user.id}/${crypto.randomUUID()}.${safeExt}`;

  let storeResult;
  try {
    storeResult = await documentStorage.storeDocumentBytes({
      storageKey,
      rawBuffer,
      declaredMime: mimeType,
    });
  } catch (err) {
    throw badRequest(err.message);
  }

  if (!storeResult.stored) {
    throw serviceUnavailable(
      'STORAGE_NOT_CONFIGURED',
      'Private encrypted document storage is not configured on this server. Configure STORAGE_PROVIDER before uploading rider documents.'
    );
  }

  const retentionUntil = new Date(Date.now() + config.documentRetentionDays * 24 * 3600 * 1000);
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
      retentionUntil,
    },
  });

  await recordAudit({
    req,
    action: 'DOCUMENT_UPLOADED',
    resourceType: 'VerificationDocument',
    resourceId: doc.id,
    metadata: { documentKind, mimeType: doc.mimeType, sizeBytes: doc.sizeBytes, metadataStripped: doc.metadataStripped },
  });

  res.status(201).json({
    data: {
      id: doc.id,
      documentKind: doc.documentKind,
      originalName: doc.originalName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      malwareScanStatus: doc.malwareScanStatus,
      metadataStripped: doc.metadataStripped,
      retentionUntil: doc.retentionUntil,
    },
  });
}));

router.get('/documents/:id/access', validate({ params: schemas.uuidParam }), asyncHandler(async (req, res) => {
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
    const targetPath = path.resolve(config.localVaultDir, doc.storageKey);
    if (!targetPath.startsWith(config.localVaultDir) || !fs.existsSync(targetPath)) {
      throw notFound('Document bytes missing');
    }
    res.setHeader('Content-Type', doc.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${doc.originalName}"`);
    return res.sendFile(targetPath);
  }
  throw serviceUnavailable('STORAGE_NOT_CONFIGURED', 'Document storage is unavailable.');
}));

router.delete('/documents/:id', requireCsrf, validate({ params: schemas.uuidParam }), asyncHandler(async (req, res) => {
  const doc = await prisma.verificationDocument.findFirst({
    where: { id: req.params.id, deletedAt: null },
  });
  if (!doc) throw notFound('Document not found');
  if (doc.userId !== req.user.id && req.user.role !== 'ADMIN') {
    throw notFound('Document not found');
  }
  await documentStorage.deleteDocumentBytes(doc.storageKey);
  await prisma.verificationDocument.update({
    where: { id: doc.id },
    data: { deletedAt: new Date() },
  });
  await recordAudit({ req, action: 'DOCUMENT_DELETED', resourceType: 'VerificationDocument', resourceId: doc.id });
  res.json({ data: { deleted: true } });
}));

// ---- Staff / Admin Manual Review Queue ----
router.get('/admin/queue', requireRole('STAFF', 'ADMIN'), asyncHandler(async (req, res) => {
  const items = await prisma.riderVerification.findMany({
    where: {
      status: { in: ['NEEDS_MANUAL_REVIEW', 'PENDING_PROVIDER', 'PROVIDER_UNAVAILABLE', 'RESUBMISSION_REQUIRED'] },
    },
    include: {
      user: { select: { id: true, name: true, email: true, phone: true, emailVerified: true, phoneVerified: true } },
      documents: {
        where: { deletedAt: null },
        select: { id: true, documentKind: true, mimeType: true, sizeBytes: true, malwareScanStatus: true, createdAt: true },
      },
    },
    orderBy: { updatedAt: 'asc' },
    take: 50,
  });
  res.json({ data: items });
}));

router.patch('/admin/:id/decision', requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ params: schemas.uuidParam, body: schemas.reviewVerification }), asyncHandler(async (req, res) => {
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

  // Also record explicit operator approval dimension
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
}));

module.exports = router;
