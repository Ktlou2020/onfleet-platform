'use strict';

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const pgDb = require('../pgDb');

const router = express.Router();

const SEVERITY = {
  panic: 'critical', tamper: 'critical', power_disconnect: 'critical',
  movement: 'critical', theft_risk: 'critical', night_movement: 'critical',
  towing: 'critical', engine_cut_auto: 'critical',
  speeding: 'high', harsh_brake: 'high', geofence_exit: 'high',
  harsh_accel: 'medium', harsh_cornering: 'medium', geofence_enter: 'medium',
  low_battery: 'medium', long_trip: 'medium', battery_declining: 'medium',
  idle: 'low', device_offline: 'low', bike_dormant: 'low',
};

const EVENT_TYPES = Object.entries(SEVERITY).map(([type, severity]) => ({ type, severity }));

function apiKeyAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const rawKey = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!rawKey) return res.status(401).json({ error: 'Missing API key' });
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const key = db.prepare(`SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL`).get(keyHash);
  if (!key) return res.status(401).json({ error: 'Invalid or revoked API key' });
  db.prepare(`UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`).run(key.id);
  req.apiKey = key;
  req.isPlatform = key.scope === 'platform';
  req.orgId = key.organization_id || null;
  next();
}

function platformOnly(req, res, next) {
  if (!req.isPlatform) return res.status(403).json({ error: 'Platform-scope key required for this endpoint' });
  next();
}

router.use(apiKeyAuth);

// GET /v1/vehicles — one row per vehicle with group, tracker, position, driver
router.get('/vehicles', (req, res) => {
  try {
    const orgFilter = req.isPlatform ? '' : 'AND b.organization_id = @orgId';
    const vehicles = db.prepare(`
      SELECT
        b.id, b.registration, b.vin, b.make, b.model, b.year, b.color, b.engine_cc,
        b.status, b.odometer_km, b.next_service_date, b.insurance_expiry, b.license_disc_expiry,
        b.created_at,
        h.id AS hub_id, h.name AS hub_name, h.city AS hub_city,
        o.id AS owner_org_id, o.name AS owner_org_name,
        CASE WHEN b.organization_id IS NULL THEN 'platform' ELSE 'fleet_owner' END AS owner_type,
        td.imei AS tracker_imei, td.model AS tracker_model,
        u.id AS rider_id, u.full_name AS rider_name, u.phone AS rider_phone, u.email AS rider_email,
        a.id AS agreement_id, a.agreement_no, a.status AS agreement_status
      FROM bikes b
      LEFT JOIN hubs h ON h.id = b.hub_id
      LEFT JOIN organizations o ON o.id = b.organization_id
      LEFT JOIN tracking_devices td ON td.bike_id = b.id AND td.connected >= 0
      LEFT JOIN agreements a ON a.bike_id = b.id AND a.status = 'active'
      LEFT JOIN users u ON u.id = a.user_id
      WHERE 1=1 ${orgFilter}
      ORDER BY b.registration ASC, b.id ASC
    `).all({ orgId: req.orgId });

    const now = new Date().toISOString();
    const result = vehicles.map(v => ({
      id: v.id,
      registration: v.registration,
      vin: v.vin,
      make: v.make,
      model: v.model,
      year: v.year,
      color: v.color,
      engine_cc: v.engine_cc,
      status: v.status,
      odometer_km: v.odometer_km,
      next_service_date: v.next_service_date,
      insurance_expiry: v.insurance_expiry,
      license_disc_expiry: v.license_disc_expiry,
      created_at: v.created_at,
      last_known_position: null, // enriched below if needed — GPS is in Postgres
      group: v.hub_id ? { id: v.hub_id, name: v.hub_name, city: v.hub_city } : null,
      fleet_label: null,
      owner: { type: v.owner_type, id: v.owner_org_id, name: v.owner_org_name },
      tracker: v.tracker_imei ? { imei: v.tracker_imei, model: v.tracker_model } : null,
      driver: v.rider_id ? {
        id: v.rider_id,
        name: v.rider_name,
        phone: v.rider_phone,
        email: v.rider_email,
        agreement_id: v.agreement_id,
        agreement_no: v.agreement_no,
        agreement_status: v.agreement_status,
      } : null,
    }));

    res.json({ count: result.length, synced_at: now, vehicles: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /v1/groups — hubs/depots
router.get('/groups', (req, res) => {
  try {
    const orgFilter = req.isPlatform ? '' : 'WHERE h.organization_id = @orgId';
    const groups = db.prepare(`
      SELECT h.id, h.name, h.address, h.city,
             h.contact_name, h.contact_phone,
             o.id AS organization_id, o.name AS organization_name,
             COUNT(b.id) AS vehicle_count
      FROM hubs h
      LEFT JOIN organizations o ON o.id = h.organization_id
      LEFT JOIN bikes b ON b.hub_id = h.id
      ${orgFilter}
      GROUP BY h.id
      ORDER BY h.name ASC
    `).all({ orgId: req.orgId });
    res.json({ count: groups.length, groups });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /v1/event-types — alarm catalogue
router.get('/event-types', (req, res) => {
  res.json({ count: EVENT_TYPES.length, event_types: EVENT_TYPES });
});

// GET /v1/geofences — all geofences with current vehicle states (platform only; Postgres)
router.get('/geofences', platformOnly, async (req, res) => {
  try {
    const activeOnly = req.query.active !== 'false';
    const { rows: fences } = await pgDb.query(
      `SELECT id, name, lat, lng, radius_m, zone_type, color, polygon_coords, bike_id, active, created_at
       FROM geofences
       ${activeOnly ? 'WHERE active = TRUE' : ''}
       ORDER BY zone_type, name`
    );
    // For each geofence, attach current vehicles inside it
    const { rows: states } = await pgDb.query(
      `SELECT gs.geofence_id, gs.bike_id, gs.updated_at
       FROM geofence_states gs
       WHERE gs.inside = TRUE`
    );
    const statesByFence = {};
    for (const s of states) {
      if (!statesByFence[s.geofence_id]) statesByFence[s.geofence_id] = [];
      statesByFence[s.geofence_id].push({ vehicle_id: s.bike_id, entered_at: s.updated_at });
    }
    const geofences = fences.map(f => ({
      id: f.id,
      name: f.name,
      zone_type: f.zone_type || 'standard',
      color: f.color || null,
      center: { lat: f.lat, lng: f.lng },
      radius_m: f.radius_m,
      polygon_coords: f.polygon_coords || null,
      pinned_vehicle_id: f.bike_id || null,
      active: f.active,
      created_at: f.created_at,
      vehicles_inside: statesByFence[f.id] || [],
    }));
    res.json({ count: geofences.length, geofences });
  } catch (err) {
    console.error('[GET /v1/geofences]', err.message);
    res.status(500).json({ error: 'Failed to fetch geofences' });
  }
});

// GET /v1/alerts — alarm history (platform only; Postgres)
router.get('/alerts', platformOnly, async (req, res) => {
  try {
    const since = req.query.since || null;
    const eventType = req.query.event_type || null;
    const limit = Math.min(Number(req.query.limit) || 100, 500);

    let where = [];
    const params = [];
    if (since) { where.push(`ta.created_at >= $${params.length + 1}`); params.push(since); }
    if (eventType) { where.push(`ta.alert_type = $${params.length + 1}`); params.push(eventType); }
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const { rows } = await pgDb.query(`
      SELECT ta.id, ta.bike_id, ta.alert_type, ta.payload, ta.created_at, ta.acknowledged_at, ta.resolved_at
      FROM tracking_alerts ta
      ${whereClause}
      ORDER BY ta.created_at DESC
      LIMIT $${params.length + 1}
    `, [...params, limit]);

    const bikeIds = [...new Set(rows.map(r => r.bike_id))];
    const bikesMap = {};
    if (bikeIds.length) {
      const bikes = db.prepare(`SELECT b.id, b.registration, b.make, b.model, u.full_name AS rider_name, u.phone AS rider_phone, a.agreement_no
        FROM bikes b
        LEFT JOIN agreements a ON a.bike_id = b.id AND a.status = 'active'
        LEFT JOIN users u ON u.id = a.user_id
        WHERE b.id IN (${bikeIds.map(() => '?').join(',')})
      `).all(...bikeIds);
      bikes.forEach(b => { bikesMap[b.id] = b; });
    }

    const parsedRows = rows.map(r => ({
      ...r,
      detail: r.payload ? (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) : {},
    }));

    // Batch-fetch geofence zone coordinates for geofence_enter/exit alerts
    const geofenceIds = [...new Set(
      parsedRows
        .filter(r => (r.alert_type === 'geofence_enter' || r.alert_type === 'geofence_exit') && r.detail?.geofence_id)
        .map(r => r.detail.geofence_id)
    )];
    const zonesMap = {};
    if (geofenceIds.length) {
      const { rows: zones } = await pgDb.query(
        `SELECT id, lat, lng, radius_m, polygon_coords FROM geofences WHERE id = ANY($1)`,
        [geofenceIds]
      );
      zones.forEach(z => { zonesMap[z.id] = z; });
    }

    const alerts = parsedRows.map(r => {
      const bike = bikesMap[r.bike_id];
      const detail = { ...r.detail };
      if (detail.geofence_id && zonesMap[detail.geofence_id]) {
        const z = zonesMap[detail.geofence_id];
        detail.zone = { center: { lat: z.lat, lng: z.lng }, radius_m: z.radius_m, polygon_coords: z.polygon_coords || null };
      }
      return {
        id: r.id,
        event_type: r.alert_type,
        severity: SEVERITY[r.alert_type] || 'low',
        occurred_at: r.created_at,
        acknowledged_at: r.acknowledged_at,
        resolved_at: r.resolved_at,
        vehicle: bike ? { id: bike.id, registration: bike.registration, make: bike.make, model: bike.model } : { id: r.bike_id },
        driver: bike?.rider_name ? { name: bike.rider_name, phone: bike.rider_phone, agreement_no: bike.agreement_no } : null,
        detail,
      };
    });

    res.json({ count: alerts.length, alerts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Legacy endpoints kept for existing integrations
router.get('/bikes', (req, res) => {
  try {
    const orgFilter = req.isPlatform ? '' : 'WHERE b.organization_id = ?';
    const params = req.isPlatform ? [] : [req.orgId];
    const bikes = db.prepare(`SELECT b.id, b.registration, b.make, b.model, b.year, b.fleet, b.status, b.rental_weekly, b.total_weeks, b.odometer_km, b.next_service_date, b.hub_id, b.created_at
      FROM bikes b ${orgFilter} ORDER BY b.status ASC, b.registration ASC, b.id DESC`).all(...params);
    res.json({ bikes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/agreements', (req, res) => {
  try {
    const orgFilter = req.isPlatform ? '' : 'WHERE b.organization_id = ?';
    const params = req.isPlatform ? [] : [req.orgId];
    const agreements = db.prepare(`SELECT a.id, a.agreement_no, a.status, a.weekly_amount, a.total_weeks, a.total_amount, a.start_date, a.end_date, a.created_at,
        b.registration AS bike_registration, b.make, b.model,
        u.full_name AS rider_name, u.email AS rider_email,
        COALESCE((SELECT SUM(COALESCE(NULLIF(p.net_amount,0),p.amount)) FROM payments p WHERE p.agreement_id = a.id AND p.status = 'success'), 0) AS paid_total
      FROM agreements a
      JOIN bikes b ON b.id = a.bike_id
      LEFT JOIN users u ON u.id = a.user_id
      ${orgFilter}
      ORDER BY a.created_at DESC, a.id DESC LIMIT 500`).all(...params);
    res.json({ agreements });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/riders', (req, res) => {
  try {
    const orgFilter = req.isPlatform ? '' : 'AND u.organization_id = ?';
    const params = req.isPlatform ? [] : [req.orgId];
    const riders = db.prepare(`SELECT DISTINCT u.id, u.full_name, u.email, u.phone, u.city, u.created_at,
        a.id AS agreement_id, a.agreement_no, a.status AS agreement_status, a.weekly_amount
      FROM users u
      LEFT JOIN agreements a ON a.user_id = u.id AND a.status IN ('active','paused','defaulted')
      WHERE u.role = 'rider' AND u.deleted_at IS NULL ${orgFilter}
      ORDER BY u.full_name ASC`).all(...params);
    res.json({ riders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
