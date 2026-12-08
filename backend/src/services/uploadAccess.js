'use strict';

const crypto = require('crypto');
const path = require('path');

// Who may open a file under /uploads.
//
// /uploads used to answer anybody who had the address. For a bike photograph
// that is the point — the landing page shows them to people who are not logged
// in. For a rider's ID document, payslips, selfie or signed contract it meant
// the only protection was a filename that nobody was meant to guess, and one
// that was written into every API response, email-able, loggable and kept for
// ever in browser history and in the service worker's cache.
//
// A browser will not send an Authorization header for an <a href> or an <img>,
// and every page in the app opens these files that way. So the protection is a
// link that carries its own proof instead: whenever a logged-in user is sent a
// response that mentions one of these files, the address in it is replaced with
// one signed by the server, good for a few hours, for that file only:
//
//   /uploads/applications/1759.jpg  ->  /uploads/~1796774400.5f2c…/applications/1759.jpg
//
// Nothing on the pages changes — they render whatever address the API gave
// them — and the address still ends in the real filename, so anything that
// reads an extension or a basename off it keeps working. The decision about
// who may have a link is the one the route already made: you were only sent
// the address because you were allowed to fetch the record it sits in.
//
// Deliberately not protected: the folders whose files are not about a person.
// Bike photographs and branding are public by design, and the workshop's photos
// are cached by the service worker so a technician with no signal can still
// see them, which a link that changes on every response would defeat.
const PROTECTED_DIRS = new Set(['applications', 'profiles', 'kyc', 'contracts']);

const DEFAULT_TTL_MINUTES = 360;

// 128 bits of an HMAC-SHA256: more than enough, and half the length in every
// list response that carries a few hundred of these.
const SIGNATURE_HEX_LENGTH = 32;

const TOKEN_IN_PATH = /^~(\d{1,12})\.([0-9a-f]{32})\/(.+)$/;

function ttlMs() {
  const minutes = Number(process.env.UPLOAD_LINK_TTL_MINUTES);
  return (minutes > 0 ? minutes : DEFAULT_TTL_MINUTES) * 60_000;
}

// A key of its own, derived from the one the server already has, so a signed
// upload link can never be mistaken for anything else that secret signs.
function signingKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update('onfleet:upload-links:v1').digest();
}

// The one spelling of a path that both signing and checking use, and that the
// file is looked up by: separators unified, dot segments resolved, no leading
// slash. Anything that normalises into a protected folder is protected, however
// it was written in the request.
function canonicalPath(relativePath) {
  const unified = String(relativePath || '').replace(/\\/g, '/');
  const normalised = path.posix.normalize(unified).replace(/^\/+/, '');
  return normalised === '.' ? '' : normalised;
}

function isProtectedUpload(relativePath) {
  const first = canonicalPath(relativePath).split('/')[0].toLowerCase();
  return PROTECTED_DIRS.has(first);
}

function mac(expiresAtSeconds, canonical) {
  const key = signingKey();
  if (!key) return null;
  return crypto.createHmac('sha256', key)
    .update(`${expiresAtSeconds}\n${canonical}`)
    .digest('hex')
    .slice(0, SIGNATURE_HEX_LENGTH);
}

/** The `~expiry.signature` segment that lets one file be opened until `expiry`. */
function mintToken(relativePath, { now = Date.now(), ttl = ttlMs() } = {}) {
  const canonical = canonicalPath(relativePath);
  const expiresAt = Math.floor((now + ttl) / 1000);
  const signature = mac(expiresAt, canonical);
  return signature ? `~${expiresAt}.${signature}` : null;
}

/** Splits `~expiry.signature/applications/x.jpg` into its token and the file path. */
function splitToken(rawPath) {
  const raw = String(rawPath || '');
  const match = TOKEN_IN_PATH.exec(raw);
  if (!match) return { token: null, relativePath: raw };
  return { token: { expiresAt: Number(match[1]), signature: match[2] }, relativePath: match[3] };
}

/**
 * Whether a request for `relativePath` may be answered.
 *
 *   'ok'        public file, or a protected one with a good link
 *   'expired'   a link that was ours and has run out
 *   'required'  a protected file asked for with no link, or a link that is not ours
 *
 * Decided before the disk is touched, so a refused request cannot be used to
 * learn which files exist, and before contract regeneration, which scans the
 * agreements table.
 */
function authorize(relativePath, token, { now = Date.now() } = {}) {
  if (!isProtectedUpload(relativePath)) return 'ok';
  if (!token) return 'required';

  const expected = mac(token.expiresAt, canonicalPath(relativePath));
  if (!expected) return 'required';
  const given = Buffer.from(token.signature, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return 'required';

  return token.expiresAt * 1000 > now ? 'ok' : 'expired';
}

// An address inside a JSON string, optionally with the host in front of it.
// Anchored on the quotes on both sides so that a sentence which merely
// mentions a path is left alone; the character class stops at a backslash so
// an escaped character is never half-rewritten.
const LINK_IN_JSON = /"((?:https?:\/\/[^"\\/]+)?)\/uploads\/((?:applications|profiles|kyc|contracts)\/[^"\\]+)"/gi;

/** Replaces each protected address in already-serialised JSON with a signed one. */
function signLinksInJson(text, options = {}) {
  return text.replace(LINK_IN_JSON, (whole, origin, relative) => {
    if (!isProtectedUpload(relative)) return whole;
    const token = mintToken(relative, options);
    return token ? `"${origin}/uploads/${token}/${relative}"` : whole;
  });
}

/**
 * Express middleware for /api. Wraps res.json so that, for a request that
 * authenticated as a user, protected addresses go out signed. Requests with no
 * user — the public pages, an integration's API key — are left exactly as they
 * were, which means they get an address that will not open: nobody is sent a
 * link by a route that never decided they were allowed one.
 */
function signUploadLinks(req, res, next) {
  const originalJson = res.json;
  res.json = function json(body) {
    if (!req.user) return originalJson.call(this, body);
    let text;
    try { text = JSON.stringify(body); } catch { return originalJson.call(this, body); }
    if (text === undefined) return originalJson.call(this, body);
    if (text.includes('/uploads/')) text = signLinksInJson(text);
    if (!this.get('Content-Type')) this.set('Content-Type', 'application/json');
    return this.send(text);
  };
  next();
}

module.exports = {
  PROTECTED_DIRS,
  canonicalPath,
  isProtectedUpload,
  mintToken,
  splitToken,
  authorize,
  signLinksInJson,
  signUploadLinks,
};
