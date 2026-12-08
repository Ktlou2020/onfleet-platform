import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import request from 'supertest';
import buildApp from '../src/app.js';
import { pgDb, resetAllPgTables, createPgOrg, createPgUser, createPgBike, createPgAlert } from './helpers/testPgDb.js';

const { buildEventBody } = createRequire(import.meta.url)('../src/services/webhookDispatcher.js');
const app = buildApp();

async function issueKey(scope, organizationId = null) {
  const admin = (await createPgUser({ role: 'superadmin' })).user;
  const rawKey = `onfleet_${scope === 'platform' ? 'plat' : 'org'}_${crypto.randomBytes(16).toString('hex')}`;
  await pgDb.query(
    `INSERT INTO api_keys (organization_id, created_by, name, key_hash, key_prefix, scope)
     VALUES ($1, $2, 'Test key', $3, $4, $5)`,
    [organizationId, admin.id, crypto.createHash('sha256').update(rawKey).digest('hex'), rawKey.slice(0, 21), scope]);
  return rawKey;
}

async function createZone(overrides = {}) {
  const { rows } = await pgDb.query(
    `INSERT INTO geofences (name, lat, lng, radius_m, zone_type, color, polygon_coords, bike_id, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [
      overrides.name || 'Cosmo City 1',
      overrides.lat ?? -26.0359, overrides.lng ?? 27.932, overrides.radius_m ?? 620,
      overrides.zone_type || 'danger', overrides.color || '#E53935',
      overrides.polygon_coords ? JSON.stringify(overrides.polygon_coords) : null,
      overrides.bike_id || null, overrides.active ?? true,
    ]);
  return rows[0];
}

const get = (path, key) => request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${key}`);

// A control room that is told a bike entered a zone needs to know where the
// zone is. It can now ask for the zones, and each zone alert says so itself.
describe.skipIf(!process.env.DATABASE_URL)('geofences in the integration API', () => {
  let key;

  beforeEach(async () => {
    await resetAllPgTables();
    key = await issueKey('platform');
  });

  describe('GET /geofences', () => {
    it('lists each zone with where it is', async () => {
      const polygon = [[-26.03, 27.93], [-26.04, 27.93], [-26.04, 27.94]];
      const zone = await createZone({ polygon_coords: polygon });

      const res = await get('/geofences', key);
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.geofences[0]).toMatchObject({
        id: zone.id,
        name: 'Cosmo City 1',
        zone_type: 'danger',
        color: '#E53935',
        center: { lat: -26.0359, lng: 27.932 },
        radius_m: 620,
        polygon_coords: polygon,
        pinned_vehicle_id: null,
        active: true,
        vehicles_inside: [],
      });
    });

    it('says which vehicles are inside each zone now', async () => {
      const zone = await createZone();
      const inside = await createPgBike();
      const outside = await createPgBike();
      await pgDb.query(
        `INSERT INTO geofence_states (bike_id, geofence_id, inside, updated_at)
         VALUES ($1,$3,TRUE,'2026-12-08T10:00:00Z'), ($2,$3,FALSE,'2026-12-08T10:00:00Z')`,
        [inside.id, outside.id, zone.id]);

      const res = await get('/geofences', key);
      expect(res.body.geofences[0].vehicles_inside).toEqual([
        { vehicle_id: inside.id, entered_at: '2026-12-08T10:00:00.000Z' },
      ]);
    });

    it('leaves out a zone that has been switched off, unless asked for', async () => {
      await createZone({ name: 'Live zone' });
      await createZone({ name: 'Retired zone', active: false });

      const live = await get('/geofences', key);
      expect(live.body.geofences.map((g) => g.name)).toEqual(['Live zone']);

      const all = await get('/geofences?active=false', key);
      expect(all.body.geofences.map((g) => g.name).sort()).toEqual(['Live zone', 'Retired zone']);
    });

    it('names the vehicle a zone is pinned to', async () => {
      const bike = await createPgBike();
      await createZone({ zone_type: 'standard', bike_id: bike.id });
      const res = await get('/geofences', key);
      expect(res.body.geofences[0].pinned_vehicle_id).toBe(bike.id);
    });

    it('is refused to a fleet owner\'s key', async () => {
      const org = await createPgOrg();
      const orgKey = await issueKey('organization', org.id);
      const res = await get('/geofences', orgKey);
      expect(res.status).toBe(403);
    });
  });

  describe('a zone alert', () => {
    it('carries the zone\'s position when pulled', async () => {
      const zone = await createZone();
      const bike = await createPgBike();
      await createPgAlert({ bike_id: bike.id, alert_type: 'danger_zone_enter', payload: { geofence_id: zone.id, geofence_name: zone.name } });
      await createPgAlert({ bike_id: bike.id, alert_type: 'tamper', payload: { lat: -26.2, lng: 28.0 } });

      const res = await get('/alerts', key);
      expect(res.status).toBe(200);
      const byType = Object.fromEntries(res.body.alerts.map((a) => [a.event_type, a]));
      expect(byType.danger_zone_enter.detail).toMatchObject({
        geofence_id: zone.id,
        zone: { center: { lat: -26.0359, lng: 27.932 }, radius_m: 620, polygon_coords: null },
      });
      expect(byType.tamper.detail).toEqual({ lat: -26.2, lng: 28.0 });
    });

    it('carries it when pushed to a webhook', async () => {
      const zone = await createZone();
      const bike = await createPgBike();
      const body = await buildEventBody({
        id: 7, alert_type: 'geofence_exit', bike_id: bike.id, created_at: '2026-12-08T10:00:00Z',
        payload: JSON.stringify({ geofence_id: zone.id, geofence_name: zone.name }),
      });
      expect(body.detail.zone).toEqual({ center: { lat: -26.0359, lng: 27.932 }, radius_m: 620, polygon_coords: null });
    });

    it('is still delivered, without a position, once its zone has been deleted', async () => {
      const bike = await createPgBike();
      const body = await buildEventBody({
        id: 8, alert_type: 'geofence_enter', bike_id: bike.id, created_at: '2026-12-08T10:00:00Z',
        payload: { geofence_id: 999999, geofence_name: 'Gone' },
      });
      expect(body.detail).toEqual({ geofence_id: 999999, geofence_name: 'Gone' });
    });
  });
});
