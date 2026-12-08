require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');
const app = express();
app.set('trust proxy', 1); // Fly.io / Railway reverse proxy: trust first hop for rate limiting and real IPs

// Bind the port and register the health route BEFORE any heavy initialisation.
// db.js, schema migrations, and route loading are synchronous and can take 10-30 s
// on a cold shared-CPU container. Calling listen() first lets the OS buffer incoming
// connections so health-check probes are queued and served the moment init finishes.
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'onfleet-api', time: new Date().toISOString() }));
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`🏍️  OnFleet API listening on :${PORT}`));

const UPLOAD_DIRS = require('./uploadPaths');
const uploadRoots = [
  UPLOAD_DIRS.base,
  path.join(__dirname, '../uploads'),
  path.join(__dirname, '../../uploads')
];

function resolveUploadPath(relativePath) {
  const normalized = path.normalize(relativePath).replace(/^([/\\])+/, '');
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) return null;
  for (const root of uploadRoots) {
    const absolutePath = path.join(root, normalized);
    if (absolutePath.startsWith(root) && fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile()) {
      return absolutePath;
    }
  }
  return null;
}

function sendMissingUpload(res, relativePath) {
  return res.status(404).format({
    'application/json': () => res.json({ error: 'Uploaded file not found', path: `/uploads/${relativePath}` }),
    'text/html': () => res.send(`<h1>Uploaded file not found</h1><p>The file <code>/uploads/${relativePath}</code> is missing or no longer available on this server.</p>`),
    default: () => res.type('text/plain').send(`Uploaded file not found: /uploads/${relativePath}`)
  });
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getShareMeta(req) {
  const origin = `${req.protocol}://${req.get('host')}`;
  const url = `${origin}${req.originalUrl || req.path || '/'}`;
  const pathName = String(req.path || '/');

  const defaults = {
    title: 'OnFleet Africa — Rent to Own. Ride. Earn. Own.',
    description: 'OnFleet Africa — Rent-to-own delivery bikes for South African riders. No deposit. Free monthly servicing. Own in 18 months.',
    image: `${origin}/logo.png`,
    url
  };

  if (pathName === '/fleet' || pathName === '/fleet/') {
    return {
      title: 'OnFleet Africa Fleet Owner Platform — Launch and manage your fleet',
      description: 'The OnFleet fleet-owner platform is live. Create a company account, manage bikes and agreements, capture payments, and run daily fleet operations from one workspace.',
      image: `${origin}/logo.png`,
      url
    };
  }

  return defaults;
}

function injectShareMeta(template, meta) {
  return String(template || '')
    .replace(/<title>.*?<\/title>/i, `<title>${escapeHtml(meta.title)}</title>`)
    .replace(/<meta name="description" content="[^"]*"\s*\/>/i, `<meta name="description" content="${escapeHtml(meta.description)}" />`)
    .replace(/<meta property="og:title" content="[^"]*"\s*\/>/i, `<meta property="og:title" content="${escapeHtml(meta.title)}" />`)
    .replace(/<meta property="og:description" content="[^"]*"\s*\/>/i, `<meta property="og:description" content="${escapeHtml(meta.description)}" />`)
    .replace(/<meta property="og:image" content="[^"]*"\s*\/>/i, `<meta property="og:image" content="${escapeHtml(meta.image)}" />`)
    .replace(/<meta property="og:url" content="[^"]*"\s*\/>/i, `<meta property="og:url" content="${escapeHtml(meta.url)}" />`)
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/>/i, `<meta name="twitter:title" content="${escapeHtml(meta.title)}" />`)
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/>/i, `<meta name="twitter:description" content="${escapeHtml(meta.description)}" />`)
    .replace(/<meta name="twitter:image" content="[^"]*"\s*\/>/i, `<meta name="twitter:image" content="${escapeHtml(meta.image)}" />`);
}

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false, crossOriginEmbedderPolicy: false }));

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL || '')
  .split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);

// Per-request cors so we can infer self-origin from Host when no allowlist is configured
app.use((req, res, next) => {
  cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // same-origin / server-to-server
      if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      if (ALLOWED_ORIGINS.length === 0) {
        // No explicit allowlist — allow the server's own host (monolithic deployment).
        // Take first value only in case proxy stacks multiple entries (e.g. "https,https").
        const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
        const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        if (origin === `${proto}://${host}`) return cb(null, true);
        // Also compare just hostnames to tolerate internal port mismatches
        try {
          const originHostname = new URL(origin).hostname;
          const serverHostname = host.split(':')[0];
          if (originHostname && serverHostname && originHostname === serverHostname) return cb(null, true);
        } catch { /* invalid origin URL */ }
        // Allow localhost in development
        if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return cb(null, true);
      }
      // Always log when blocking — runs even when ALLOWED_ORIGINS is set to a wrong value
      {
        const _proto = (req.headers['x-forwarded-proto'] || req.protocol || '?').split(',')[0].trim();
        const _host = (req.headers['x-forwarded-host'] || req.headers.host || '?').split(',')[0].trim();
        console.warn(`[CORS] blocked origin="${origin}" proto="${_proto}" host="${_host}" allowlist=[${ALLOWED_ORIGINS.join(', ')}] — update ALLOWED_ORIGINS env var`);
      }
      cb(new Error('CORS: origin not allowed'));
    },
    credentials: true
  })(req, res, next);
});
app.use(morgan('dev'));
// Webhook must receive the raw body for HMAC validation — register before express.json()
app.use('/api/payments/paystack/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '5mb' }));
app.get(/^\/uploads\/(.+)$/, (req, res) => {
  const relativePath = String(req.params[0] || '');
  let absolutePath = resolveUploadPath(relativePath);
  if (!absolutePath) {
    const regenerated = require('./services/contracts').ensureContractSnapshotForRelativePath(relativePath);
    absolutePath = regenerated?.absolutePath || null;
  }
  if (!absolutePath) return sendMissingUpload(res, relativePath);
  // Uploads are user-supplied: never let one run script on this origin.
  // PDFs are exempt because browsers refuse to open their PDF viewer in a sandboxed document.
  if (path.extname(absolutePath).toLowerCase() !== '.pdf') res.setHeader('Content-Security-Policy', 'sandbox');
  return res.sendFile(absolutePath);
});
app.head(/^\/uploads\/(.+)$/, (req, res) => {
  const relativePath = String(req.params[0] || '');
  let absolutePath = resolveUploadPath(relativePath);
  if (!absolutePath) {
    const regenerated = require('./services/contracts').ensureContractSnapshotForRelativePath(relativePath);
    absolutePath = regenerated?.absolutePath || null;
  }
  if (!absolutePath) return sendMissingUpload(res, relativePath);
  return res.sendFile(absolutePath);
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/kyc', require('./routes/kyc'));
app.use('/api/bikes', require('./routes/bikes'));
app.use('/api/applications', require('./routes/applications'));
app.use('/api/agreements', require('./routes/agreements'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/imports', require('./routes/imports'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/pilot', require('./routes/pilot'));
app.use('/api/fleet', require('./routes/fleet'));
app.use('/api/workshop', require('./routes/workshop'));
app.use('/api/v1', require('./routes/apiV1'));
app.use('/api/tracking', require('./routes/tracking'));
app.use('/api/public', require('./routes/public'));

// Block .git directory from being served publicly
app.use((req, res, next) => {
  if (/^\/\.git(\/|$)/i.test(req.path)) return res.status(404).end();
  next();
});

// Serve built frontend (production preview)
const frontendDist = path.join(__dirname, '../../frontend/dist');
const frontendIndexPath = path.join(frontendDist, 'index.html');
if (fs.existsSync(frontendDist)) {
  // Vite content-hashes everything in /assets, so those files can be cached forever
  app.use('/assets', express.static(path.join(frontendDist, 'assets'), { immutable: true, maxAge: '1y' }));
  app.use(express.static(frontendDist));
  // A missing /assets file must 404: answering with the HTML shell breaks pages still on the previous build
  app.get(/^\/(?!api|uploads|assets\/).*/, (req, res, next) => {
    fs.readFile(frontendIndexPath, 'utf8', (error, html) => {
      if (error) return next(error);
      const meta = getShareMeta(req);
      res.type('html').send(injectShareMeta(html, meta));
    });
  });
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Server error' });
});

// Prevent unhandled rejections and uncaught exceptions from crashing the process.
// Log them so they're visible in Railway logs, but keep the server up.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const { ensureSuperadminFromEnv } = require('./services/bootstrapSuperadmin');
const superadminBootstrap = ensureSuperadminFromEnv();
if (superadminBootstrap?.skipped) {
  console.log(`ℹ️  Superadmin bootstrap skipped: ${superadminBootstrap.reason}`);
} else {
  console.log(`🔐 Superadmin ${superadminBootstrap.created ? 'created' : 'updated'} for ${superadminBootstrap.email}`);
}

if (process.env.NODE_ENV !== 'test') {
  require('./services/webhookDispatch');
  require('./migrations/trackingPgSchema').runTrackingSchema().then(async () => {
    // Backfill last_known_lat/lng from Postgres for bikes where SQLite has null
    // (restores positions lost after a volume rollback)
    try {
      const pgDb = require('./pgDb');
      const db   = require('./db');
      const nullBikes = db.prepare(`SELECT id FROM bikes WHERE last_known_lat IS NULL`).all();
      if (nullBikes.length) {
        const ids = nullBikes.map(b => b.id);
        const { rows } = await pgDb.query(
          `SELECT b.bike_id, p.lat, p.lng, p.recorded_at
           FROM unnest($1::int[]) AS b(bike_id)
           CROSS JOIN LATERAL (
             SELECT lat, lng, recorded_at FROM gps_pings
             WHERE bike_id = b.bike_id ORDER BY recorded_at DESC LIMIT 1
           ) p`,
          [ids]
        );
        const stmt = db.prepare(`UPDATE bikes SET last_known_lat=?, last_known_lng=?, last_location_at=? WHERE id=? AND last_known_lat IS NULL`);
        let restored = 0;
        // pg returns timestamptz as a Date, which SQLite can't bind; store ISO like the ingestion path
        for (const r of rows) { stmt.run(r.lat, r.lng, new Date(r.recorded_at).toISOString(), r.bike_id); restored++; }
        if (restored) console.log(`[startup] Restored GPS positions for ${restored} bikes from Postgres`);
      }
    } catch (e) {
      console.error('[startup] GPS position backfill failed:', e.message);
    }
    require('./services/scheduler').start();
    const TCP_PORT = Number(process.env.TELTONIKA_TCP_PORT || 5000);
    require('./tcp/teltonikaServer').start(TCP_PORT);
  }).catch((err) => {
    console.error('[startup] Postgres schema failed, starting anyway:', err.message);
    require('./services/scheduler').start();
    const TCP_PORT = Number(process.env.TELTONIKA_TCP_PORT || 5000);
    require('./tcp/teltonikaServer').start(TCP_PORT);
  });
}
