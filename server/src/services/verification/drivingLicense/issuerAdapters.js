const { COUNTRY_RULES } = require('../../../data/foreignLicenceRules');
const { validateIndianDlFormat } = require('../inspection/ocrEngine.service');

/**
 * Extensible per-country Driving Licence Issuer Adapter Registry.
 * Defines issuing authority, format patterns, layouts, QR/barcode standards,
 * cryptographic rules, official verification endpoints, and expiry/class checks.
 */
const LICENCE_ISSUER_ADAPTERS = Object.freeze({
  IN: {
    countryCode: 'IN',
    countryName: 'India',
    issuingAuthority: 'MoRTH / State Transport Department (Parivahan Sarathi / DigiLocker)',
    layouts: ['DIGILOCKER_CARD', 'SMART_CARD_FORM7', 'LAMINATED_OLD', 'PAPER_EXTRACT'],
    qrOrBarcodeFormats: ['DIGILOCKER_SIGNED_QR', 'PARIVAHAN_REFERENCE_URL', 'W3C_VC_SIGNED_QR', 'XML_QR'],
    signatureRules: ['ADOBE_PKCS7_CMS', 'RSA_ECDSA_JWS', 'DIGILOCKER_CA_CERT'],
    officialEndpoint: 'https://apisetu.gov.in / DigiLocker OAuth 2.0 (Requester)',
    motorcycleClasses: ['MCWG', 'MCWOG', 'M/CYL', 'M/CYL.WG', 'MC WITH GEAR', 'MC WITHOUT GEAR', '2W'],
    validityRules: { dualNtTrSupported: true, requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      return validateIndianDlFormat(rawNumber);
    },
  },
  US: {
    countryCode: 'US',
    countryName: 'United States',
    issuingAuthority: 'State Department of Motor Vehicles (DMV)',
    layouts: ['REAL_ID_CARD', 'STATE_DL_CARD', 'MOBILE_DL_ISO_18013'],
    qrOrBarcodeFormats: ['AAMVA_PDF417', 'ISO_18013_5_MDOC'],
    signatureRules: ['ISO_18013_5_ISSUER_AUTH'],
    officialEndpoint: 'UNCONFIGURED_US_DMV_PROVIDER',
    motorcycleClasses: ['M', 'M1', 'M2', 'MC', 'CY', 'CLASS M'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.US?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return {
        valid: /^[A-Z0-9]{5,16}$/.test(clean),
        normalized: clean,
        stateCode: 'US',
        stateName: 'United States DMV',
      };
    },
  },
  GB: {
    countryCode: 'GB',
    countryName: 'United Kingdom',
    issuingAuthority: 'Driver and Vehicle Licensing Agency (DVLA)',
    layouts: ['UK_PHOTOCARD', 'NI_DVA_CARD'],
    qrOrBarcodeFormats: ['DVLA_SHARE_CODE'],
    signatureRules: ['DVLA_ISSUER_CHECK'],
    officialEndpoint: 'UNCONFIGURED_DVLA_API',
    motorcycleClasses: ['A', 'A1', 'A2', 'AM', 'CAT A'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.GB?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return {
        valid: /^[A-Z0-9]{10,18}$/.test(clean),
        normalized: clean,
        stateCode: 'GB',
        stateName: 'United Kingdom DVLA',
      };
    },
  },
  AU: {
    countryCode: 'AU',
    countryName: 'Australia',
    issuingAuthority: 'Australian State Transport Authority (RMS / VicRoads / TMR)',
    layouts: ['STATE_PHOTOCARD', 'DIGITAL_LICENCE'],
    qrOrBarcodeFormats: ['AU_DIGITAL_QR'],
    signatureRules: ['STATE_DIGITAL_SIGNATURE'],
    officialEndpoint: 'UNCONFIGURED_AU_DVS',
    motorcycleClasses: ['R', 'RE', 'CLASS R'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.AU?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return { valid: /^[A-Z0-9]{5,14}$/.test(clean), normalized: clean, stateCode: 'AU', stateName: 'Australia' };
    },
  },
  CA: {
    countryCode: 'CA',
    countryName: 'Canada',
    issuingAuthority: 'Provincial Ministry of Transportation',
    layouts: ['PROVINCIAL_CARD'],
    qrOrBarcodeFormats: ['AAMVA_PDF417'],
    signatureRules: ['AAMVA_ISSUER_AUTH'],
    officialEndpoint: 'UNCONFIGURED_CA_DMV',
    motorcycleClasses: ['M', 'M1', 'M2', '6', 'CLASS M', 'CLASS 6'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.CA?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return { valid: /^[A-Z0-9]{6,18}$/.test(clean), normalized: clean, stateCode: 'CA', stateName: 'Canada' };
    },
  },
  AE: {
    countryCode: 'AE',
    countryName: 'United Arab Emirates',
    issuingAuthority: 'RTA Dubai / Federal ICP',
    layouts: ['UAE_SMART_CARD', 'RTA_DIGITAL_PASS'],
    qrOrBarcodeFormats: ['UAE_PASS_QR'],
    signatureRules: ['UAE_ICP_VERIFICATION'],
    officialEndpoint: 'UNCONFIGURED_UAE_RTA',
    motorcycleClasses: ['1', 'MOTORCYCLE', 'CAT 1'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.AE?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return { valid: /^[A-Z0-9]{5,14}$/.test(clean), normalized: clean, stateCode: 'AE', stateName: 'UAE RTA' };
    },
  },
  SG: {
    countryCode: 'SG',
    countryName: 'Singapore',
    issuingAuthority: 'Singapore Traffic Police (Singpass)',
    layouts: ['SINGPASS_DIGITAL', 'SG_PHOTOCARD'],
    qrOrBarcodeFormats: ['SINGPASS_VERIFY_QR'],
    signatureRules: ['SINGPASS_JWS'],
    officialEndpoint: 'UNCONFIGURED_SINGPASS_API',
    motorcycleClasses: ['2', '2A', '2B', 'CLASS 2'],
    validityRules: { requiresIdpInIndia: Boolean(COUNTRY_RULES.SG?.idpRequired), requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return { valid: /^[STFGM]\d{7}[A-Z]$/i.test(clean) || /^[A-Z0-9]{6,14}$/.test(clean), normalized: clean, stateCode: 'SG', stateName: 'Singapore' };
    },
  },
});

function getLicenceIssuerAdapter(countryCode = 'IN') {
  const code = String(countryCode || 'IN').trim().toUpperCase();
  if (LICENCE_ISSUER_ADAPTERS[code]) {
    return LICENCE_ISSUER_ADAPTERS[code];
  }
  const rule = COUNTRY_RULES[code];
  return {
    countryCode: code || 'INTL',
    countryName: rule?.countryName || code || 'International',
    issuingAuthority: 'Foreign National Transport Authority',
    layouts: ['FOREIGN_NATIONAL_DL', 'IDP_BOOKLET'],
    qrOrBarcodeFormats: ['UNSUPPORTED_FOREIGN_FORMAT'],
    signatureRules: ['MANUAL_STAFF_VERIFICATION'],
    officialEndpoint: null,
    motorcycleClasses: rule?.acceptedClasses || ['MOTORCYCLE', 'A', 'M'],
    validityRules: { requiresIdpInIndia: true, requiresMotorcycleEndorsement: true },
    validateLicenceNumber(rawNumber) {
      const clean = String(rawNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return {
        valid: /^[A-Z0-9]{4,24}$/.test(clean),
        normalized: clean,
        stateCode: code || 'INTL',
        stateName: rule?.countryName || code || 'International',
      };
    },
  };
}

module.exports = {
  LICENCE_ISSUER_ADAPTERS,
  getLicenceIssuerAdapter,
};
