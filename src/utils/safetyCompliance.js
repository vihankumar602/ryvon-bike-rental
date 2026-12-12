export function getDrivingLicenceBadge(status) {
  switch (status) {
    case 'VERIFIED':
      return { label: 'Verified', tone: 'green' };
    case 'RESUBMISSION_REQUIRED':
      return { label: 'Resubmission Required', tone: 'amber' };
    case 'REJECTED':
      return { label: 'Rejected', tone: 'red' };
    case 'EXPIRED':
      return { label: 'Expired', tone: 'red' };
    case 'PENDING_PROVIDER':
    case 'NEEDS_MANUAL_REVIEW':
      return { label: 'Under Review', tone: 'amber' };
    case 'CONSENT_REQUIRED':
      return { label: 'Consent Required', tone: 'amber' };
    case 'PROVIDER_UNAVAILABLE':
      return { label: 'Provider Unavailable', tone: 'slate' };
    case 'NOT_STARTED':
    default:
      return { label: 'Not Started', tone: 'slate' };
  }
}

export function computePickupReadiness({ user, profileData, dlVerif, idVerif, documents }) {
  const docs = Array.isArray(documents) ? documents : [];
  const dlStatus = dlVerif?.status || 'NOT_STARTED';
  const idStatus = idVerif?.status || 'NOT_STARTED';

  const hasName = Boolean((profileData?.name || user?.name || '').trim());
  const hasContact = Boolean((profileData?.phone || user?.phone || user?.email || '').trim());
  const identityRejected = idStatus === 'REJECTED' || idStatus === 'RESUBMISSION_REQUIRED';
  const profileState = identityRejected
    ? 'action_needed'
    : (hasName && hasContact ? 'completed' : 'pending');

  const dlRejected = dlStatus === 'REJECTED' || dlStatus === 'RESUBMISSION_REQUIRED' || dlStatus === 'EXPIRED';
  const docsState = dlRejected || identityRejected
    ? 'action_needed'
    : (docs.length >= 2 ? 'completed' : 'pending');

  const physicalChecked = Boolean(dlVerif?.inPersonVerifiedAt) || dlStatus === 'VERIFIED';
  const physicalState = dlRejected
    ? 'action_needed'
    : (physicalChecked ? 'completed' : 'pending');

  const handoverReady = !dlRejected && !identityRejected && docs.length >= 2;
  const handoverState = dlRejected
    ? 'action_needed'
    : (handoverReady ? 'completed' : 'pending');

  const items = [
    {
      id: 'profile-identity',
      title: 'Profile & Identity Verified',
      subtitle: profileState === 'completed'
        ? 'Basic profile and identity details are complete.'
        : profileState === 'action_needed'
          ? 'Identity verification requires attention in Documents.'
          : 'Complete your name and contact details in Personal Information.',
      state: profileState,
    },
    {
      id: 'documents-uploaded',
      title: 'Documents Uploaded',
      subtitle: docsState === 'completed'
        ? 'Driving licence and ID documents are uploaded.'
        : docsState === 'action_needed'
          ? 'One or more uploaded documents require resubmission.'
          : `${docs.length}/2 required verification documents uploaded.`,
      state: docsState,
    },
    {
      id: 'dl-physical-check',
      title: 'Driving Licence Physical Check',
      subtitle: physicalState === 'completed'
        ? 'Driving licence verified for pickup.'
        : physicalState === 'action_needed'
          ? 'Driving licence needs valid resubmission before pickup.'
          : 'Original licence will be verified at the pickup hub.',
      state: physicalState,
    },
    {
      id: 'handover-readiness',
      title: 'Handover Readiness',
      subtitle: handoverState === 'completed'
        ? 'Vehicle inspection checklist will be completed at pickup.'
        : handoverState === 'action_needed'
          ? 'Resolve document issues to clear handover readiness.'
          : 'Upload required documents to unlock hub handover.',
      state: handoverState,
    },
  ];

  const completedCount = items.filter((item) => item.state === 'completed').length;
  const percentage = Math.round((completedCount / items.length) * 100);

  return { percentage, completedCount, totalCount: items.length, items };
}
