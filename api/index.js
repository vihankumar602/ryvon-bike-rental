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

  return app(req, res);
};
