let app = null;
let initError = null;

function getMissingEnvVars() {
  const missing = [];
  if (!process.env.DATABASE_URL || !/^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL)) {
    missing.push('DATABASE_URL');
  }
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    missing.push('JWT_SECRET');
  }
  return missing;
}

function resolveVercelApiUrl(req) {
  const rawUrl = String(req.url || '/');
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const rewrittenPath = parsed.searchParams.get('__vercel_path');
    if (rewrittenPath !== null) {
      parsed.searchParams.delete('__vercel_path');
      const cleanedSubpath = String(rewrittenPath || '').replace(/^\/+/, '').replace(/^api\/+/, '');
      const qs = parsed.searchParams.toString();
      return `/api/${cleanedSubpath}${qs ? `?${qs}` : ''}`.replace(/\/+(?=\?|$)/, '') || '/api';
    }
  } catch {
    // fall through to header resolution
  }

  if (rawUrl.startsWith('/api/index.js')) {
    const originalHeader =
      req.headers['x-vercel-original-url'] ||
      req.headers['x-forwarded-uri'] ||
      req.headers['x-invoke-path'] ||
      req.headers['x-matched-path'] ||
      '';
    const candidate = String(originalHeader || '');
    if (candidate.startsWith('/api/') && !candidate.startsWith('/api/index.js')) {
      return candidate;
    }
  } else if (rawUrl && !rawUrl.startsWith('/api')) {
    return `/api${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
  }
  return rawUrl;
}

module.exports = (req, res) => {
  const missing = getMissingEnvVars();
  if (missing.length > 0) {
    return res.status(503).json({
      error: {
        code: 'BACKEND_NOT_CONFIGURED',
        message: `Backend environment variables missing or invalid: ${missing.join(', ')}. Configure them in Vercel Project Settings -> Environment Variables.`
      }
    });
  }

  if (!app && !initError) {
    try {
      app = require('../server/src/app');
    } catch (err) {
      initError = err;
      console.error('[vercel-api] Failed to initialize Express app:', err);
    }
  }

  if (initError || !app) {
    return res.status(500).json({
      error: {
        code: 'BACKEND_INIT_FAILED',
        message: 'Backend initialization failed.'
      }
    });
  }

  req.url = resolveVercelApiUrl(req);
  if (req.url.startsWith('/api/api/')) {
    req.url = req.url.slice(4);
  }

  return app(req, res);
};
