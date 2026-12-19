import React, { useState } from 'react';

function resolveSignatureLabel(doc) {
  if (!doc) return 'Not available';
  if (doc.extractedIdentityMasked?.cryptographicProof) return 'Valid (Cryptographic)';
  const wf = String(doc.extractedIdentityMasked?.workflowState || '').toUpperCase();
  if (['INVALID_SIGNATURE', 'INVALID_PDF_SIGNATURE', 'UNTRUSTED_PDF_SIGNER'].includes(wf)) {
    return 'Invalid signature';
  }
  if (doc.extractedIdentityMasked?.qrVerification?.diagnostics?.signaturePresent) {
    return 'Not verified (issuer key unconfigured)';
  }
  return 'Not signed';
}

function resolveQrLabel(doc) {
  if (!doc) return 'Not scanned';
  const qr = doc.extractedIdentityMasked?.qrVerification;
  if (qr?.qrDetected || doc.extractedIdentityMasked?.qrOnlyUpload) {
    const fmt = qr?.diagnostics?.qrFormat || 'QR Credential';
    return `Detected (${fmt})`;
  }
  return 'No QR detected';
}

export default function VerificationDetailsPanel({
  items = [],
  formatUploadDate,
  defaultExpanded = false,
  title = 'Verification Details',
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const visibleItems = items.filter((item) => Boolean(item?.doc || (item?.slotVerif && item.slotVerif.status !== 'NOT_STARTED')));

  return (
    <div className="doc-verif-details-accordion">
      <button
        type="button"
        className="doc-verif-details-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="doc-verif-details-title-row">
          <span className="doc-verif-shield-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="19" height="20" fill="none">
              <path
                d="M12 2L4 5.2v5.8c0 5.1 3.4 9.7 8 11 4.6-1.3 8-5.9 8-11V5.2L12 2z"
                fill="#5b21b6"
              />
              <path
                d="M9 12.2l2.1 2.1 4.2-4.3"
                stroke="#ffffff"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <strong>{title}</strong>
          <span className="doc-verif-details-count">
            {visibleItems.length > 0 ? `${visibleItems.length} record${visibleItems.length > 1 ? 's' : ''}` : 'No records yet'}
          </span>
        </span>
        <span className={`doc-verif-details-chevron ${expanded ? 'is-expanded' : ''}`} aria-hidden="true">
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="5 7.5 10 12.5 15 7.5" />
          </svg>
        </span>
      </button>

      {expanded && (
        <div className="doc-verif-details-body">
          {visibleItems.length === 0 ? (
            <p className="doc-verif-details-empty">
              Upload or verify a document to inspect backend classification, QR, signature, and issuer check records.
            </p>
          ) : (
            <div className="doc-verif-details-grid">
              {visibleItems.map(({ slot, doc, slotVerif, dlSummary }) => {
                const isDl = slot?.verifKind === 'DRIVING_LICENCE';
                const classification =
                  doc?.detectedDocumentType
                    ? `${doc.detectedDocumentType}${doc.classificationStatus ? ` (${doc.classificationStatus})` : ''}`
                    : doc?.expectedDocumentType || (slotVerif?.documentType || 'Not classified');
                const qrResult = resolveQrLabel(doc);
                const issuingAuthority =
                  doc?.issuingAuthority ||
                  doc?.extractedIdentityMasked?.qrVerification?.issuerAuthority ||
                  (isDl ? dlSummary?.issuingAuthority : null) ||
                  slotVerif?.providerName ||
                  doc?.provider ||
                  'Not identified';
                const sigValidation = resolveSignatureLabel(doc);
                const officialResult =
                  doc?.issuerAuthenticationStatus ||
                  doc?.uiStatus ||
                  (isDl ? dlSummary?.verificationResult : null) ||
                  slotVerif?.status ||
                  'Pending';
                const method =
                  doc?.verificationMethod ||
                  doc?.extractedIdentityMasked?.verificationMethod ||
                  doc?.extractedIdentityMasked?.ocrEngine ||
                  (isDl ? dlSummary?.verificationMethod : null) ||
                  'Document Inspection';
                const lastCheckedRaw =
                  doc?.verificationTimestamp ||
                  doc?.verifiedAt ||
                  (isDl ? dlSummary?.lastVerificationAt : null) ||
                  slotVerif?.updatedAt ||
                  doc?.createdAt;
                const lastChecked = lastCheckedRaw ? formatUploadDate(lastCheckedRaw) : 'Pending';
                const failureReason =
                  doc?.rejectionReason ||
                  doc?.extractedIdentityMasked?.warnings?.[0] ||
                  (isDl && ['REJECTED', 'EXPIRED', 'RESUBMISSION_REQUIRED'].includes(slotVerif?.status) ? dlSummary?.reason || slotVerif?.reviewerNotes : null) ||
                  null;

                return (
                  <div key={slot?.documentKind || doc?.id} className="doc-verif-detail-card">
                    <div className="doc-verif-detail-head">
                      <strong>{slot?.title || doc?.documentKind || 'Document'}</strong>
                      {doc?.originalName && <span className="doc-verif-detail-file">{doc.originalName}</span>}
                    </div>
                    <dl className="doc-verif-detail-dl">
                      <div>
                        <dt>Document classification</dt>
                        <dd>{classification}</dd>
                      </div>
                      <div>
                        <dt>QR detection result</dt>
                        <dd>{qrResult}</dd>
                      </div>
                      <div>
                        <dt>Issuing authority</dt>
                        <dd>{issuingAuthority}</dd>
                      </div>
                      <div>
                        <dt>Signature validation</dt>
                        <dd>{sigValidation}</dd>
                      </div>
                      <div>
                        <dt>Official verification result</dt>
                        <dd>{officialResult}</dd>
                      </div>
                      <div>
                        <dt>Verification method</dt>
                        <dd>{method}</dd>
                      </div>
                      <div>
                        <dt>Last checked date</dt>
                        <dd>{lastChecked}</dd>
                      </div>
                      {failureReason && (
                        <div className="is-failure">
                          <dt>Failure reason</dt>
                          <dd>{failureReason}</dd>
                        </div>
                      )}
                    </dl>
                    {Array.isArray(doc?.extractedIdentityMasked?.pipelineSteps) && doc.extractedIdentityMasked.pipelineSteps.length > 0 && (
                      <div className="doc-verif-pipeline-strip" aria-label="Verification Pipeline Stages">
                        {doc.extractedIdentityMasked.pipelineSteps.map((step) => {
                          const st = String(step.status || '').toUpperCase();
                          const chipCls = st === 'PASSED' || st === 'AUTHENTICATED'
                            ? 'is-passed'
                            : st === 'FAILED' || st === 'REJECTED'
                              ? 'is-failed'
                              : 'is-pending';
                          return (
                            <span key={step.key} className={`doc-pipeline-chip ${chipCls}`} title={`${step.label}: ${step.status}${step.detail ? ` (${step.detail})` : ''}`}>
                              {step.label}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
