'use strict';
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');
const rateLimit = require('express-rate-limit');

const UPLOAD_DIRS = require('./uploadPaths');
const uploadAccess = require('./services/uploadAccess');
const { brand, isDefault, manifestFor, brandScriptTag } = require('./brand');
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

// Files the /uploads route must never serve, whichever backend holds them.
//
// That route has no authorization check — an unguessable filename is its only
// defence, as its own comment admits. Anything genuinely private is written
// outside UPLOAD_DIRS.base so the disk path cannot reach it (see
// services/theftCasePhotos.js), but an object store is one flat namespace: with
// R2 configured, /uploads/private/theft-case-photos/<name> would fetch exactly
// the key the uploader wrote. This closes that door too, so the two storage
// backends cannot disagree about what is public.
function isPrivateUpload(relativePath) {
  const normalized = path.normalize(String(relativePath || '')).replace(/\\/g, '/').replace(/^\/+/, '');
  return normalized === 'private' || normalized.startsWith('private/');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendMissingUpload(res, relativePath) {
  return res.status(404).format({
    'application/json': () => res.json({ error: 'Uploaded file not found', path: `/uploads/${relativePath}` }),
    // The path is whatever the visitor typed: it is escaped, or this page is a
    // way to run a script of someone else's choosing on the app's own origin.
    'text/html': () => res.send(`<h1>Uploaded file not found</h1><p>The file <code>/uploads/${escapeHtml(relativePath)}</code> is missing or no longer available on this server.</p>`),
    default: () => res.type('text/plain').send(`Uploaded file not found: /uploads/${relativePath}`)
  });
}

// A protected file asked for without a link that opens it. 403 whether or not
// the file exists, so this cannot be used to find out what is stored.
function sendUploadRefused(res, reason) {
  const expired = reason === 'expired';
  const message = expired
    ? 'This link has expired. Go back to the page you opened it from, refresh it, and open the document again.'
    : 'This document is only available from inside the app. Sign in, open the page it belongs to, and open it from there.';
  res.status(403).set('Cache-Control', 'no-store');
  return res.format({
    'application/json': () => res.json({ error: message, code: expired ? 'UPLOAD_LINK_EXPIRED' : 'UPLOAD_LINK_REQUIRED' }),
    'text/html': () => res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${expired ? 'Link expired' : 'Document not available'}</title>`
      + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;line-height:1.5"><h1 style="font-size:1.25rem">${expired ? 'This link has expired' : 'This document is private'}</h1><p>${escapeHtml(message)}</p></body>`),
    default: () => res.type('text/plain').send(message)
  });
}

// Headers for what /uploads sends. Nothing under it is ever a page of ours, so
// a browser is told to treat an HTML or SVG file as inert rather than run it on
// our origin; a PDF is left out because the browsers' PDF viewers will not open
// inside a sandboxed document. And a document about a person is not kept: not
// by the browser, not by a proxy, and not passed on in a Referer.
function setUploadHeaders(res, relativePath) {
  if (path.extname(relativePath).toLowerCase() !== '.pdf') res.setHeader('Content-Security-Policy', 'sandbox');
  if (uploadAccess.isProtectedUpload(relativePath)) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
}

function getShareMeta(req) {
  const origin = `${req.protocol}://${req.get('host')}`;
  const url = `${origin}${req.originalUrl || req.path || '/'}`;
  const pathName = String(req.path || '/');

  // The words come from the brand this deployment is running as. For OnFleet
  // these are the same strings that were written here before, so nothing
  // about its responses moves.
  const defaults = {
    title: brand.title,
    description: brand.description,
    image: `${origin}${brand.icon}`,
    url
  };

  if (pathName === '/fleet' || pathName === '/fleet/') {
    return {
      title: brand.fleetTitle,
      description: brand.fleetDescription,
      image: `${origin}${brand.icon}`,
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

/**
 * The tags that carry the mark rather than the words: the tab icon, the
 * home-screen icon and name, and the colour the browser paints its chrome.
 *
 * Only applied when this deployment has asked to be rebranded — OnFleet's
 * head is left exactly as the build produced it.
 */
function injectBrandHead(html) {
  if (isDefault) return html;
  return String(html || '')
    .replace(/<link rel="icon"[^>]*>/i, `<link rel="icon" type="image/png" href="${escapeHtml(brand.appIcons.any192)}" />`)
    .replace(/<link rel="apple-touch-icon"[^>]*>/i, `<link rel="apple-touch-icon" href="${escapeHtml(brand.appIcons.appleTouch)}" />`)
    .replace(/<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/>/i, `<meta name="apple-mobile-web-app-title" content="${escapeHtml(brand.name)}" />`)
    .replace(/<meta name="theme-color" content="[^"]*"\s*\/>/i, `<meta name="theme-color" content="${escapeHtml(brand.themeColor)}" />`)
    // Carried in the page rather than fetched, so the first paint already has
    // the right name and nothing flashes "OnFleet" on the way to "Pillion".
    .replace(/<\/head>/i, `${brandScriptTag()}</head>`);
}

// Builds a fully-wired Express app (all middleware + routes), but never binds a
// port itself — server.js does that. Kept separate so tests can require this
// directly via supertest without a real listening socket.
function buildApp() {
  const app = express();
  app.set('trust proxy', 1); // Fly.io / Railway reverse proxy: trust first hop for rate limiting and real IPs

  app.get('/api/health', (req, res) => res.json({ ok: true, service: 'onfleet-api', time: new Date().toISOString() }));

  // helmet's default Referrer-Policy is no-referrer, which strips the Referer
  // from every request the browser makes to other sites — including map tiles.
  // OpenStreetMap blocks tile requests that arrive without one, so every map
  // in the portal rendered as "Access blocked" squares. strict-origin-when-cross-origin
  // is the browser default: other sites see only https://portal.onfleet.africa/,
  // never the path, so agreement ids and tokens in URLs still don't leak.
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }));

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
  if (process.env.NODE_ENV !== 'test') app.use(morgan('dev'));
  // Webhook must receive the raw body for HMAC validation — register before express.json()
  app.use('/api/payments/paystack/webhook', express.raw({ type: 'application/json' }));
  app.use(express.json({ limit: '5mb' }));
  // Files uploaded while R2 is configured live there, not on disk — proxied
  // through here rather than redirected to a public R2 URL (see
  // storageService.js's header comment for why). Only reached once local
  // disk and contract-regeneration have both already missed.
  async function tryServeFromR2(res, relativePath, isHead) {
    const storageService = require('./services/storageService');
    if (!storageService.isConfigured()) return false;
    if (isHead) {
      const meta = await storageService.headObject(relativePath);
      if (!meta) return false;
      if (meta.contentType) res.type(meta.contentType);
      if (meta.contentLength != null) res.setHeader('Content-Length', meta.contentLength);
      res.end();
      return true;
    }
    const obj = await storageService.getObjectStream(relativePath);
    if (!obj) return false;
    if (obj.contentType) res.type(obj.contentType);
    if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
    obj.stream.pipe(res);
    return true;
  }
  // One handler for GET and HEAD (Express routes a HEAD to the GET handler).
  // Whether the request may be answered is settled before the disk, the object
  // store or contract regeneration is touched.
  app.get(/^\/uploads\/(.+)$/, async (req, res) => {
    const isHead = req.method === 'HEAD';
    const { token, relativePath } = uploadAccess.splitToken(req.params[0]);
    if (isPrivateUpload(relativePath)) return sendMissingUpload(res, relativePath);

    const verdict = uploadAccess.authorize(relativePath, token);
    if (verdict !== 'ok') return sendUploadRefused(res, verdict);
    setUploadHeaders(res, relativePath);

    let absolutePath = resolveUploadPath(relativePath);
    if (!absolutePath) {
      try {
        const regenerated = await require('./services/contractsPg').ensureContractSnapshotForRelativePath(relativePath);
        absolutePath = regenerated?.absolutePath || null;
      } catch (err) {
        console.error('[uploads] contract regeneration failed:', err.message);
      }
    }
    if (absolutePath) return res.sendFile(absolutePath);
    if (await tryServeFromR2(res, relativePath, isHead)) return;
    return sendMissingUpload(res, relativePath);
  });

  // Defense-in-depth: a generous ceiling on top of the tighter per-route
  // limiters already on auth/pilot endpoints. Paystack's webhook is excluded
  // since it's server-to-server and shouldn't compete with user traffic.
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path.startsWith('/payments/paystack/webhook'),
    message: { error: 'Too many requests. Please try again shortly.' }
  });
  app.use('/api', apiLimiter);
  // Before any router: a response that mentions a private document goes out
  // with a link that opens it (see services/uploadAccess.js).
  app.use('/api', uploadAccess.signUploadLinks);

  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/kyc', require('./routes/kyc'));
  app.use('/api/bikes', require('./routes/bikes'));
  app.use('/api/applications', require('./routes/applications'));
  app.use('/api/agreements', require('./routes/agreements'));
  app.use('/api/payments', require('./routes/payments'));
  app.use('/api/momo', require('./routes/momo'));
  app.use('/api/admin', require('./routes/admin'));
  app.use('/api/imports', require('./routes/imports'));
  app.use('/api/notifications', require('./routes/notifications'));
  app.use('/api/push', require('./routes/push'));
  app.use('/api/pilot', require('./routes/pilot'));
  app.use('/api/fleet', require('./routes/fleet'));
  app.use('/api/workshop', require('./routes/workshop'));
  app.use('/api/bookings', require('./routes/bookings'));
  app.use('/api/v1', require('./routes/apiV1'));
  app.use('/api/tracking', require('./routes/tracking'));
  app.use('/api/guide', require('./routes/guide'));
  app.use('/api/claims', require('./routes/claims'));
  app.use('/api/public', require('./routes/public'));

  // Serve built frontend (production preview)
  const frontendDist = path.join(__dirname, '../../frontend/dist');
  const frontendIndexPath = path.join(frontendDist, 'index.html');
  if (fs.existsSync(frontendDist)) {
    // A rebranded deployment answers for the three files that carry the mark
    // before express.static can hand over the built-in ones. The frontend asks
    // for /logo.png either way, so nothing in it has to know about this.
    if (!isDefault) {
      const sendBrandFile = (relative) => (req, res, next) => {
        res.sendFile(path.join(frontendDist, relative.replace(/^\//, '')), (error) => {
          if (error) next(error);
        });
      };
      app.get('/logo.png', sendBrandFile(brand.logo));
      app.get('/manifest.webmanifest', (req, res) => res.json(manifestFor()));
    }

    // With a brand in play the root has to be rewritten too, so `index: false`
    // hands `/` to the catch-all below. OnFleet keeps the default, where
    // express.static answers `/` straight off disk exactly as it always has.
    app.use(express.static(frontendDist, isDefault ? undefined : { index: false }));

    app.get(/^\/(?!api|uploads).*/, (req, res, next) => {
      fs.readFile(frontendIndexPath, 'utf8', (error, html) => {
        if (error) return next(error);
        const meta = getShareMeta(req);
        res.type('html').send(injectBrandHead(injectShareMeta(html, meta)));
      });
    });
  }

  // Multer rejections are the caller's fault, not ours, but nothing handled
  // them — so an oversized upload fell through to the generic branch below and
  // came back as a 500 reading "File too large", with no size named and no
  // indication the upload could succeed if the file were smaller. To whoever
  // was uploading it just looked broken. Every upload route shares this
  // handler, so riders and admins both get an answer they can act on.
  const MULTER_MESSAGES = {
    LIMIT_FILE_SIZE: 'That file is too large to upload. Please compress it, or take a lower-resolution photo, and try again.',
    LIMIT_FILE_COUNT: 'Too many files at once. Please upload them one at a time.',
    LIMIT_UNEXPECTED_FILE: 'That file was sent in an unexpected field. Please reselect it and try again.',
    LIMIT_PART_COUNT: 'That upload had too many parts. Please try again with a single file.',
  };

  app.use((err, req, res, _next) => {
    if (err && MULTER_MESSAGES[err.code]) {
      // Logged at warn: expected user error, not a fault worth alerting on.
      console.warn(`[upload] ${err.code} on ${req.method} ${req.path}`);
      return res.status(400).json({ error: MULTER_MESSAGES[err.code], code: err.code });
    }
    if (process.env.NODE_ENV !== 'test') console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Server error' });
  });

  return app;
}

module.exports = buildApp;
