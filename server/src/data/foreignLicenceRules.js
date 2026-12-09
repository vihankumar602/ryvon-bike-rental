/**
 * Foreign Rider Driving Eligibility Rules Matrix (India Operations)
 *
 * Legal baseline checked on 2026-12-09 from official sources:
 * - Central Motor Vehicles Rules, 1989 (CMVR) & Motor Vehicles Act, 1988
 * - Parivahan / MoRTH International Driving Permit guidance:
 *   https://mparivahan.parivahan.gov.in/mstatic/english/dl-info-international.html
 *
 * IMPORTANT: Rules vary by bilateral treaty, stay duration, licence class wording, and
 * state transport authority interpretation. This matrix NEVER auto-approves foreign riders;
 * known conventions route to structured staff manual review with explicit checklist items,
 * and unknown or uncertain countries are strictly flagged for mandatory manual review.
 */

const LEGAL_RESEARCH_METADATA = {
  lastReviewedDate: '2026-12-09',
  sources: [
    'https://mparivahan.parivahan.gov.in/mstatic/english/dl-info-international.html',
    'https://upload.indiacode.nic.in/showfile?actid=AC_CEN_30_42_00009_198859_1517807326286&filename=Cmvr1989.pdf&type=rule',
  ],
  scope: 'Foreign visitors renting two-wheelers in India under tourist/short-stay status (max 1 year from arrival unless resident licence obtained).',
  unresolvedQuestions: [
    'Country-by-country bilateral exemptions (e.g., whether specific foreign licences without a 1949 Geneva IDP are accepted in a given Indian state RTO).',
    'Whether an electronic IDP is accepted at physical police/handover checks vs physical booklet IDP.',
    'Confirm with qualified Indian transport counsel before enabling any automated foreign-licence approval.',
  ],
};

// Signatory status & review requirements for common visitor countries.
// Every country still requires human/provider verification before VERIFIED status is granted.
const COUNTRY_RULES = {
  US: { countryName: 'United States', convention1949: true, idpRequired: true, englishTranslationRequired: false, maxStayDays: 365, acceptedClasses: ['Motorcycle (M / M1 / M2)'], ruleVerified: true },
  GB: { countryName: 'United Kingdom', convention1949: true, idpRequired: true, englishTranslationRequired: false, maxStayDays: 365, acceptedClasses: ['Category A / A1 / A2'], ruleVerified: true },
  AU: { countryName: 'Australia', convention1949: true, idpRequired: true, englishTranslationRequired: false, maxStayDays: 365, acceptedClasses: ['Class R / RE'], ruleVerified: true },
  CA: { countryName: 'Canada', convention1949: true, idpRequired: true, englishTranslationRequired: false, maxStayDays: 365, acceptedClasses: ['Class M / 6'], ruleVerified: true },
  SG: { countryName: 'Singapore', convention1949: true, idpRequired: true, englishTranslationRequired: false, maxStayDays: 365, acceptedClasses: ['Class 2 / 2A / 2B'], ruleVerified: true },
  JP: { countryName: 'Japan', convention1949: true, idpRequired: true, englishTranslationRequired: true, maxStayDays: 365, acceptedClasses: ['Large / Standard Motorcycle'], ruleVerified: true },
  FR: { countryName: 'France', convention1949: true, idpRequired: true, englishTranslationRequired: true, maxStayDays: 365, acceptedClasses: ['Category A / A2'], ruleVerified: true },
  DE: { countryName: 'Germany', convention1949: false, idpRequired: true, englishTranslationRequired: true, maxStayDays: 365, acceptedClasses: ['Category A / A2'], ruleVerified: false, notes: '1968 Vienna vs 1949 Geneva convention nuances require manual RTO/counsel confirmation.' },
  AE: { countryName: 'United Arab Emirates', convention1949: true, idpRequired: true, englishTranslationRequired: true, maxStayDays: 365, acceptedClasses: ['Motorcycle'], ruleVerified: true },
};

function evaluateForeignLicenceRule({ issuingCountry, hasIdp, hasHomeMotorcycleEndorsement, intendedStayDays }) {
  const code = String(issuingCountry || '').trim().toUpperCase();
  if (!code || code === 'IN') {
    return {
      outcome: 'INVALID_COUNTRY_CODE',
      requiresManualReview: true,
      idpRequired: false,
      reasonCode: 'INVALID_FOREIGN_COUNTRY',
      guidance: 'Select the rider’s non-Indian issuing country ISO code.',
    };
  }

  const rule = COUNTRY_RULES[code];
  if (!rule || !rule.ruleVerified) {
    return {
      outcome: 'NEEDS_MANUAL_REVIEW',
      requiresManualReview: true,
      idpRequired: true,
      reasonCode: 'FOREIGN_RULES_UNKNOWN_OR_UNVERIFIED',
      guidance:
        `Country "${code}" does not have an auto-verified rule matrix entry under CMVR 1989 / 1949 Geneva Convention. Staff must manually inspect the home licence, motorcycle class endorsement, IDP, and passport/visa validity.`,
      legalMetadata: LEGAL_RESEARCH_METADATA,
    };
  }

  if (Number(intendedStayDays) > rule.maxStayDays) {
    return {
      outcome: 'NEEDS_MANUAL_REVIEW',
      requiresManualReview: true,
      idpRequired: rule.idpRequired,
      reasonCode: 'STAY_EXCEEDS_IDP_WINDOW',
      guidance: 'Stays exceeding 1 year generally require an Indian driving licence under CMVR. Escalate to operations review.',
      rule,
    };
  }

  if (!hasHomeMotorcycleEndorsement) {
    return {
      outcome: 'RESUBMISSION_REQUIRED',
      requiresManualReview: true,
      idpRequired: rule.idpRequired,
      reasonCode: 'MISSING_MOTORCYCLE_ENDORSEMENT',
      guidance: `Home licence must carry an explicit motorcycle endorsement (${rule.acceptedClasses.join(', ')}).`,
      rule,
    };
  }

  if (rule.idpRequired && !hasIdp) {
    return {
      outcome: 'RESUBMISSION_REQUIRED',
      requiresManualReview: true,
      idpRequired: true,
      reasonCode: 'IDP_REQUIRED_FOR_FOREIGN_LICENCE',
      guidance: 'Indian CMVR rules generally require an accompanying valid International Driving Permit alongside the original home licence.',
      rule,
    };
  }

  // Even when checklist criteria are met, foreign documents cannot be verified by an Indian domestic API,
  // so they enter NEEDS_MANUAL_REVIEW + require in-person original inspection at pickup.
  return {
    outcome: 'NEEDS_MANUAL_REVIEW',
    requiresManualReview: true,
    idpRequired: rule.idpRequired,
    englishTranslationRequired: rule.englishTranslationRequired,
    reasonCode: 'AWAITING_STAFF_FOREIGN_DOCUMENT_REVIEW',
    guidance: `Matched ${rule.countryName} rule checklist (${rule.acceptedClasses.join(', ')}). Pending staff document review and in-person original check at pickup.`,
    rule,
    legalMetadata: LEGAL_RESEARCH_METADATA,
  };
}

module.exports = {
  COUNTRY_RULES,
  LEGAL_RESEARCH_METADATA,
  evaluateForeignLicenceRule,
};
