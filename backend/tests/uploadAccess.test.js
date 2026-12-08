import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { pgDb, resetAllPgTables, createPgUser, createPgBike, createPgAgreement, authHeader } from './helpers/testPgDb.js';

// Uploads go to a folder of this file's own, set before the app is loaded:
// uploadPaths.js reads UPLOAD_DIR once, when first required.
const uploadRoot = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'onfleet-upload-access-'));
  process.env.UPLOAD_DIR = dir;
  return dir;
});

const require_ = createRequire(import.meta.url);
const access = require_('../src/services/uploadAccess.js');
const buildApp = (await import('../src/app.js')).default;
const app = buildApp();

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function put(relative, content = 'file contents') {
  const full = path.join(uploadRoot, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
const link = (relative, options) => `/uploads/${access.mintToken(relative, options)}/${relative}`;
// supertest keeps text in .text and everything else, an image say, in .body.
const bodyOf = (res) => (Buffer.isBuffer(res.body) ? res.body.toString() : res.text) ?? '';

afterAll(() => fs.rmSync(uploadRoot, { recursive: true, force: true }));

// Files about a person open only through a link the server signed, and the
// signature is for one file until one time.
describe('signed links to private documents', () => {
  describe('what a link is good for', () => {
    it('opens the file it was made for', () => {
      const token = access.splitToken(link('applications/1759.jpg', { now: NOW }).slice('/uploads/'.length));
      expect(access.authorize('applications/1759.jpg', token.token, { now: NOW + HOUR })).toBe('ok');
    });

    it('does not open another file', () => {
      const { token } = access.splitToken(link('applications/1759.jpg', { now: NOW }).slice('/uploads/'.length));
      expect(access.authorize('applications/1760.jpg', token, { now: NOW })).toBe('required');
      expect(access.authorize('kyc/1759.jpg', token, { now: NOW })).toBe('required');
      expect(access.authorize('applications/1759.jpg.bak', token, { now: NOW })).toBe('required');
    });

    it('runs out', () => {
      const { token } = access.splitToken(link('contracts/OF-1-signed.html', { now: NOW, ttl: 6 * HOUR }).slice('/uploads/'.length));
      expect(access.authorize('contracts/OF-1-signed.html', token, { now: NOW + 5 * HOUR })).toBe('ok');
      expect(access.authorize('contracts/OF-1-signed.html', token, { now: NOW + 7 * HOUR })).toBe('expired');
    });

    it('cannot be extended by editing the expiry, or forged', () => {
      const { token } = access.splitToken(link('kyc/a.pdf', { now: NOW, ttl: HOUR }).slice('/uploads/'.length));
      const extended = { ...token, expiresAt: token.expiresAt + 1000 * 24 * 3600 };
      expect(access.authorize('kyc/a.pdf', extended, { now: NOW + 2 * HOUR })).toBe('required');
      const forged = { expiresAt: token.expiresAt, signature: '0'.repeat(32) };
      expect(access.authorize('kyc/a.pdf', forged, { now: NOW })).toBe('required');
      expect(access.authorize('kyc/a.pdf', { expiresAt: token.expiresAt, signature: 'zz' }, { now: NOW })).toBe('required');
    });

    it('is worthless once the server\'s secret changes', () => {
      const relative = 'applications/x.jpg';
      const { token } = access.splitToken(link(relative, { now: NOW }).slice('/uploads/'.length));
      const original = process.env.JWT_SECRET;
      try {
        process.env.JWT_SECRET = 'a-different-secret';
        expect(access.authorize(relative, token, { now: NOW })).toBe('required');
      } finally { process.env.JWT_SECRET = original; }
    });

    it('is the same file however its path is spelled', () => {
      const { token } = access.splitToken(link('applications/x.jpg', { now: NOW }).slice('/uploads/'.length));
      expect(access.authorize('./applications/x.jpg', token, { now: NOW })).toBe('ok');
      expect(access.authorize('bikes/../applications/x.jpg', token, { now: NOW })).toBe('ok');
    });
  });

  describe('which folders are private', () => {
    it.each(['applications', 'kyc', 'contracts', 'profiles'])('%s needs a link', (dir) => {
      expect(access.authorize(`${dir}/x.jpg`, null)).toBe('required');
    });

    it.each(['bikes', 'branding', 'bike-documents', 'job-photos', 'part-photos', 'service-invoices', 'claim-photos'])(
      '%s does not', (dir) => {
        expect(access.authorize(`${dir}/x.jpg`, null)).toBe('ok');
      });

    it.each([
      'Applications/x.jpg', 'APPLICATIONS/x.jpg', './kyc/x.jpg', 'bikes/../contracts/x.html',
      'applications\\x.jpg', '//profiles/x.jpg', 'bikes/./../kyc/x.pdf', 'applications//x.jpg',
    ])('cannot be reached by spelling it differently: %s', (spelling) => {
      expect(access.authorize(spelling, null)).toBe('required');
    });
  });

  describe('which addresses in a response are signed', () => {
    const sign = (value) => JSON.parse(access.signLinksInJson(JSON.stringify(value), { now: NOW }));

    it('signs the four private folders, keeping the filename and extension at the end', () => {
      const out = sign({
        a: '/uploads/applications/1759-ab12.jpg', b: '/uploads/kyc/doc.pdf',
        c: '/uploads/contracts/OF-2026-000123-signed.html', d: '/uploads/profiles/me.png',
      });
      expect(out.a).toMatch(/^\/uploads\/~\d+\.[0-9a-f]{32}\/applications\/1759-ab12\.jpg$/);
      expect(out.b.endsWith('/kyc/doc.pdf')).toBe(true);
      expect(out.c.endsWith('/contracts/OF-2026-000123-signed.html')).toBe(true);
      expect(out.d.endsWith('/profiles/me.png')).toBe(true);
      // Nothing is appended after the filename, where a check on the extension would trip over it.
      for (const value of Object.values(out)) expect(value).not.toMatch(/[?#]/);
    });

    it('signs whatever it finds, however deep', () => {
      const out = sign({ documents: [{ id: 1, file_path: '/uploads/applications/a.jpg' }], agreement: { x: { signed_contract_path: '/uploads/contracts/c-signed.html' } } });
      expect(out.documents[0].file_path).toContain('/uploads/~');
      expect(out.agreement.x.signed_contract_path).toContain('/uploads/~');
    });

    it('signs an address that carries its host', () => {
      expect(sign({ url: 'https://portal.onfleet.africa/uploads/contracts/c-fleet-rto.html' }).url)
        .toMatch(/^https:\/\/portal\.onfleet\.africa\/uploads\/~\d+\.[0-9a-f]{32}\/contracts\/c-fleet-rto\.html$/);
    });

    it('leaves public folders, other values and prose alone', () => {
      const input = {
        bike: '/uploads/bikes/b.jpg', hero: '/uploads/branding/h.jpg', photo: '/uploads/job-photos/p.jpg',
        note: 'see /uploads/applications/a.jpg for the ID', external: 'https://cdn.example.com/files/a.jpg',
        bare: 'applications/a.jpg', n: 4, nothing: null,
      };
      expect(sign(input)).toEqual(input);
    });

    it('does not sign what is already signed', () => {
      const once = access.signLinksInJson(JSON.stringify({ p: '/uploads/applications/a.jpg' }), { now: NOW });
      expect(access.signLinksInJson(once, { now: NOW })).toBe(once);
    });
  });

  describe('which requests are given links', () => {
    const miniApp = () => {
      const a = express();
      a.use((req, res, next) => { if (req.headers['x-user']) req.user = { id: 1 }; next(); });
      a.use(access.signUploadLinks);
      a.get('/doc', (req, res) => res.json({ file_path: '/uploads/applications/a.jpg', hero: '/uploads/branding/h.jpg' }));
      a.get('/created', (req, res) => res.status(201).json({ file_path: '/uploads/kyc/a.pdf' }));
      a.get('/nothing', (req, res) => res.json(null));
      return a;
    };

    it('signs for a signed-in user', async () => {
      const res = await request(miniApp()).get('/doc').set('x-user', '1');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body.file_path).toMatch(/^\/uploads\/~\d+\.[0-9a-f]{32}\/applications\/a\.jpg$/);
      expect(res.body.hero).toBe('/uploads/branding/h.jpg');
    });

    it('keeps the status code the route chose', async () => {
      const res = await request(miniApp()).get('/created').set('x-user', '1');
      expect(res.status).toBe(201);
      expect(res.body.file_path).toContain('/uploads/~');
    });

    it('does not sign for a request nobody authenticated', async () => {
      const res = await request(miniApp()).get('/doc');
      expect(res.body.file_path).toBe('/uploads/applications/a.jpg');
    });

    it('copes with an empty answer', async () => {
      const res = await request(miniApp()).get('/nothing').set('x-user', '1');
      expect(res.status).toBe(200);
      expect(res.text).toBe('null');
    });
  });

  describe('what the upload route does', () => {
    beforeAll(() => {
      put('applications/id.jpg', 'ID-DOCUMENT');
      put('kyc/passport.pdf', '%PDF-1.4 passport');
      put('contracts/OF-1-signed.html', '<html>contract</html>');
      put('bikes/b.png', 'BIKE-PHOTO');
      put('branding/hero.jpg', 'HERO');
      put('private/theft-case-photos/secret.jpg', 'EVIDENCE');
    });

    it('refuses a private file asked for with no link, and says nothing about whether it exists', async () => {
      const present = await request(app).get('/uploads/applications/id.jpg');
      const absent = await request(app).get('/uploads/applications/never-existed.jpg');
      for (const res of [present, absent]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('UPLOAD_LINK_REQUIRED');
        expect(res.headers['cache-control']).toBe('no-store');
      }
      expect(bodyOf(present)).not.toContain('ID-DOCUMENT');
      expect(present.body).toEqual(absent.body);
    });

    it('refuses however the folder name is written', async () => {
      for (const spelled of ['/uploads/Applications/id.jpg', '/uploads/bikes/..%2Fapplications%2Fid.jpg', '/uploads/./kyc/passport.pdf', '/uploads/APPLICATIONS/id.jpg']) {
        const res = await request(app).get(spelled);
        expect(res.status, spelled).toBe(403);
        expect(bodyOf(res)).not.toContain('ID-DOCUMENT');
      }
    });

    it('serves it to a good link, and tells the browser to keep no copy', async () => {
      const res = await request(app).get(link('applications/id.jpg'));
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toBe('ID-DOCUMENT');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-robots-tag']).toContain('noindex');
      expect(res.headers['content-security-policy']).toBe('sandbox');
    });

    it('leaves a PDF out of the sandbox, which the browsers\' PDF viewers cannot open inside', async () => {
      const res = await request(app).get(link('kyc/passport.pdf'));
      expect(res.status).toBe(200);
      expect(res.headers['content-security-policy']).toBeUndefined();
    });

    it('opens a signed contract, and sandboxes it', async () => {
      const res = await request(app).get(link('contracts/OF-1-signed.html'));
      expect(res.status).toBe(200);
      expect(res.headers['content-security-policy']).toBe('sandbox');
    });

    it('answers a HEAD the same way', async () => {
      expect((await request(app).head(link('applications/id.jpg'))).status).toBe(200);
      expect((await request(app).head('/uploads/applications/id.jpg')).status).toBe(403);
    });

    it('says a link has expired, as opposed to never having been good', async () => {
      const old = link('applications/id.jpg', { now: Date.now() - 7 * HOUR, ttl: 6 * HOUR });
      const res = await request(app).get(old);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('UPLOAD_LINK_EXPIRED');

      const forged = await request(app).get(`/uploads/~${Math.floor(Date.now() / 1000) + 3600}.${'a'.repeat(32)}/applications/id.jpg`);
      expect(forged.body.code).toBe('UPLOAD_LINK_REQUIRED');
    });

    it('will not let one file\'s link open another, or reach out of the folder', async () => {
      const token = access.mintToken('applications/id.jpg');
      for (const target of ['kyc/passport.pdf', 'applications/other.jpg', '../applications/id.jpg', 'applications/../kyc/passport.pdf']) {
        const res = await request(app).get(`/uploads/${token}/${target}`);
        expect(res.status, target).not.toBe(200);
        expect(bodyOf(res)).not.toContain('ID-DOCUMENT');
        expect(bodyOf(res)).not.toContain('passport');
      }
    });

    it('shows a person a page, not JSON, when a link will not open', async () => {
      const res = await request(app).get('/uploads/applications/id.jpg').set('Accept', 'text/html');
      expect(res.status).toBe(403);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.text).toContain('This document is private');
      const expired = await request(app).get(link('applications/id.jpg', { now: Date.now() - 7 * HOUR, ttl: 6 * HOUR })).set('Accept', 'text/html');
      expect(expired.text).toContain('This link has expired');
    });

    it('still serves the folders that are public, with no link', async () => {
      const bike = await request(app).get('/uploads/bikes/b.png');
      expect(bike.status).toBe(200);
      expect(bodyOf(bike)).toBe('BIKE-PHOTO');
      expect(bike.headers['cache-control']).not.toMatch(/no-store/);
      expect((await request(app).get('/uploads/branding/hero.jpg')).status).toBe(200);
    });

    it('does not let an uploaded page run as ours', async () => {
      put('bikes/page.html', '<script>steal()</script>');
      const res = await request(app).get('/uploads/bikes/page.html');
      expect(res.headers['content-security-policy']).toBe('sandbox');
    });

    it('still hides the private store', async () => {
      expect((await request(app).get('/uploads/private/theft-case-photos/secret.jpg')).status).toBe(404);
      expect((await request(app).get(`/uploads/${access.mintToken('private/theft-case-photos/secret.jpg')}/private/theft-case-photos/secret.jpg`)).status).toBe(404);
    });

    it('does not echo the address into a page unescaped', async () => {
      const res = await request(app).get('/uploads/%3Cscript%3Ealert(1)%3C%2Fscript%3E').set('Accept', 'text/html');
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<script>');
      expect(res.text).toContain('&lt;script&gt;');
    });
  });
});

describe.skipIf(!process.env.DATABASE_URL)('private documents through the real routes', () => {
  beforeEach(async () => { await resetAllPgTables(); });

  const applicationWithDocument = async (rider, filePath) => {
    const { rows } = await pgDb.query(
      `INSERT INTO applications (user_id, status) VALUES ($1,'submitted') RETURNING id`, [rider.id]);
    await pgDb.query(
      `INSERT INTO application_documents (application_id, user_id, doc_type, file_path, original_name, status)
       VALUES ($1,$2,'id_document',$3,'id.jpg','uploaded')`, [rows[0].id, rider.id, filePath]);
    return rows[0].id;
  };

  it('a rider is sent a link that opens their own document', async () => {
    put('applications/rider-id.jpg', 'RIDER-ID');
    const rider = (await createPgUser({ role: 'rider' })).user;
    await applicationWithDocument(rider, '/uploads/applications/rider-id.jpg');

    const list = await request(app).get('/api/applications/mine').set(authHeader(rider));
    expect(list.status).toBe(200);
    const sent = list.body.applications[0].documents[0].file_path;
    expect(sent).toMatch(/^\/uploads\/~\d+\.[0-9a-f]{32}\/applications\/rider-id\.jpg$/);

    const file = await request(app).get(sent);
    expect(file.status).toBe(200);
    expect(bodyOf(file)).toBe('RIDER-ID');
    expect((await request(app).get('/uploads/applications/rider-id.jpg')).status).toBe(403);
  });

  it('an admin is sent one for a rider\'s document, and a stranger gets nothing to open', async () => {
    put('applications/other-id.jpg', 'OTHER-ID');
    const owner = (await createPgUser({ role: 'rider' })).user;
    const stranger = (await createPgUser({ role: 'rider' })).user;
    const admin = (await createPgUser({ role: 'admin' })).user;
    const applicationId = await applicationWithDocument(owner, '/uploads/applications/other-id.jpg');

    const mine = await request(app).get('/api/applications/mine').set(authHeader(stranger));
    expect(JSON.stringify(mine.body)).not.toContain('other-id');

    const forAdmin = await request(app).get(`/api/applications/${applicationId}`).set(authHeader(admin));
    expect(forAdmin.status).toBe(200);
    const sent = JSON.stringify(forAdmin.body).match(/\/uploads\/~[^"]+other-id\.jpg/);
    expect(sent).not.toBeNull();
    expect(bodyOf(await request(app).get(sent[0]))).toBe('OTHER-ID');

    const refused = await request(app).get(`/api/applications/${applicationId}`).set(authHeader(stranger));
    expect(refused.status).toBeGreaterThanOrEqual(403);
    expect(JSON.stringify(refused.body)).not.toContain('other-id');
  });

  it('is not handed out on a route that has no signed-in user', async () => {
    const res = await request(app).get('/api/bikes/catalog');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('/uploads/~');
  });

  it('only regenerates a missing contract for somebody holding a link', async () => {
    const rider = (await createPgUser({ role: 'rider' })).user;
    const bike = await createPgBike();
    const agreement = await createPgAgreement({ user_id: rider.id, bike_id: bike.id, status: 'active', agreement_no: 'OF-TEST-REGEN-1' });
    const relative = `contracts/${agreement.agreement_no}-unsigned.html`;
    const onDisk = path.join(uploadRoot, relative);
    fs.rmSync(onDisk, { force: true });

    const without = await request(app).get(`/uploads/${relative}`);
    expect(without.status).toBe(403);
    expect(fs.existsSync(onDisk)).toBe(false);

    const withLink = await request(app).get(link(relative));
    expect([200, 404, 500]).toContain(withLink.status);
    expect(withLink.status).not.toBe(403);
  });
});
