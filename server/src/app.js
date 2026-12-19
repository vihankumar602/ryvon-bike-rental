const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const config = require('./config');
const requestContext = require('./middleware/requestContext');
const { apiLimiter } = require('./middleware/rateLimit');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const app = express();
app.disable('x-powered-by');
app.use((req, _res, next) => {
  if (req.url.startsWith('/api/api/')) {
    req.url = req.url.slice(4);
  }
  next();
});
if (config.trustProxy) {
  app.set('trust proxy', /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);
} else if (process.env.VERCEL) {
  app.set('trust proxy', 1);
}

// ---- API ------------------------------------------------------------------
// Helmet's default CSP would block the existing frontend's inline scripts/fonts, so it is
// applied to /api only; static frontend files are served exactly as they are today.
app.use('/api', helmet());
app.use('/api', requestContext);

const defaultDevOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];
const vercelOrigins = [
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
  process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : null,
  process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : null,
  config.appPublicUrl ? config.appPublicUrl.replace(/\/+$/, '') : null,
].filter(Boolean);
const allowedCors = config.corsOrigins.length
  ? (process.env.VERCEL ? [...new Set([...config.corsOrigins, ...vercelOrigins])] : config.corsOrigins)
  : (origin, callback) => {
      if (!origin || origin === 'null' || (!config.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
        return callback(null, true);
      }
      callback(null, defaultDevOrigins.includes(origin) || vercelOrigins.includes(origin));
    };

app.use(
  '/api',
  cors({
    origin: allowedCors,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
  })
);
app.use('/api', apiLimiter);

// Preserve rawBody for payment webhook signature verification and allow 8mb for base64 document uploads
app.use(
  '/api/payments/webhook',
  express.json({
    limit: '256kb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);
app.use('/api/verification/documents', express.json({ limit: '8mb' }));
app.use('/api/verification/qr', express.json({ limit: '8mb' }));
app.use('/api/verification/driving-licence', express.json({ limit: '8mb' }));
app.use('/api/verification/aadhaar', express.json({ limit: '4mb' }));
app.use('/api/users', express.json({ limit: '300kb' }));
app.use('/api', express.json({ limit: '50kb' }));

app.use('/api/health', require('./routes/health'));
app.use('/api/ready', (req, res, next) => {
  req.url = '/ready';
  require('./routes/health')(req, res, next);
});
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/phone', require('./routes/phone'));
app.use('/api/verification', require('./routes/verification'));
app.use('/api/bikes', require('./routes/bikes'));
app.use('/api/assets', require('./routes/assets'));
app.use('/api/extras', require('./routes/extras'));
app.use('/api/bookings', require('./routes/bookings'));
app.use('/api/ops', require('./routes/operations'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/support', require('./routes/support'));

// ---- Static frontend fallback (dist or public assets + SPA entry) -----------
const root = config.frontendDir;
const distDir = path.join(root, 'dist');
const publicAssetsDir = path.join(root, 'public', 'assets');
const legacyAssetsDir = path.join(root, 'assets');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
} else if (fs.existsSync(publicAssetsDir)) {
  app.use('/assets', express.static(publicAssetsDir));
} else if (fs.existsSync(legacyAssetsDir)) {
  app.use('/assets', express.static(legacyAssetsDir));
}
if (fs.existsSync(path.join(root, 'pages'))) {
  app.use('/pages', express.static(path.join(root, 'pages')));
}
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.get('/', (req, res) => res.sendFile(path.join(distDir, 'index.html')));
  app.get('/index.html', (req, res) => res.sendFile(path.join(distDir, 'index.html')));
} else if (fs.existsSync(path.join(root, 'index.html'))) {
  app.get('/', (req, res) => res.sendFile(path.join(root, 'index.html')));
  app.get('/index.html', (req, res) => res.sendFile(path.join(root, 'index.html')));
}

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
