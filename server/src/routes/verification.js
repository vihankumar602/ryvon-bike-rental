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

  // Direct document-vault submission (no redundant second modal required)
  if (input.submissionMode === 'DOCUMENTS' || !input.documentReference || Array.isArray(input.documentIds)) {
    const activeDocs = await prisma.verificationDocument.findMany({
      where: { userId: req.user.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (Array.isArray(input.documentIds) && input.documentIds.length > 0) {
      const ownedIds = new Set(activeDocs.map((d) => d.id));
      const invalidId = input.documentIds.find((id) => !ownedIds.has(id));
      if (invalidId) {
        throw badRequest('One or more submitted document references are invalid or no longer in your vault.');
      }
    }
    const docKinds = new Set(activeDocs.map((d) => d.documentKind));
    const missingKinds = [];
    if (input.riderResidency === 'FOREIGN') {
      if (!docKinds.has('PASSPORT')) missingKinds.push('PASSPORT');
      if (!docKinds.has('FOREIGN_DRIVING_LICENCE') && !docKinds.has('DRIVING_LICENCE_FRONT')) {
        missingKinds.push('FOREIGN_DRIVING_LICENCE');
      }
    } else {
      if (!docKinds.has('DRIVING_LICENCE_FRONT')) missingKinds.push('DRIVING_LICENCE_FRONT');
      if (!docKinds.has('AADHAAR_CARD')) missingKinds.push('AADHAAR_CARD');
    }
    if (missingKinds.length > 0) {
      throw badRequest(`Please upload all required documents before submitting (${missingKinds.join(', ')} missing).`);
    }

    const existingDl = await prisma.riderVerification.findUnique({
      where: { userId_kind: { userId: req.user.id, kind: 'DRIVING_LICENCE' } },
    });
    const latestDocTime = activeDocs.reduce((max, d) => Math.max(max, new Date(d.createdAt).getTime()), 0);
    const lastConsentTime = existingDl?.consentedAt ? new Date(existingDl.consentedAt).getTime() : 0;

    if (existingDl?.status === 'VERIFIED') {
      return res.status(409).json({
        error: { code: 'ALREADY_VERIFIED', message: 'Your identity & driving licence verification is already completed.' },
        data: existingDl,
      });
    }
    if (
      (existingDl?.status === 'NEEDS_MANUAL_REVIEW' || existingDl?.status === 'PENDING_PROVIDER') &&
      latestDocTime <= lastConsentTime
    ) {
      return res.status(409).json({
        error: { code: 'DUPLICATE_SUBMISSION', message: 'Your documents are already submitted and currently under review.' },
        data: existingDl,
      });
    }

    const submittedAt = new Date();
    const country = input.riderResidency === 'FOREIGN'
      ? (input.issuingCountry && input.issuingCountry.toUpperCase() !== 'IN' ? input.issuingCountry.toUpperCase() : 'INTL')
      : 'IN';
    const dlDoc = input.riderResidency === 'FOREIGN'
      ? (activeDocs.find((d) => d.documentKind === 'FOREIGN_DRIVING_LICENCE') || activeDocs.find((d) => d.documentKind === 'DRIVING_LICENCE_FRONT'))
      : activeDocs.find((d) => d.documentKind === 'DRIVING_LICENCE_FRONT');
    const idDoc = activeDocs.find((d) => d.documentKind === (input.riderResidency === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR_CARD'));

    const dlRecord = await prisma.riderVerification.upsert({
      where: { userId_kind: { userId: req.user.id, kind: 'DRIVING_LICENCE' } },
      create: {
        userId: req.user.id,
        kind: 'DRIVING_LICENCE',
        status: 'NEEDS_MANUAL_REVIEW',
        riderResidency: input.riderResidency,
        issuingCountry: country,
        documentType: 'DRIVING_LICENCE',
        documentRefMasked: dlDoc?.originalName?.slice(0, 24) || 'VAULT_DOC',
        licenceClass: input.licenceClass || 'MCWG',
        providerName: 'manual_document_review',
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: submittedAt,
        reasonCode: 'DOCUMENTS_SUBMITTED_FOR_REVIEW',
        reviewerNotes: 'Documents received by RYVON and awaiting verification.',
        inPersonMatchRequired: true,
      },
      update: {
        status: 'NEEDS_MANUAL_REVIEW',
        riderResidency: input.riderResidency,
        issuingCountry: country,
        documentType: 'DRIVING_LICENCE',
        documentRefMasked: dlDoc?.originalName?.slice(0, 24) || 'VAULT_DOC',
        licenceClass: input.licenceClass || 'MCWG',
        providerName: 'manual_document_review',
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: submittedAt,
        reasonCode: 'DOCUMENTS_SUBMITTED_FOR_REVIEW',
        reviewerNotes: 'Documents received by RYVON and awaiting verification.',
      },
    });

    const idRecord = await prisma.riderVerification.upsert({
      where: { userId_kind: { userId: req.user.id, kind: 'IDENTITY' } },
      create: {
        userId: req.user.id,
        kind: 'IDENTITY',
        status: 'NEEDS_MANUAL_REVIEW',
        riderResidency: input.riderResidency,
        issuingCountry: country,
        documentType: input.riderResidency === 'FOREIGN' ? 'PASSPORT' : 'NATIONAL_ID',
        documentRefMasked: idDoc?.originalName?.slice(0, 24) || 'VAULT_ID',
        providerName: 'manual_document_review',
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: submittedAt,
        reasonCode: 'DOCUMENTS_SUBMITTED_FOR_REVIEW',
        reviewerNotes: 'Identity document received by RYVON and awaiting verification.',
        inPersonMatchRequired: true,
      },
      update: {
        status: 'NEEDS_MANUAL_REVIEW',
        riderResidency: input.riderResidency,
        issuingCountry: country,
        documentType: input.riderResidency === 'FOREIGN' ? 'PASSPORT' : 'NATIONAL_ID',
        documentRefMasked: idDoc?.originalName?.slice(0, 24) || 'VAULT_ID',
        providerName: 'manual_document_review',
        consentVersion: input.consentVersion,
        consentPurpose: input.consentPurpose,
        consentedAt: submittedAt,
        reasonCode: 'DOCUMENTS_SUBMITTED_FOR_REVIEW',
        reviewerNotes: 'Identity document received by RYVON and awaiting verification.',
      },
    });

    if (dlDoc?.id) {
      await prisma.verificationDocument.update({
        where: { id: dlDoc.id },
        data: { verificationId: dlRecord.id },
      }).catch(() => {});
    }
    if (idDoc?.id) {
      await prisma.verificationDocument.update({
        where: { id: idDoc.id },
        data: { verificationId: idRecord.id },
      }).catch(() => {});
    }

    await recordAudit({
      req,
      action: 'VERIFICATION_SUBMITTED',
      resourceType: 'RiderVerification',
      resourceId: dlRecord.id,
      metadata: {
        mode: 'DOCUMENTS',
        residency: input.riderResidency,
        status: dlRecord.status,
        docCount: activeDocs.length,
      },
    });

    return res.json({
      data: dlRecord,
      submissionRef: dlRecord.id,
      submittedAt: submittedAt.toISOString(),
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
