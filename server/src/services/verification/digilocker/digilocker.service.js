const prisma = require('../../../db');
const logger = require('../../../utils/logger');
const { maskDocumentRef } = require('../crypto.utils');
const oauth = require('./digilocker.oauth');

async function getConnectionStatus(userId) {
  const cfg = oauth.getDigilockerConfigStatus();
  let session = null;
  if (prisma.digilockerSession && typeof prisma.digilockerSession.findFirst === 'function') {
    session = await prisma.digilockerSession.findFirst({
      where: { userId, status: 'ACTIVE', revokedAt: null, tokenExpiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, digilockerId: true, tokenExpiresAt: true, scope: true, createdAt: true },
    });
  }
  return {
    configured: cfg.configured,
    missingEnv: cfg.missing,
    connected: Boolean(session),
    expiresAt: session?.tokenExpiresAt ? session.tokenExpiresAt.toISOString() : null,
    digilockerIdMasked: session?.digilockerId ? maskDocumentRef(session.digilockerId) : null,
  };
}

/**
 * Fetches issued document metadata from the user's DigiLocker account using server-side access token.
 */
async function listIssuedDocuments(userId) {
  const cfg = oauth.getDigilockerConfigStatus();
  if (!cfg.configured) {
    return {
      ok: false,
      status: 'PENDING_CONFIGURATION',
      reasonCode: 'DIGILOCKER_NOT_CONFIGURED',
      message: 'DigiLocker API credentials are not configured on this server.',
      items: [],
    };
  }

  const active = await oauth.getActiveSessionWithToken(userId);
  if (!active) {
    return {
      ok: false,
      status: 'NOT_STARTED',
      reasonCode: 'DIGILOCKER_NOT_CONNECTED',
      message: 'Connect your DigiLocker account with explicit consent first.',
      items: [],
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${cfg.baseUrl}/public/oauth2/2/files/issued`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${active.accessToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      await prisma.digilockerSession.update({ where: { id: active.session.id }, data: { status: 'EXPIRED' } });
      return {
        ok: false,
        status: 'EXPIRED',
        reasonCode: 'DIGILOCKER_TOKEN_EXPIRED',
        message: 'Your DigiLocker authorization expired. Please reconnect.',
        items: [],
      };
    }
    if (!res.ok) {
      logger.warn('digilocker.issued_files_failed', { status: res.status });
      return {
        ok: false,
        status: 'TEMPORARILY_UNAVAILABLE',
        reasonCode: `DIGILOCKER_HTTP_${res.status}`,
        message: 'DigiLocker issued documents service returned an error.',
        items: [],
      };
    }

    const rawItems = Array.isArray(data.items) ? data.items : [];
    const items = rawItems.map((it) => ({
      name: it.name || '',
      type: it.type || '',
      doctype: it.doctype || '',
      uri: it.uri || '',
      issuer: it.issuer || '',
      issuerid: it.issuerid || '',
      date: it.date || null,
      mime: Array.isArray(it.mime) ? it.mime : [],
    }));

    return { ok: true, status: 'PROCESSING', items };
  } catch (err) {
    logger.warn('digilocker.issued_files_error', { message: err.message });
    return {
      ok: false,
      status: 'TEMPORARILY_UNAVAILABLE',
      reasonCode: err.name === 'AbortError' ? 'DIGILOCKER_TIMEOUT' : 'DIGILOCKER_UNREACHABLE',
      message: 'DigiLocker timed out or was unreachable.',
      items: [],
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Pulls an issuer-signed XML document from DigiLocker using its issued document URI.
 */
async function pullIssuedDocumentXml({ userId, uri }) {
  const cfg = oauth.getDigilockerConfigStatus();
  if (!cfg.configured) {
    return {
      ok: false,
      status: 'PENDING_CONFIGURATION',
      reasonCode: 'DIGILOCKER_NOT_CONFIGURED',
      message: 'DigiLocker API credentials are not configured on this server.',
    };
  }
  const active = await oauth.getActiveSessionWithToken(userId);
  if (!active) {
    return {
      ok: false,
      status: 'NOT_STARTED',
      reasonCode: 'DIGILOCKER_NOT_CONNECTED',
      message: 'Connect DigiLocker before pulling issued documents.',
    };
  }

  const cleanUri = String(uri || '').trim();
  if (!cleanUri || cleanUri.length > 200) {
    return { ok: false, status: 'REJECTED', reasonCode: 'INVALID_DOCUMENT_URI', message: 'Invalid DigiLocker document URI.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${cfg.baseUrl}/public/oauth2/1/xml/${encodeURIComponent(cleanUri)}`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${active.accessToken}` },
    });
    const xmlText = await res.text();
    if (res.status === 401) {
      await prisma.digilockerSession.update({ where: { id: active.session.id }, data: { status: 'EXPIRED' } });
      return { ok: false, status: 'EXPIRED', reasonCode: 'DIGILOCKER_TOKEN_EXPIRED', message: 'DigiLocker session expired. Please reconnect.' };
    }
    if (res.status === 404) {
      return { ok: false, status: 'REJECTED', reasonCode: 'DOCUMENT_NOT_FOUND', message: 'Issued document was not found in your DigiLocker.' };
    }
    if (!res.ok || !xmlText || !xmlText.includes('<')) {
      return { ok: false, status: 'TEMPORARILY_UNAVAILABLE', reasonCode: `DIGILOCKER_XML_HTTP_${res.status}`, message: 'Unable to retrieve issuer XML from DigiLocker.' };
    }

    return {
      ok: true,
      xmlText,
      providerRef: `dlkr:${cleanUri.slice(0, 64)}`,
    };
  } catch (err) {
    logger.warn('digilocker.pull_xml_error', { message: err.message });
    return {
      ok: false,
      status: 'TEMPORARILY_UNAVAILABLE',
      reasonCode: err.name === 'AbortError' ? 'DIGILOCKER_TIMEOUT' : 'DIGILOCKER_UNREACHABLE',
      message: 'DigiLocker timed out while retrieving document.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  getConnectionStatus,
  listIssuedDocuments,
  pullIssuedDocumentXml,
  initiateAuthorization: oauth.initiateAuthorization,
  exchangeCodeForToken: oauth.exchangeCodeForToken,
  revokeSession: oauth.revokeSession,
};
