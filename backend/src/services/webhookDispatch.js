'use strict';

const crypto = require('crypto');
const axios = require('axios');
const db = require('../db');
const pgDb = require('../pgDb');
const trackingEvents = require('../trackingEvents');

const SEVERITY = {
  panic: 'critical', tamper: 'critical', power_disconnect: 'critical',
  movement: 'critical', theft_risk: 'critical', night_movement: 'critical',
  towing: 'critical', engine_cut_auto: 'critical',
  speeding: 'high', harsh_brake: 'high', geofence_exit: 'high',
  harsh_accel: 'medium', harsh_cornering: 'medium', geofence_enter: 'medium',
  low_battery: 'medium', long_trip: 'medium', battery_declining: 'medium',
  idle: 'low', device_offline: 'low', bike_dormant: 'low',
};

let deliveryCounter = 0;

function sign(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

async function deliver(webhook, body, signature, attempt = 1) {
  try {
    await axios.post(webhook.url, body, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'OnFleet-Webhooks/1',
        'X-OnFleet-Event': JSON.parse(body).event_type,
        'X-OnFleet-Event-Id': JSON.parse(body).event_id,
        'X-OnFleet-Delivery': deliveryCounter++,
        'X-OnFleet-Signature': signature,
      },
      timeout: 10000,
      validateStatus: s => s >= 200 && s < 300,
    });
  } catch {
    const delays = [60000, 300000, 900000, 3600000, 21600000];
    if (attempt <= delays.length) {
      setTimeout(() => deliver(webhook, body, signature, attempt + 1), delays[attempt - 1]);
    }
  }
}

function buildPayload(alert, bike) {
  const detail = alert.payload ? (typeof alert.payload === 'string' ? JSON.parse(alert.payload) : alert.payload) : {};
  const pos = detail.lat != null ? { lat: detail.lat, lng: detail.lng, at: new Date(alert.created_at).toISOString() } : null;
  return {
    event_id: `alert-${alert.id}`,
    event_type: alert.alert_type,
    severity: SEVERITY[alert.alert_type] || 'low',
    occurred_at: new Date(alert.created_at).toISOString(),
    sent_at: new Date().toISOString(),
    vehicle: bike ? {
      id: bike.id,
      registration: bike.registration,
      make: bike.make || null,
      model: bike.model || null,
      group: bike.hub_name ? { id: bike.hub_id, name: bike.hub_name, city: bike.hub_city || null } : null,
      last_known_position: pos,
    } : { id: alert.bike_id, registration: alert.bike_registration || null, last_known_position: pos },
    driver: bike?.rider_name ? {
      id: bike.rider_id,
      name: bike.rider_name,
      phone: bike.rider_phone || null,
      agreement_no: bike.agreement_no || null,
    } : null,
    detail,
  };
}

function getBikeInfo(bikeId) {
  return db.prepare(`
    SELECT b.id, b.registration, b.make, b.model, b.organization_id,
           h.id AS hub_id, h.name AS hub_name, h.city AS hub_city,
           u.id AS rider_id, u.full_name AS rider_name, u.phone AS rider_phone,
           a.agreement_no
    FROM bikes b
    LEFT JOIN hubs h ON h.id = b.hub_id
    LEFT JOIN agreements a ON a.bike_id = b.id AND a.status = 'active'
    LEFT JOIN users u ON u.id = a.user_id
    WHERE b.id = ?
  `).get(bikeId);
}

function getActiveWebhooks(orgId) {
  return db.prepare(`
    SELECT id, url, secret, scope, organization_id, event_filters
    FROM webhooks
    WHERE revoked_at IS NULL
      AND (scope = 'platform' OR organization_id = ?)
  `).all(orgId);
}

function hookAllowsType(hook, alertType) {
  if (!hook.event_filters) return true;
  try {
    const list = typeof hook.event_filters === 'string' ? JSON.parse(hook.event_filters) : hook.event_filters;
    return Array.isArray(list) && list.includes(alertType);
  } catch { return true; }
}

async function sendTestEvent(webhook) {
  const now = new Date().toISOString();
  const payload = {
    event_id: `test-${Date.now()}`,
    event_type: 'test',
    severity: 'low',
    occurred_at: now,
    sent_at: now,
    vehicle: { id: null, registration: 'TEST-123', make: null, model: null, group: null, last_known_position: null },
    driver: null,
    detail: {},
  };
  const body = JSON.stringify(payload);
  const signature = sign(webhook.secret, body);
  const res = await axios.post(webhook.url, body, {
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'OnFleet-Webhooks/1',
      'X-OnFleet-Event': 'test',
      'X-OnFleet-Event-Id': payload.event_id,
      'X-OnFleet-Delivery': deliveryCounter++,
      'X-OnFleet-Signature': signature,
    },
    timeout: 10000,
    validateStatus: () => true,
  });
  return { status: res.status, ok: res.status >= 200 && res.status < 300 };
}

async function getZoneDetail(detail) {
  if (!detail?.geofence_id) return detail;
  try {
    const { rows } = await pgDb.query(
      'SELECT lat, lng, radius_m, polygon_coords FROM geofences WHERE id=$1',
      [detail.geofence_id]
    );
    if (!rows.length) return detail;
    const z = rows[0];
    return {
      ...detail,
      zone: {
        center: { lat: z.lat, lng: z.lng },
        radius_m: z.radius_m,
        polygon_coords: z.polygon_coords || null,
      },
    };
  } catch {
    return detail;
  }
}

trackingEvents.on('alert', (alert) => {
  if (!alert?.id || !alert?.bike_id) return;
  setImmediate(async () => {
    try {
      const bike = getBikeInfo(alert.bike_id);
      const orgId = bike?.organization_id ?? null;
      const hooks = getActiveWebhooks(orgId);
      if (!hooks.length) return;
      const rawPayload = buildPayload(alert, bike);
      if (alert.alert_type === 'geofence_enter' || alert.alert_type === 'geofence_exit') {
        rawPayload.detail = await getZoneDetail(rawPayload.detail);
      }
      const body = JSON.stringify(rawPayload);
      for (const hook of hooks) {
        if (!hookAllowsType(hook, alert.alert_type)) continue;
        const sig = sign(hook.secret, body);
        deliver(hook, body, sig);
      }
    } catch { /* fire-and-forget */ }
  });
});

module.exports = { sendTestEvent };
