const router = require('express').Router();
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, optionalAuth, requireCsrf, requireRole } = require('../middleware/auth');
const { verificationRateLimiter, rejectRawAadhaarInput } = require('../middleware/verification.middleware');
const { parseMultipartUpload } = require('../middleware/multipartUpload');
const asyncHandler = require('../utils/asyncHandler');
const ctrl = require('../controllers/verification.controller');

// Unauthenticated Verification module health probe for route & capability diagnostics
router.get('/health', (_req, res) => {
  res.json({
    data: {
      status: 'ok',
      module: 'verification',
      endpoints: [
        'GET /api/verification/health',
        'GET /api/verification/me',
        'GET /api/verification/status',
        'GET /api/verification/documents',
        'GET /api/verification/documents/:id',
        'POST /api/verification/qr',
        'POST /api/verification/driving-licence',
        'POST /api/verification/driving-licence/verify',
        'POST /api/verification/documents',
        'POST /api/verification/documents/upload',
        'POST /api/verification/documents/:id/inspect',
        'POST /api/verification/documents/:id/replace',
        'POST /api/verification/submit',
      ],
      qrEngines: { jsqr: true, zxing: true },
    },
  });
});

// DigiLocker OAuth 2.0 callback is invoked by browser redirect from MeriPehchaan and verified via one-time PKCE state
router.get('/digilocker/callback', optionalAuth, asyncHandler(ctrl.digilockerCallbackHandler));

router.use(requireAuth);

router.get('/me', asyncHandler(ctrl.getMyVerification));
router.get('/status', asyncHandler(ctrl.getVerificationStatusHandler));
router.get('/transactions', asyncHandler(ctrl.listMyTransactions));

// Modular document-specific real verification endpoints
router.post(
  '/aadhaar',
  verificationRateLimiter,
  requireCsrf,
  rejectRawAadhaarInput,
  validate({ body: schemas.verifyAadhaar }),
  asyncHandler(ctrl.verifyAadhaarHandler)
);

router.post(
  '/driving-licence',
  verificationRateLimiter,
  requireCsrf,
  validate({ body: schemas.verifyDrivingLicence }),
  asyncHandler(ctrl.verifyDrivingLicenceHandler)
);

router.post(
  '/driving-licence/verify',
  verificationRateLimiter,
  requireCsrf,
  parseMultipartUpload({ maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 7 * 1024 * 1024 }),
  validate({ body: schemas.verifyDrivingLicenceUnified }),
  asyncHandler(ctrl.verifyDrivingLicenceUnifiedHandler)
);

router.post(
  '/passport',
  verificationRateLimiter,
  requireCsrf,
  validate({ body: schemas.verifyPassport }),
  asyncHandler(ctrl.verifyPassportHandler)
);

// Universal QR Authentication endpoint (Live Camera QR scan OR Uploaded QR image/PDF via multipart or JSON)
router.post(
  '/qr',
  verificationRateLimiter,
  requireCsrf,
  parseMultipartUpload({ maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 7 * 1024 * 1024 }),
  rejectRawAadhaarInput,
  validate({ body: schemas.verifyQrCredential }),
  asyncHandler(ctrl.verifyQrCredentialHandler)
);

// DigiLocker Requester OAuth 2.0 + PKCE endpoints
router.get('/digilocker/status', asyncHandler(ctrl.getDigilockerStatusHandler));
router.post(
  '/digilocker/authorize',
  verificationRateLimiter,
  requireCsrf,
  validate({ body: schemas.digilockerAuthorize }),
  asyncHandler(ctrl.authorizeDigilockerHandler)
);
router.get('/digilocker/issued', asyncHandler(ctrl.getDigilockerIssuedHandler));
router.post('/digilocker/revoke', requireCsrf, asyncHandler(ctrl.revokeDigilockerHandler));

// Preserved submission + encrypted vault document endpoints
router.post(
  '/submit',
  verificationRateLimiter,
  requireCsrf,
  rejectRawAadhaarInput,
  validate({ body: schemas.submitVerification }),
  asyncHandler(ctrl.submitVerificationHandler)
);

router.get('/documents', asyncHandler(ctrl.listMyDocumentsHandler));
router.get('/documents/:id', validate({ params: schemas.uuidParam }), asyncHandler(ctrl.getDocumentHandler));
router.post(
  '/documents',
  requireCsrf,
  parseMultipartUpload({ maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 7 * 1024 * 1024 }),
  validate({ body: schemas.uploadDocument }),
  asyncHandler(ctrl.uploadDocumentHandler)
);
router.post(
  '/documents/upload',
  requireCsrf,
  parseMultipartUpload({ maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 7 * 1024 * 1024 }),
  validate({ body: schemas.uploadDocument }),
  asyncHandler(ctrl.uploadDocumentHandler)
);
router.post(
  '/documents/:id/inspect',
  verificationRateLimiter,
  requireCsrf,
  validate({ params: schemas.uuidParam }),
  asyncHandler(ctrl.inspectDocumentHandler)
);
router.post(
  '/documents/:id/replace',
  verificationRateLimiter,
  requireCsrf,
  parseMultipartUpload({ maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 7 * 1024 * 1024 }),
  validate({ params: schemas.uuidParam }),
  asyncHandler(ctrl.replaceDocumentHandler)
);
router.get('/documents/:id/access', validate({ params: schemas.uuidParam }), asyncHandler(ctrl.accessDocumentHandler));
router.delete('/documents/:id', requireCsrf, validate({ params: schemas.uuidParam }), asyncHandler(ctrl.deleteDocumentHandler));

// Staff / Admin manual review queue
router.get('/admin/queue', requireRole('STAFF', 'ADMIN'), asyncHandler(ctrl.adminQueueHandler));
router.patch(
  '/admin/:id/decision',
  requireCsrf,
  requireRole('STAFF', 'ADMIN'),
  validate({ params: schemas.uuidParam, body: schemas.reviewVerification }),
  asyncHandler(ctrl.adminDecisionHandler)
);

module.exports = router;
