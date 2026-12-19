const crypto = require('crypto');
const config = require('../../../config');
const logger = require('../../../utils/logger');
const { maskDocumentRef, normalizeDateIso, isDateExpired } = require('../crypto.utils');
const { validateIndianDlFormat } = require('../inspection/ocrEngine.service');
const digilockerService = require('../digilocker/digilocker.service');

/**
 * Sandbox mode is STRICTLY forbidden in production and ONLY activates in non-production
 * when both SANDBOX_MODE=true and DL_PROVIDER=sandbox are explicitly enabled.
 */
function isDlSandboxAllowed() {
  if (config.isProd || config.env === 'production' || process.env.NODE_ENV === 'production') {
    return false;
  }
  return Boolean(config.sandboxMode === true && config.dlProvider === 'sandbox');
}

function isPlaceholderCredential(val) {
  const s = String(val || '').trim();
  if (!s) return true;
  if (/^(your_|changeme|placeholder|replace_me|dummy|mock)/i.test(s)) return true;
  return false;
}

function getDlConfigStatus() {
  const provider = config.dlProvider || 'unconfigured';
  const base = String(config.dlBaseUrl || '').trim();
  const baseValid = Boolean(
    base &&
      /^https?:\/\//i.test(base) &&
      (!config.isProd || (/^https:\/\//i.test(base) && !/(localhost|127\.0\.0\.1|preproduction\.|testapi\.|sandbox\.)/i.test(base)))
  );
  const providerReady = Boolean(
    provider &&
      provider !== 'unconfigured' &&
      provider !== 'sandbox' &&
      baseValid &&
      !isPlaceholderCredential(config.dlApiKey)
  );
  const digilockerReady = Boolean(
    config.digilockerClientId &&
      config.digilockerClientSecret &&
      config.digilockerRedirectUri &&
      !isPlaceholderCredential(config.digilockerClientId)
  );
  return {
    provider,
    providerReady,
    digilockerReady,
    dlQrKeyConfigured: Boolean(
      config.dlQrPublicKeyPem &&
        (config.dlQrPublicKeyPem.includes('BEGIN PUBLIC KEY') || config.dlQrPublicKeyPem.includes('BEGIN CERTIFICATE'))
    ),
    sandboxActive: isDlSandboxAllowed(),
    configured: providerReady || digilockerReady || isDlSandboxAllowed(),
  };
}

function formatDdmmyyyyDash(isoDate) {
  const iso = normalizeDateIso(isoDate);
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}-${m}-${y}`;
}

function formatDdmmyyyySlash(isoDate) {
  const iso = normalizeDateIso(isoDate);
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Parses API Setu / DigiLocker XML certificate payload (<CertificateData><DrivingLicense>...) safely.
 */
function parseDrivingLicenceXmlPayload(xmlText, fallbackDlNo) {
  const xml = String(xmlText || '');
  const attr = (re) => {
    const m = xml.match(re);
    return m && m[1] ? m[1].trim() : '';
  };

  const holderName =
    attr(/<(?:Person|Driver|Holder)[^>]*name=["']([^"']*)["']/i) ||
    attr(/<Name>([^<]*)<\/Name>/i) ||
    attr(/<FullName>([^<]*)<\/FullName>/i);
  const holderDob = normalizeDateIso(
    attr(/<(?:Person|Driver|Holder)[^>]*dob=["']([^"']*)["']/i) ||
    attr(/dob=["']([^"']*)["']/i) ||
    attr(/<DOB>([^<]*)<\/DOB>/i)
  );
  const dlNo =
    attr(/(?:number|dlNo|dlno)=["']([^"']*)["']/i) ||
    attr(/<DLNo>([^<]*)<\/DLNo>/i) ||
    fallbackDlNo;
  const nonTransportTo = normalizeDateIso(
    attr(/<NonTransport[^>]*to=["']([^"']*)["']/i) ||
    attr(/(?:nonTransportValidTo|validNonTransportTill)=["']([^"']*)["']/i) ||
    attr(/(?:validTo|expiry|expiresAt|toDate)=["']([^"']*)["']/i) ||
    attr(/<ValidTo>([^<]*)<\/ValidTo>/i)
  );
  const transportTo = normalizeDateIso(
    attr(/<Transport[^>]*to=["']([^"']*)["']/i) ||
    attr(/transportValidTo=["']([^"']*)["']/i)
  );
  const validFrom = normalizeDateIso(
    attr(/(?:issueDate|validFrom|issuedAt)=["']([^"']*)["']/i) ||
    attr(/<IssueDate>([^<]*)<\/IssueDate>/i)
  );
  const issuingAuthority =
    attr(/(?:rto|issuingAuthority|organization)=["']([^"']*)["']/i) ||
    attr(/<IssuedBy[^>]*name=["']([^"']*)["']/i) ||
    'MoRTH / Parivahan (API Setu)';

  const covMatches = [
    ...xml.matchAll(/<Category[^>]*abbreviation=["']([^"']+)["']/gi),
    ...xml.matchAll(/(?:cov|vehicleClass|classes)=["']([^"']+)["']/gi),
    ...xml.matchAll(/<VehicleClass>([^<]+)<\/VehicleClass>/gi),
  ];
  const classes = covMatches
    .flatMap((m) => String(m[1] || '').split(/[,\s/]+/))
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);

  const statusAttr = attr(/<(?:DrivingLicense|Certificate)[^>]*status=["']([^"']*)["']/i);
  const revokedOrSuspended = /SUSPEND|CANCEL|REVOK|DISQUAL/i.test(statusAttr);
  const expiresAt = nonTransportTo || transportTo || null;

  return {
    dlNo,
    holderName,
    holderDob,
    validFrom,
    expiresAt,
    issuingAuthority,
    vehicleClasses: [...new Set(classes)],
    revokedOrSuspended,
    authentic: Boolean(dlNo && !revokedOrSuspended),
  };
}

/**
 * Builds documented HTTP request config for API Setu (MeitY / MoRTH), Karza (Perfios), Signzy, or generic provider.
 */
function buildAuthorizedDlRequest({ provider, baseUrl, apiKey, clientId, licenceNumber, dateOfBirth, holderName, userEmail, userPhone }) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  const dobIso = normalizeDateIso(dateOfBirth) || dateOfBirth || '';
  const prov = String(provider || '').toLowerCase();

  if (prov === 'apisetu') {
    const endpoint = /\/drvlc(\/certificate)?$/i.test(cleanBase)
      ? cleanBase
      : `${cleanBase}/transport/v3/drvlc/certificate`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/xml, application/json',
      'X-APISETU-APIKEY': apiKey,
    };
    if (clientId) headers['X-APISETU-CLIENTID'] = clientId;
    const body = {
      txnId: crypto.randomUUID(),
      format: 'xml',
      certificateParameters: {
        dlno: licenceNumber,
        ...(holderName ? { FullName: holderName } : {}),
        ...(dobIso ? { DOB: formatDdmmyyyyDash(dobIso) } : {}),
      },
      consentArtifact: {
        consent: {
          consentId: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          dataConsumer: { id: clientId || 'ryvon-rental' },
          dataProvider: { id: 'in.gov.transport' },
          purpose: { description: 'Verification of Driving Licence for motorcycle rental eligibility' },
          user: {
            idType: 'dlno',
            idNumber: maskDocumentRef(licenceNumber),
            ...(userPhone ? { mobile: String(userPhone) } : {}),
            ...(userEmail ? { email: String(userEmail) } : {}),
          },
        },
      },
    };
    return { endpoint, headers, body };
  }

  if (prov === 'karza') {
    const endpoint = /\/v\d+\/(?:dl|driving-license)/i.test(cleanBase) ? cleanBase : `${cleanBase}/v3/dl`;
    return {
      endpoint,
      headers: {
        'Content-Type': 'application/json',
        'x-karza-key': apiKey,
      },
      body: {
        dlNo: licenceNumber,
        ...(dobIso ? { dob: formatDdmmyyyySlash(dobIso) } : {}),
        consent: 'Y',
      },
    };
  }

  if (prov === 'signzy') {
    const endpoint = /\/driversLicenses\//i.test(cleanBase)
      ? cleanBase
      : `${cleanBase}/api/v3/driversLicenses/verify`;
    return {
      endpoint,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: apiKey,
      },
      body: {
        essentials: {
          number: licenceNumber,
          ...(dobIso ? { dob: dobIso } : {}),
        },
      },
    };
  }

  const endpoint = `${cleanBase}/dl/verify`;
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
  };
  if (clientId) headers['x-client-id'] = clientId;
  return {
    endpoint,
    headers,
    body: { dlNumber: licenceNumber, dob: dobIso },
  };
}

/**
 * Normalizes XML or JSON payloads returned by API Setu, Karza, Signzy, or generic transport providers.
 */
async function parseProviderHttpResponse(res, provider, cleanDlNo) {
  const ct = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '').toLowerCase() : '';
  let rawText = '';
  let data = null;

  if (typeof res.text === 'function') {
    rawText = await res.text().catch(() => '');
    const trimmed = rawText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { data = JSON.parse(trimmed); } catch { data = {}; }
    } else if (trimmed.startsWith('<')) {
      const xmlParsed = parseDrivingLicenceXmlPayload(trimmed, cleanDlNo);
      return {
        valid: xmlParsed.authentic,
        referenceId: `apisetu-xml-${maskDocumentRef(cleanDlNo)}`,
        name: xmlParsed.holderName,
        dob: xmlParsed.holderDob,
        validFrom: xmlParsed.validFrom,
        expiresAt: xmlParsed.expiresAt,
        issuingAuthority: xmlParsed.issuingAuthority,
        vehicleClasses: xmlParsed.vehicleClasses,
        reasonCode: xmlParsed.revokedOrSuspended ? 'LICENCE_SUSPENDED_OR_REVOKED' : undefined,
      };
    } else {
      data = {};
    }
  } else if (typeof res.json === 'function') {
    data = await res.json().catch(() => ({}));
  } else {
    data = {};
  }

  const prov = String(provider || '').toLowerCase();
  if (prov === 'karza' && data?.result) {
    const r = data.result;
    const ntTo = normalizeDateIso(r.validity?.nonTransport?.to || r.nonTransport?.to);
    const trTo = normalizeDateIso(r.validity?.transport?.to || r.transport?.to);
    const covs = Array.isArray(r.covDetails)
      ? r.covDetails.map((c) => c?.cov || c?.class || c).filter(Boolean)
      : Array.isArray(r.vehicleClasses) ? r.vehicleClasses : [];
    const revoked = /SUSPEND|CANCEL|REVOK|DISQUAL/i.test(String(r.status || ''));
    return {
      valid: !revoked && (data.statusCode === 101 || data.statusCode === undefined) && Boolean(r.dlNumber || r.name),
      referenceId: data.requestId || data.request_id || null,
      name: r.name || '',
      dob: normalizeDateIso(r.dob),
      validFrom: normalizeDateIso(r.issueDate || r.validity?.nonTransport?.from),
      expiresAt: ntTo || trTo || normalizeDateIso(r.validTo),
      issuingAuthority: r.rto || r.rtoCode || null,
      vehicleClasses: covs,
      reasonCode: revoked ? 'LICENCE_SUSPENDED_OR_REVOKED' : undefined,
    };
  }

  if (prov === 'signzy' && data?.result) {
    const r = data.result;
    const covs = Array.isArray(r.classOfVehicle)
      ? r.classOfVehicle
      : typeof r.classOfVehicle === 'string'
        ? r.classOfVehicle.split(/[,\s]+/).filter(Boolean)
        : Array.isArray(r.vehicleClasses) ? r.vehicleClasses : [];
    const revoked = /SUSPEND|CANCEL|REVOK|DISQUAL/i.test(String(r.status || ''));
    return {
      valid: !revoked && Boolean(r.dlNumber || r.name),
      referenceId: data.id || r.id || null,
      name: r.name || '',
      dob: normalizeDateIso(r.dob),
      validFrom: normalizeDateIso(r.issueDate || r.validFrom),
      expiresAt: normalizeDateIso(r.nonTransportValidTo || r.validUpto || r.expiresAt),
      issuingAuthority: r.rto || r.issuingAuthority || null,
      vehicleClasses: covs,
      reasonCode: revoked ? 'LICENCE_SUSPENDED_OR_REVOKED' : undefined,
    };
  }

  // Handle API Setu JSON wrapper containing embedded XML string or certificate object
  if (prov === 'apisetu' && typeof data?.xml === 'string' && data.xml.includes('<')) {
    const xmlParsed = parseDrivingLicenceXmlPayload(data.xml, cleanDlNo);
    return {
      valid: xmlParsed.authentic,
      referenceId: data.txnId || `apisetu-${maskDocumentRef(cleanDlNo)}`,
      name: xmlParsed.holderName,
      dob: xmlParsed.holderDob,
      validFrom: xmlParsed.validFrom,
      expiresAt: xmlParsed.expiresAt,
      issuingAuthority: xmlParsed.issuingAuthority,
      vehicleClasses: xmlParsed.vehicleClasses,
      reasonCode: xmlParsed.revokedOrSuspended ? 'LICENCE_SUSPENDED_OR_REVOKED' : undefined,
    };
  }

  // Standard / normalized JSON payload
  if (ct.includes('pdf')) {
    // Base64 or binary PDF retrieved from API Setu without parsed claims
    return { valid: false, reasonCode: 'UNPARSED_PDF_RESPONSE' };
  }
  return data;
}

/**
 * Verifies an Indian Driving Licence via DigiLocker issued documents.
 */
async function verifyViaDigilocker({ userId }) {
  const listed = await digilockerService.listIssuedDocuments(userId);
  if (!listed.ok) {
    return {
      status: listed.status,
      providerName: 'digilocker',
      reasonCode: listed.reasonCode,
      message: listed.message,
    };
  }

  const dlDoc = listed.items.find(
    (it) =>
      /DRVLC|DRIVING/i.test(String(it.doctype || it.name || '')) ||
      /transport/i.test(String(it.issuerid || it.uri || ''))
  );
  if (!dlDoc || !dlDoc.uri) {
    return {
      status: 'REJECTED',
      providerName: 'digilocker',
      reasonCode: 'DOCUMENT_NOT_FOUND',
      message: 'No issued Driving Licence was found in your connected DigiLocker account.',
    };
  }

  const pulled = await digilockerService.pullIssuedDocumentXml({ userId, uri: dlDoc.uri });
  if (!pulled.ok) {
    return {
      status: pulled.status,
      providerName: 'digilocker',
      reasonCode: pulled.reasonCode,
      message: pulled.message,
    };
  }

  const parsed = parseDrivingLicenceXmlPayload(pulled.xmlText, '');
  if (parsed.revokedOrSuspended) {
    return {
      status: 'REJECTED',
      providerName: 'digilocker',
      providerRef: pulled.providerRef,
      maskedReference: parsed.dlNo ? maskDocumentRef(parsed.dlNo) : '****',
      reasonCode: 'LICENCE_SUSPENDED_OR_REVOKED',
      message: 'Driving Licence status reported as suspended or revoked by issuing authority.',
    };
  }

  return {
    status: 'VERIFIED',
    providerName: 'digilocker',
    providerRef: pulled.providerRef,
    holderName: parsed.holderName,
    holderDob: parsed.holderDob,
    maskedReference: parsed.dlNo ? maskDocumentRef(parsed.dlNo) : '****',
    issuingAuthority: parsed.issuingAuthority || dlDoc.issuer || 'MoRTH / Parivahan',
    vehicleClasses: parsed.vehicleClasses.length ? parsed.vehicleClasses : ['MCWG'],
    expiresAt: parsed.expiresAt,
    authentic: true,
    reasonCode: 'DIGILOCKER_DL_VERIFIED',
    message: 'Driving Licence retrieved and verified via official DigiLocker issuer record.',
  };
}

/**
 * Verifies an Indian Driving Licence via configured authorized transport record provider (API Setu, Karza, Signzy).
 * Validates normalized Indian DL structure before hitting external APIs and enforces non-production sandbox isolation.
 */
async function verifyViaAuthorizedProvider({
  licenceNumber,
  dateOfBirth,
  holderName = '',
  userEmail = '',
  userPhone = '',
}) {
  const clean = String(licenceNumber || '').toUpperCase().replace(/[\s/-]+/g, '').trim();
  const isTestTag = isDlSandboxAllowed() && /TIMEOUT|EXPIRED|REJECT|MISMATCH|TEST/.test(clean);
  const formatMeta = validateIndianDlFormat(clean);

  if (!clean || clean.length < 6 || (!isTestTag && !formatMeta.valid)) {
    return {
      status: 'REJECTED',
      providerName: config.dlProvider || 'unconfigured',
      reasonCode: 'INVALID_LICENCE_FORMAT',
      message: 'Invalid Indian Driving Licence number format.',
    };
  }

  if (isDlSandboxAllowed()) {
    if (clean.includes('TIMEOUT')) {
      return { status: 'TEMPORARILY_UNAVAILABLE', providerName: 'sandbox', isSandbox: true, reasonCode: 'PROVIDER_TIMEOUT', message: 'Simulated DL provider timeout.' };
    }
    if (clean.includes('EXPIRED')) {
      return {
        status: 'EXPIRED',
        providerName: 'sandbox',
        isSandbox: true,
        providerRef: `sbx-dl-${Date.now()}`,
        maskedReference: maskDocumentRef(clean),
        vehicleClasses: ['MCWG'],
        expiresAt: '2020-01-01',
        reasonCode: 'LICENCE_EXPIRED',
        message: 'Sandbox test case: driving licence has expired.',
      };
    }
    if (clean.includes('REJECT')) {
      return {
        status: 'REJECTED',
        providerName: 'sandbox',
        isSandbox: true,
        providerRef: `sbx-dl-${Date.now()}`,
        reasonCode: 'LICENCE_NOT_FOUND',
        message: 'Sandbox test case: driving licence record not found or suspended.',
      };
    }
    if (clean.includes('MISMATCH')) {
      return {
        status: 'VERIFIED',
        providerName: 'sandbox',
        isSandbox: true,
        providerRef: `sbx-dl-${Date.now()}`,
        holderName: 'UNRELATED PERSON XYZ',
        holderDob: '1980-01-01',
        maskedReference: maskDocumentRef(clean),
        issuingAuthority: 'KA01 Bengaluru RTO',
        vehicleClasses: ['MCWG'],
        validFrom: '2020-01-01',
        expiresAt: '2035-12-31',
        authentic: true,
        reasonCode: 'SANDBOX_VERIFIED',
        message: '[NON-PRODUCTION SANDBOX TEST] Synthetic sandbox record.',
      };
    }
    return {
      status: 'VERIFIED',
      providerName: 'sandbox',
      isSandbox: true,
      providerRef: `sbx-dl-${Date.now()}`,
      holderName: '',
      holderDob: normalizeDateIso(dateOfBirth),
      maskedReference: maskDocumentRef(clean),
      issuingAuthority: 'KA01 Bengaluru RTO',
      vehicleClasses: ['MCWG', 'LMV'],
      validFrom: '2020-01-01',
      expiresAt: '2035-12-31',
      authentic: true,
      reasonCode: 'SANDBOX_VERIFIED',
      message: '[NON-PRODUCTION SANDBOX TEST] Verified in local sandbox mode only (NOT a government verification).',
    };
  }

  const cfg = getDlConfigStatus();
  if (!cfg.providerReady) {
    return {
      status: 'PENDING_CONFIGURATION',
      providerName: config.dlProvider || 'unconfigured',
      reasonCode: 'DL_PROVIDER_NOT_CONFIGURED',
      message: 'Official verification unavailable – configuration required.',
    };
  }

  const reqSpec = buildAuthorizedDlRequest({
    provider: config.dlProvider,
    baseUrl: config.dlBaseUrl,
    apiKey: config.dlApiKey,
    clientId: config.dlClientId,
    licenceNumber: clean,
    dateOfBirth,
    holderName,
    userEmail,
    userPhone,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(reqSpec.endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: reqSpec.headers,
      body: JSON.stringify(reqSpec.body),
    });

    if (res.status === 401 || res.status === 403) {
      return {
        status: 'PENDING_CONFIGURATION',
        providerName: config.dlProvider,
        reasonCode: 'INVALID_PROVIDER_CREDENTIALS',
        message: 'Driving Licence verification provider credentials were rejected.',
      };
    }
    if (res.status === 429 || res.status >= 500) {
      return {
        status: 'TEMPORARILY_UNAVAILABLE',
        providerName: config.dlProvider,
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Transport record verification provider is temporarily unavailable.',
      };
    }
    if (res.status === 404) {
      return {
        status: 'REJECTED',
        providerName: config.dlProvider,
        reasonCode: 'LICENCE_NOT_FOUND',
        message: 'Driving Licence number could not be found in transport records.',
      };
    }
    if (!res.ok) {
      logger.warn('dl.provider_error', { provider: config.dlProvider, status: res.status });
      return {
        status: 'TEMPORARILY_UNAVAILABLE',
        providerName: config.dlProvider,
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Driving Licence verification service returned an unexpected error.',
      };
    }

    const data = await parseProviderHttpResponse(res, config.dlProvider, clean);

    const expiresAt = normalizeDateIso(data.expiresAt || data.validTo);
    if (expiresAt && isDateExpired(expiresAt)) {
      return {
        status: 'EXPIRED',
        providerName: config.dlProvider,
        providerRef: data.referenceId || null,
        maskedReference: maskDocumentRef(clean),
        expiresAt,
        reasonCode: 'LICENCE_EXPIRED',
        message: 'This Driving Licence has expired.',
      };
    }

    const classes = Array.isArray(data.vehicleClasses) ? data.vehicleClasses : [];
    if (data.reasonCode === 'LICENCE_SUSPENDED_OR_REVOKED') {
      return {
        status: 'REVOKED',
        providerName: config.dlProvider,
        providerRef: data.referenceId || null,
        maskedReference: maskDocumentRef(clean),
        reasonCode: 'LICENCE_SUSPENDED_OR_REVOKED',
        message: 'Driving Licence has been suspended or revoked by the issuing transport authority.',
      };
    }
    if (!data.valid) {
      return {
        status: 'REJECTED',
        providerName: config.dlProvider,
        providerRef: data.referenceId || null,
        maskedReference: maskDocumentRef(clean),
        reasonCode: data.reasonCode || 'LICENCE_INVALID',
        message: 'Driving Licence could not be authenticated by the transport record provider.',
      };
    }

    return {
      status: 'VERIFIED',
      providerName: config.dlProvider,
      providerRef: data.referenceId || null,
      holderName: data.name || data.holderName || '',
      holderDob: normalizeDateIso(data.dob),
      maskedReference: maskDocumentRef(clean),
      issuingAuthority: data.issuingAuthority || data.rto || null,
      vehicleClasses: classes,
      validFrom: normalizeDateIso(data.validFrom),
      expiresAt,
      authentic: true,
      reasonCode: 'DL_PROVIDER_VERIFIED',
      message: 'Driving Licence verified against authorized transport records.',
    };
  } catch (err) {
    logger.warn('dl.provider_exception', { provider: config.dlProvider, message: err.message });
    return {
      status: 'TEMPORARILY_UNAVAILABLE',
      providerName: config.dlProvider,
      reasonCode: err.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      message: 'Driving Licence verification provider timed out or was unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Verifies a signed Indian Driving Licence QR payload (detached RSA-SHA256 signature over compact JSON claims)
 * when an official state transport / Sarathi public key is configured (DL_QR_PUBLIC_KEY_PEM).
 */
function verifySignedDlQrPayload({ qrPayload, publicKeyPem = config.dlQrPublicKeyPem }) {
  const raw = String(qrPayload || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      status: 'REJECTED',
      providerName: 'dl_signed_qr',
      reasonCode: 'CORRUPTED_DOCUMENT',
      message: 'Driving Licence QR payload format is invalid or unreadable.',
    };
  }
  if (!publicKeyPem || (!publicKeyPem.includes('BEGIN PUBLIC KEY') && !publicKeyPem.includes('BEGIN CERTIFICATE'))) {
    return {
      status: 'PENDING_CONFIGURATION',
      providerName: 'dl_signed_qr',
      reasonCode: 'DL_QR_KEY_NOT_CONFIGURED',
      message: 'Official Driving Licence QR public key (DL_QR_PUBLIC_KEY_PEM) is not configured on this server.',
    };
  }
  try {
    const payloadBuf = Buffer.from(parts[0], 'base64url');
    const sigBuf = Buffer.from(parts[1], 'base64url');
    const ok = crypto.createVerify('RSA-SHA256').update(payloadBuf).verify(publicKeyPem, sigBuf);
    if (!ok) {
      return {
        status: 'REJECTED',
        providerName: 'dl_signed_qr',
        reasonCode: 'INVALID_SIGNATURE',
        message: 'Driving Licence QR cryptographic signature verification failed.',
      };
    }
    const claims = JSON.parse(payloadBuf.toString('utf8'));
    const formatMeta = validateIndianDlFormat(claims.dlNumber || '');
    const validNt = normalizeDateIso(claims.validNonTransportTill || claims.validTo || claims.expiresAt);
    const validTr = normalizeDateIso(claims.validTransportTill);
    const effectiveExp = validNt || validTr || null;
    if (effectiveExp && isDateExpired(effectiveExp)) {
      return {
        status: 'EXPIRED',
        providerName: 'dl_signed_qr',
        maskedReference: maskDocumentRef(formatMeta.normalized || claims.dlNumber || ''),
        expiresAt: effectiveExp,
        reasonCode: 'LICENCE_EXPIRED',
        message: `Driving Licence expired on ${effectiveExp}.`,
      };
    }
    const classes = Array.isArray(claims.vehicleClasses) ? claims.vehicleClasses : ['MCWG'];
    return {
      status: 'VERIFIED',
      providerName: 'dl_signed_qr',
      providerRef: `dlqr-${maskDocumentRef(formatMeta.normalized || '')}`,
      holderName: claims.holderName || claims.name || '',
      holderDob: normalizeDateIso(claims.dob),
      maskedReference: maskDocumentRef(formatMeta.normalized || claims.dlNumber || ''),
      issuingAuthority: claims.issuingAuthority || formatMeta.rtoCode || 'RTO',
      issuingState: formatMeta.stateCode || null,
      vehicleClasses: classes,
      validFrom: normalizeDateIso(claims.issuedAt),
      expiresAt: effectiveExp,
      authentic: true,
      reasonCode: 'DL_QR_SIGNATURE_VERIFIED',
      message: 'Driving Licence QR cryptographic signature verified.',
    };
  } catch {
    return {
      status: 'REJECTED',
      providerName: 'dl_signed_qr',
      reasonCode: 'CORRUPTED_DOCUMENT',
      message: 'Driving Licence QR payload could not be decoded.',
    };
  }
}

module.exports = {
  getDlConfigStatus,
  verifyViaDigilocker,
  verifyViaAuthorizedProvider,
  verifySignedDlQrPayload,
  buildAuthorizedDlRequest,
  parseProviderHttpResponse,
  parseDrivingLicenceXmlPayload,
};
