'use strict';

const db = require('../db');
const pgDb = require('../pgDb');
const teltonikaServer = require('../tcp/teltonikaServer');
const trackingEvents = require('../trackingEvents');

// FMB920 (2G): positional DOUT — "setdigout 1" = DOUT1 on, "setdigout 0" = off
// FMC920 (4G Cat-M1/NB-IoT): output-id + state — "setdigout 1 1" = DOUT1 on, "setdigout 1 0" = off
const ENGINE_CUT_CMD = {
  FMB920: 'setdigout 1',
  FMC920: 'setdigout 1 1',
  FMB965: 'setdigout 2 1',
  other:  'setdigout 1 1',
};
const ENGINE_REST_CMD = {
  FMB920: 'setdigout 0',
  FMC920: 'setdigout 1 0',
  FMB965: 'setdigout 2 0',
  other:  'setdigout 1 0',
};

const CURFEW_SPEED_THRESHOLD = 20; // km/h — don't cut while moving faster than this

// bikeId → { deviceId, imei, model } — bikes waiting for speed to drop
const pendingCuts = new Map();

let curfewActive = false;

function getExcludedSet() {
  return new Set(db.prepare('SELECT bike_id FROM curfew_exclusions').all().map(r => r.bike_id));
}

async function getActiveBikesWithDevices() {
  const { rows } = await pgDb.query(
    `SELECT id AS device_id, imei, model, bike_id FROM tracking_devices WHERE bike_id IS NOT NULL`
  );
  return rows;
}

// Returns null when the speed can't be read — callers must not treat that as stationary
async function getLatestSpeed(bikeId) {
  try {
    const { rows } = await pgDb.query(
      `SELECT speed_kmh FROM gps_pings WHERE bike_id=$1 ORDER BY recorded_at DESC LIMIT 1`,
      [bikeId]
    );
    return rows[0]?.speed_kmh ?? 0;
  } catch (err) {
    console.error(`[Curfew] Speed lookup failed for bike ${bikeId}:`, err.message);
    return null;
  }
}

async function queueAndSend(deviceId, imei, model, commandType) {
  const cmd = commandType === 'cut'
    ? (ENGINE_CUT_CMD[model]  || ENGINE_CUT_CMD.other)
    : (ENGINE_REST_CMD[model] || ENGINE_REST_CMD.other);
  const { rows } = await pgDb.query(
    `INSERT INTO tracking_commands (device_id, command, created_by) VALUES ($1,$2,NULL) RETURNING id`,
    [deviceId, cmd]
  );
  const cmdId = rows[0].id;
  teltonikaServer.sendCommand(imei, cmdId, cmd);
  console.log(`[Curfew] ${commandType} → ${imei} (${model || 'other'}): ${cmd}`);
}

async function applyCut(deviceId, imei, model, bikeId) {
  pendingCuts.delete(bikeId);
  await queueAndSend(deviceId, imei, model, 'cut');

  const at = new Date().toISOString();
  const payload = JSON.stringify({ reason: 'curfew', auto: true });
  const { rows } = await pgDb.query(
    `INSERT INTO tracking_alerts (bike_id, device_id, alert_type, payload, created_at) VALUES ($1,$2,'engine_cut_auto',$3,$4) RETURNING id`,
    [bikeId, deviceId, payload, at]
  );
  const bike = db.prepare('SELECT registration FROM bikes WHERE id = ?').get(bikeId);
  trackingEvents.emit('alert', {
    id: rows[0].id,
    bike_id: bikeId,
    device_id: deviceId,
    alert_type: 'engine_cut_auto',
    payload,
    bike_registration: bike?.registration || null,
    created_at: at,
    acknowledged_at: null,
  });
}

async function runCurfewStart() {
  console.log('[Curfew] Starting enforcement — 00:00 SAST');
  curfewActive = true;
  pendingCuts.clear();

  let cut = 0, deferred = 0, skipped = 0, errors = 0;
  const excluded = getExcludedSet();
  let devices;
  try { devices = await getActiveBikesWithDevices(); } catch (err) {
    console.error('[Curfew] Could not fetch devices:', err.message);
    return;
  }

  for (const dev of devices) {
    if (excluded.has(dev.bike_id)) { skipped++; continue; }
    try {
      const speed = await getLatestSpeed(dev.bike_id);
      if (speed === null || speed >= CURFEW_SPEED_THRESHOLD) {
        pendingCuts.set(dev.bike_id, { deviceId: dev.device_id, imei: dev.imei, model: dev.model });
        console.log(speed === null
          ? `[Curfew] Deferred — bike ${dev.bike_id} speed unknown, waiting for its next ping`
          : `[Curfew] Deferred — bike ${dev.bike_id} moving at ${speed} km/h`);
        deferred++;
      } else {
        await applyCut(dev.device_id, dev.imei, dev.model, dev.bike_id);
        cut++;
      }
    } catch (err) {
      console.error(`[Curfew] Error on bike ${dev.bike_id}:`, err.message);
      errors++;
    }
  }
  console.log(`[Curfew] Start done. cut=${cut} deferred=${deferred} skipped=${skipped} errors=${errors}`);
}

async function runCurfewEnd() {
  console.log('[Curfew] Ending — 04:00 SAST, restoring all engines');
  curfewActive = false;
  pendingCuts.clear();

  let restored = 0, skipped = 0, errors = 0;
  const excluded = getExcludedSet();
  let devices;
  try { devices = await getActiveBikesWithDevices(); } catch (err) {
    console.error('[Curfew] Could not fetch devices:', err.message);
    return;
  }

  for (const dev of devices) {
    if (excluded.has(dev.bike_id)) { skipped++; continue; }
    try {
      await queueAndSend(dev.device_id, dev.imei, dev.model, 'restore');
      restored++;
    } catch (err) {
      console.error(`[Curfew] Restore error on bike ${dev.bike_id}:`, err.message);
      errors++;
    }
  }
  console.log(`[Curfew] End done. restored=${restored} skipped=${skipped} errors=${errors}`);
}

// Speed watcher — fires deferred cuts when a bike slows below the threshold
trackingEvents.on('ping', async ({ bike_id, speed }) => {
  if (!curfewActive || !pendingCuts.has(bike_id)) return;
  if (speed >= CURFEW_SPEED_THRESHOLD) return;

  const info = pendingCuts.get(bike_id);
  const excluded = getExcludedSet();
  if (excluded.has(bike_id)) { pendingCuts.delete(bike_id); return; }

  try {
    await applyCut(info.deviceId, info.imei, info.model, bike_id);
    console.log(`[Curfew] Deferred cut executed — bike ${bike_id} at ${speed} km/h`);
  } catch (err) {
    console.error(`[Curfew] Deferred cut failed for bike ${bike_id}:`, err.message);
  }
});

function getCurfewStatus() {
  return {
    active: curfewActive,
    curfew_window: '00:00–04:00 SAST',
    speed_threshold_kmh: CURFEW_SPEED_THRESHOLD,
    pending_cuts: [...pendingCuts.entries()].map(([bike_id, info]) => ({ bike_id, ...info })),
  };
}

module.exports = { runCurfewStart, runCurfewEnd, getCurfewStatus };
