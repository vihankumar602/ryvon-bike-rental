const ENV_API_BASE_URL =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_BASE_URL) || '';

export const API_BASE_URL = (
  (typeof window !== 'undefined' && window.RYVON_API_BASE_URL) ||
  ENV_API_BASE_URL ||
  '/api'
).replace(/\/+$/, '');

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
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };

    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = getCsrfToken();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }

    const fetchOpts = {
      ...options,
      method,
      headers,
      credentials: 'include',
    };

    const url = `${API_BASE_URL}${endpoint}`;
    let res;
    try {
      res = await fetch(url, fetchOpts);
    } catch {
      const err = new Error('Unable to connect to RYVON API service. Please verify the backend server is running.');
      err.isNetworkError = true;
      throw err;
    }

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
      if (!message) {
        if (res.status === 500) {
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

    const payload = json?.data !== undefined ? json.data : json;
    if (payload && typeof payload === 'object' && payload.csrfToken) {
      setCsrfToken(payload.csrfToken);
    }
    return payload;
  },
  get(endpoint, options) { return this.request(endpoint, { ...options, method: 'GET' }); },
  post(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }); },
  patch(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }); },
  put(endpoint, body, options) { return this.request(endpoint, { ...options, method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }); },
  delete(endpoint, options) { return this.request(endpoint, { ...options, method: 'DELETE' }); },
};

export default api;
