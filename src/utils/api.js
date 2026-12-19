const ENV_API_BASE_URL =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_BASE_URL) || '';

const RAW_API_BASE = (
  (typeof window !== 'undefined' && window.RYVON_API_BASE_URL) ||
  ENV_API_BASE_URL ||
  '/api'
).trim().replace(/\/+$/, '');

function normalizeApiBaseUrl(rawBase) {
  if (!rawBase || rawBase === '/') return '/api';
  if (/^https?:\/\//i.test(rawBase)) {
    try {
      const parsed = new URL(rawBase);
      if (!parsed.pathname || parsed.pathname === '/') {
        return `${parsed.origin}/api`;
      }
    } catch {
      return rawBase;
    }
  }
  return rawBase;
}

export const API_BASE_URL = normalizeApiBaseUrl(RAW_API_BASE);

export const AUTH_USER_KEY = 'ryvon-auth-user';
export const AUTH_TOKEN_KEY = 'ryvon-auth-token';

// Memory-only CSRF state (session cookies are HttpOnly; never persisted in localStorage)
let memoryCsrfToken = null;

export const getCookie = (name) => {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
};

export const setCsrfToken = (token) => {
  if (token) memoryCsrfToken = token;
};

export const getCsrfToken = () => getCookie('ryvon_csrf') || memoryCsrfToken;

// Legacy exports kept safe: never store long-lived bearer tokens in localStorage/sessionStorage.
export const getAuthToken = () => null;
export const saveAuthToken = () => {};

export const clearAuthStorage = () => {
  memoryCsrfToken = null;
  try {
    localStorage.removeItem(AUTH_USER_KEY);
    sessionStorage.removeItem(AUTH_USER_KEY);
    localStorage.removeItem(AUTH_TOKEN_KEY);
    sessionStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // ignore storage access issues
  }
};

export const api = {
  async request(endpoint, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    const headers = {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {}),
    };

    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = getCsrfToken();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }

    const isVerificationWrite = !['GET', 'HEAD'].includes(method) && endpoint.startsWith('/verification/');
    const timeoutMs = Number(options.timeoutMs || (isVerificationWrite ? 120000 : 45000));
    const controller = !options.signal && typeof AbortController !== 'undefined' && timeoutMs > 0
      ? new AbortController()
      : null;
    const timerId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    const fetchOpts = {
      ...options,
      method,
      headers,
      credentials: 'include',
      signal: options.signal || controller?.signal,
    };

    const url = `${API_BASE_URL}${endpoint}`;
    let res;
    try {
      res = await fetch(url, fetchOpts);
    } catch (err) {
      if (timerId) clearTimeout(timerId);
      const isAbort = err?.name === 'AbortError';
      const errOut = new Error(
        isAbort
          ? (isVerificationWrite
              ? 'Document verification took longer than expected and timed out. Your document may still be processing; please retry.'
              : 'Request timed out while waiting for the server. Please verify your connection or try again.')
          : 'Unable to connect to RYVON API service. Please verify the backend server is running.'
      );
      errOut.isNetworkError = !isAbort;
      errOut.isTimeout = isAbort;
      errOut.code = isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR';
      throw errOut;
    }
    if (timerId) clearTimeout(timerId);

    let json = null;
    try {
      const text = await res.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    const isGatewayDown =
      json?.error?.code === 'BACKEND_OFFLINE' ||
      (!res.ok && (res.status === 502 || res.status === 503 || res.status === 504) && !json?.error?.code);
    if (isGatewayDown) {
      const err = new Error(
        json?.error?.message || 'Backend service is temporarily unavailable. Please try again shortly.'
      );
      err.isNetworkError = true;
      err.status = res.status;
      err.code = json?.error?.code;
      throw err;
    }

    if (!res.ok) {
      let message = json?.error?.message || json?.error?.code;
      if (Array.isArray(json?.error?.details) && json.error.details.length > 0) {
        const first = json.error.details[0];
        const detailMsg = first?.field ? `${first.field}: ${first.message}` : first?.message;
        if (detailMsg) message = `${message || 'Validation failed'} (${detailMsg})`;
      }
      if (res.status === 404 && (!message || /^route not found$/i.test(message))) {
        message = endpoint.startsWith('/verification/')
          ? `Verification endpoint not found (${endpoint}). Restart the backend server or verify API routing.`
          : `API endpoint not found (${endpoint}).`;
      }
      if (!message) {
        if (res.status === 413) {
          message = 'Image or file exceeds the upload limit. Try cropping closer to the QR code or using a smaller file.';
        } else if (res.status === 500) {
          message = 'Server encountered an unexpected error. Please try again.';
        } else if (res.status === 503) {
          message = 'Service is temporarily unavailable. Please try again shortly.';
        } else {
          message = `Request failed (${res.status})`;
        }
      }
      const err = new Error(message);
      err.status = res.status;
      err.code = json?.error?.code;
      err.details = json?.error?.details;
      err.requestId = json?.error?.requestId;
      throw err;
    }

    const payload =
      json?.outcome !== undefined
        ? json
        : (json?.data !== undefined ? json.data : json);
    if (payload && typeof payload === 'object' && payload.csrfToken) {
      setCsrfToken(payload.csrfToken);
    }
    return payload;
  },
  get(endpoint, options) { return this.request(endpoint, { ...options, method: 'GET' }); },
  post(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }); },
  postFormData(endpoint, formData, options = {}) {
    if (typeof options.onUploadProgress !== 'function' || typeof XMLHttpRequest === 'undefined') {
      return this.request(endpoint, { ...options, method: 'POST', body: formData });
    }
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const timeoutMs = Number(options.timeoutMs || 120000);
      xhr.open('POST', `${API_BASE_URL}${endpoint}`, true);
      xhr.withCredentials = true;
      xhr.timeout = timeoutMs;
      const csrf = getCsrfToken();
      if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          options.onUploadProgress(Math.min(1, Math.max(0, evt.loaded / evt.total)));
        }
      };
      xhr.upload.onload = () => {
        options.onUploadProgress(1, { uploadCompleted: true });
      };

      const makeNetErr = (msg, isTimeout = false) => {
        const e = new Error(msg);
        e.isNetworkError = !isTimeout;
        e.isTimeout = isTimeout;
        e.code = isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR';
        return e;
      };

      xhr.onerror = () => reject(makeNetErr('Unable to connect to RYVON API service. Please verify the backend server is running.', false));
      xhr.ontimeout = () => reject(makeNetErr('Document verification took longer than expected and timed out. Please retry.', true));
      xhr.onabort = () => reject(makeNetErr('Verification upload was cancelled.', true));

      xhr.onload = () => {
        let json = null;
        try {
          json = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          json = null;
        }
        const status = xhr.status || 0;
        const ok = status >= 200 && status < 300;
        const isGatewayDown =
          json?.error?.code === 'BACKEND_OFFLINE' ||
          (!ok && (status === 502 || status === 503 || status === 504) && !json?.error?.code);
        if (isGatewayDown) {
          const e = new Error(json?.error?.message || 'Backend service is temporarily unavailable. Please try again shortly.');
          e.isNetworkError = true;
          e.status = status;
          e.code = json?.error?.code;
          reject(e);
          return;
        }
        if (!ok) {
          let message = json?.error?.message || json?.error?.code;
          if (Array.isArray(json?.error?.details) && json.error.details.length > 0) {
            const first = json.error.details[0];
            const detailMsg = first?.field ? `${first.field}: ${first.message}` : first?.message;
            if (detailMsg) message = `${message || 'Validation failed'} (${detailMsg})`;
          }
          if (status === 404 && (!message || /^route not found$/i.test(message))) {
            message = `Verification endpoint not found (${endpoint}). Restart the backend server or verify API routing.`;
          }
          if (!message) {
            message = status === 413
              ? 'Image or file exceeds the upload limit. Try using a smaller file.'
              : status === 500
                ? 'Server encountered an unexpected error. Please try again.'
                : status === 503
                  ? 'Service is temporarily unavailable. Please try again shortly.'
                  : `Request failed (${status})`;
          }
          const e = new Error(message);
          e.status = status;
          e.code = json?.error?.code;
          e.details = json?.error?.details;
          e.requestId = json?.error?.requestId;
          reject(e);
          return;
        }
        const payload =
          json?.outcome !== undefined
            ? json
            : (json?.data !== undefined ? json.data : json);
        if (payload && typeof payload === 'object' && payload.csrfToken) {
          setCsrfToken(payload.csrfToken);
        }
        resolve(payload);
      };

      xhr.send(formData);
    });
  },
  patch(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }); },
  put(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }); },
  delete(endpoint, options) { return this.request(endpoint, { ...options, method: 'DELETE' }); },
};

export default api;
