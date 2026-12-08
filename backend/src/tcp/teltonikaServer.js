'use strict';

const net  = require('net');
const dgram = require('dgram');
const pgDb = require('../pgDb');
const trackingEvents = require('../trackingEvents');
const geofenceService = require('../services/geofenceService');
const tripService = require('../services/tripService');
const riskService = require('../services/riskService');
const { cutCommandForModel, restoreCommandForModel } = require('../services/engineCommands');
const { lapseUnsentAutomaticCuts } = require('../services/automaticCutExpiry');

// How far back a record may be timestamped and still be treated as describing
// the present. Generous on purpose: a tracker that loses coverage buffers its
// records and replays them on reconnect, and those are legitimately live-ish.
const LIVE_WINDOW_PAST_MS = 24 * 60 * 60 * 1000;
// Ahead of now, tolerance is tight — a future timestamp is always a clock
// fault, and letting one through would park the bike's "last seen" in the
// future where nothing later ever supersedes it.
const LIVE_WINDOW_FUTURE_MS = 15 * 60 * 1000;

function isCurrent(ts) {
  const age = Date.now() - new Date(ts).getTime();
  if (!Number.isFinite(age)) return false;
  return age <= LIVE_WINDOW_PAST_MS && age >= -LIVE_WINDOW_FUTURE_MS;
}

// Active TCP connections keyed by IMEI
const connections = new Map();
// Last remote IP from each device's most recent TCP connection
const deviceAddresses = new Map(); // IMEI → remote IP string

// Send a UDP wake packet to the device's last known IP on the server's TCP port.
// Triggers the device to reconnect and pick up any pending queued commands.
let _tcpPort = 5000;
function sendWakePacket(imei) {
  const address = deviceAddresses.get(imei);
  if (!address) return false;
  try {
    const client = dgram.createSocket('udp4');
    const msg = Buffer.from([0x00]);
    client.send(msg, _tcpPort, address, (err) => {
      client.close();
      if (err) console.warn(`[Teltonika] wake packet failed for ${imei}:`, err.message);
      else console.log(`[Teltonika] wake → ${address}:${_tcpPort} (${imei})`);
    });
    return true;
  } catch (err) {
    console.warn(`[Teltonika] wake error for ${imei}:`, err.message);
    return false;
  }
}

// ── CRC-16/ARC ────────────────────────────────────────────────────────────────
function crc16(buf, start, len) {
  let crc = 0;
  for (let i = start; i < start + len; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc >>> 0;
}

// ── Codec 12 GPRS command packet builder ──────────────────────────────────────
function buildCommandPacket(command) {
  const cmd = Buffer.from(command, 'ascii');
  const dataLen = 8 + cmd.length;
  const packet = Buffer.alloc(4 + 4 + dataLen + 4);
  let o = 0;
  packet.writeUInt32BE(0, o); o += 4;
  packet.writeUInt32BE(dataLen, o); o += 4;
  packet[o++] = 0x0c;
  packet[o++] = 0x01;
  packet[o++] = 0x05;
  packet.writeUInt32BE(cmd.length, o); o += 4;
  cmd.copy(packet, o); o += cmd.length;
  packet[o++] = 0x01;
  packet.writeUInt32BE(crc16(packet, 8, dataLen), o);
  return packet;
}

// ── Parse Codec 8 / 8E AVL ────────────────────────────────────────────────────
function parseAvl(buf, extended) {
  let o = 1; // skip codec_id already validated by caller
  const numData1 = buf[o++];
  const records = [];

  for (let r = 0; r < numData1; r++) {
    const tsHigh = buf.readUInt32BE(o); o += 4;
    const tsLow  = buf.readUInt32BE(o); o += 4;
    const ts = tsHigh * 4294967296 + tsLow;

    o++; // priority

    const lng       = buf.readInt32BE(o) / 1e7; o += 4;
    const lat       = buf.readInt32BE(o) / 1e7; o += 4;
    const altitude  = buf.readUInt16BE(o); o += 2;
    const angle     = buf.readUInt16BE(o); o += 2;
    const satellites = buf[o++];
    const speed     = buf.readUInt16BE(o); o += 2;

    if (extended) { o += 2; o += 2; } else { o++; o++; }

    const io = {};
    const sizes = [1, 2, 4, 8];
    for (const sz of sizes) {
      const cnt = extended ? buf.readUInt16BE(o) : buf[o];
      o += extended ? 2 : 1;
      for (let i = 0; i < cnt; i++) {
        const id = extended ? buf.readUInt16BE(o) : buf[o];
        o += extended ? 2 : 1;
        if (sz === 1) { io[id] = buf[o]; o += 1; }
        else if (sz === 2) { io[id] = buf.readUInt16BE(o); o += 2; }
        else if (sz === 4) { io[id] = buf.readUInt32BE(o); o += 4; }
        else { io[id] = buf.readBigUInt64BE(o).toString(); o += 8; }
      }
    }
    if (extended) {
      const xCnt = buf.readUInt16BE(o); o += 2;
      for (let i = 0; i < xCnt; i++) {
        const id   = buf.readUInt16BE(o); o += 2;
        const xLen = buf.readUInt16BE(o); o += 2;
        io[id] = buf.slice(o, o + xLen).toString('hex');
        o += xLen;
      }
    }

    if (lat !== 0 || lng !== 0) {
      records.push({ ts, lat, lng, altitude, angle, satellites, speed, io });
    }
  }

  return { numData1, records };
}

// ── Pure-parse: returns { ack, pingRecords, commandResponse } ─────────────────
// No DB access — all DB work happens async in processPacket()
function parsePacket(packet) {
  if (packet.length < 12) return null;
  const dataLen = packet.readUInt32BE(4);
  const codecId = packet[8];

  if (codecId === 0x08 || codecId === 0x8e) {
    const crcExpected = packet.readUInt32BE(8 + dataLen);
    const crcCalc = crc16(packet, 8, dataLen);
    if (crcExpected !== crcCalc) return { crcError: true };

    let parsed;
    try {
      parsed = parseAvl(packet.slice(8), codecId === 0x8e);
    } catch {
      return null;
    }
    const { numData1, records } = parsed;
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(numData1, 0);
    return { ack, pingRecords: records };
  }

  if (codecId === 0x0c) {
    let o = 9;
    o++;
    const type = packet[o++];
    if (type === 0x06) {
      const respLen = packet.readUInt32BE(o); o += 4;
      const commandResponse = packet.slice(o, o + respLen).toString('ascii');
      return { commandResponse };
    }
  }

  return null;
}

// ── Async: write parsed GPS records to Postgres ───────────────────────────────
async function storeRecords(imei, device, records) {
  if (!device?.bike_id || !records.length) return;

  let latestRec = null;
  let staleCount = 0;
  let staleNewest = null;
  for (const rec of records) {
    const recAt = new Date(rec.ts).toISOString();
    const ignition = rec.io[239] !== undefined ? rec.io[239] : null;
    await pgDb.query(
      `INSERT INTO gps_pings (bike_id, lat, lng, speed_kmh, heading, recorded_at, satellites, altitude, ignition, io_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [device.bike_id, rec.lat, rec.lng, rec.speed, rec.angle, recAt,
       rec.satellites, rec.altitude, ignition, JSON.stringify(rec.io)]
    );

    // A record far outside the present is either a device replaying its stored
    // buffer or one whose clock is wrong — a tracker sitting on a desk has been
    // seen streaming records timestamped over a year earlier, at road speed
    // with ignition on. Keep them as history (the ride they describe did
    // happen) but don't let them drive anything that speaks about NOW: they
    // would open trips dated to the past, raise alerts for journeys long since
    // over, and move the bike's last known position to where it was last year.
    if (!isCurrent(rec.ts)) {
      staleCount += 1;
      if (!staleNewest || rec.ts > staleNewest) staleNewest = rec.ts;
      continue;
    }

    await tripService.processPing(device.bike_id, device.id, rec.lat, rec.lng, rec.speed,
      ignition, recAt, rec.io, device.speed_limit_kmh || 120, rec.satellites);
    await geofenceService.checkGeofences(device.bike_id, device.id, rec.lat, rec.lng, recAt, rec.satellites);
    try {
      await riskService.evaluatePing(device.bike_id, device.id, rec.lat, rec.lng, rec.speed,
        !!ignition, recAt, rec.io);
    } catch (e) { console.error('[Risk] evaluatePing failed:', e.message); }
    if (!latestRec || rec.ts > latestRec.ts) latestRec = rec;
  }

  if (staleCount) {
    console.warn(`[Teltonika] ${imei}: ${staleCount}/${records.length} record(s) outside the live window — stored as history only. Check the device clock if this persists.`);
  }

  // Write down what the warning above only said out loud. A tracker replaying
  // months of buffered records and one that has never seen a satellite both
  // leave the bike with no current position, and the console could not tell
  // them apart — but they need opposite responses: clear the backlog, or go
  // and look at the antenna. A current record means the device has caught up,
  // so the flag is cleared on the same pass that sets the bike's position.
  if (latestRec) {
    await pgDb.query(
      'UPDATE tracking_devices SET backlog_seen_at=NULL, backlog_until=NULL WHERE id=$1 AND backlog_seen_at IS NOT NULL',
      [device.id]);
  } else if (staleNewest) {
    await pgDb.query(
      'UPDATE tracking_devices SET backlog_seen_at=NOW(), backlog_until=$2 WHERE id=$1',
      [device.id, new Date(staleNewest).toISOString()]);
  }

  if (latestRec) {
    await pgDb.query('UPDATE bikes SET last_known_lat=$1, last_known_lng=$2, last_location_at=$3 WHERE id=$4',
      [latestRec.lat, latestRec.lng, new Date(latestRec.ts).toISOString(), device.bike_id]);
    trackingEvents.emit('ping', {
      imei,
      device_id: device.id,
      bike_id:   device.bike_id,
      lat:       latestRec.lat,
      lng:       latestRec.lng,
      speed:     latestRec.speed,
      heading:   latestRec.angle,
      altitude:  latestRec.altitude,
      satellites: latestRec.satellites,
      ignition:  latestRec.io[239] !== undefined ? latestRec.io[239] : null,
      gsm_signal:    latestRec.io[21] != null ? Number(latestRec.io[21]) : null,
      // Teltonika Permanent I/O elements: 66 = External Voltage, 67 = Battery Voltage (device's own cell)
      battery_mv:    latestRec.io[67] != null ? Number(latestRec.io[67]) : null,
      ext_voltage_mv: latestRec.io[66] != null ? Number(latestRec.io[66]) : null,
      ts: latestRec.ts,
    });
  }
}

// ── Command reply tracking ────────────────────────────────────────────────────
// Codec 12 replies carry no command id — a device answers the commands it was
// sent on a connection in the order it got them. So replies are matched
// against the commands written to *this socket*, oldest first.
//
// This used to match against the oldest 'sent' row in the database for the
// IMEI. Any command that never got an answer — written into a connection that
// had already died, or in flight when the server restarted — stayed 'sent'
// forever, and from then on every reply was credited to that stale row
// instead of the command it answered. The newest commands sat at "Sent"
// indefinitely and their replies landed on the wrong history entries.
//
// A command still unanswered when its connection closes, or after
// COMMAND_REPLY_TIMEOUT_MS, is marked failed so it can't block the queue.
const COMMAND_REPLY_TIMEOUT_MS = 2 * 60 * 1000;
// How long a freshly connected device gets to send its first data packet
// before queued commands are sent anyway.
const CONNECT_FLUSH_FALLBACK_MS = Number(process.env.TELTONIKA_CONNECT_FLUSH_MS) || 10_000;

function failCommands(ids, reason) {
  if (!ids.length) return Promise.resolve();
  return pgDb.query(
    `UPDATE tracking_commands SET status='failed', response=COALESCE(response, $1)
     WHERE id = ANY($2::int[]) AND status='sent'`,
    [reason, ids]
  ).catch(console.error);
}

function expireStaleInflight() {
  const cutoff = Date.now() - COMMAND_REPLY_TIMEOUT_MS;
  for (const socket of connections.values()) {
    const inflight = socket.inflight;
    if (!inflight?.length) continue;
    const expired = [];
    while (inflight.length && inflight[0].sentAt < cutoff) expired.push(inflight.shift().id);
    failCommands(expired, 'No reply from device');
  }
}

// ── Async: mark sent command as delivered ─────────────────────────────────────
async function storeCommandResponse(imei, response, socket) {
  console.log(`[Teltonika] ${imei} → ${response}`);
  const answered = socket?.inflight?.shift();
  if (answered) {
    await pgDb.query(
      `UPDATE tracking_commands SET status='delivered', response=$1, responded_at=NOW() WHERE id=$2`,
      [response, answered.id]
    );
  } else {
    console.warn(`[Teltonika] ${imei} reply with no command awaiting one — not attributed`);
  }

  // If this is a getgps response, parse the position and emit it as a real ping
  // Response format: Lat:XX.XXXXXX Long:YY.YYYYYY Alt:ZZZ Speed:0 Dir:0 Sat:N Fix:1 UTC:...
  const latM = response.match(/Lat:([\d.\-]+)/i);
  const lngM = response.match(/Long:([\d.\-]+)/i);
  if (!latM || !lngM) return;

  const lat = parseFloat(latM[1]);
  const lng = parseFloat(lngM[1]);
  if (!lat && !lng) return; // skip 0,0

  const alt = response.match(/Alt:([\d.\-]+)/i)?.[1];
  const spd = response.match(/Speed:([\d.]+)/i)?.[1];
  const sat = response.match(/Sat:(\d+)/i)?.[1];
  const dir = response.match(/Dir:([\d.]+)/i)?.[1];
  const fix = response.match(/Fix:(\d+)/i)?.[1];
  if (fix === '0') return; // no GPS fix — don't store

  const now = new Date().toISOString();
  const { rows: devRows } = await pgDb.query(
    'SELECT * FROM tracking_devices WHERE imei=$1', [imei]
  );
  const device = devRows[0];
  if (!device?.bike_id) return;

  await pgDb.query(
    `INSERT INTO gps_pings (bike_id, lat, lng, speed_kmh, heading, recorded_at, satellites, altitude)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [device.bike_id, lat, lng,
     spd != null ? parseFloat(spd) : 0,
     dir != null ? parseFloat(dir) : null,
     now,
     sat != null ? parseInt(sat) : null,
     alt != null ? parseInt(alt) : null]
  );
  await pgDb.query('UPDATE bikes SET last_known_lat=$1, last_known_lng=$2, last_location_at=$3 WHERE id=$4',
    [lat, lng, now, device.bike_id]);
  await pgDb.query('UPDATE tracking_devices SET last_seen_at=NOW() WHERE imei=$1', [imei]);

  trackingEvents.emit('ping', {
    imei,
    device_id:     device.id,
    bike_id:       device.bike_id,
    lat,
    lng,
    speed:         spd != null ? parseFloat(spd) : 0,
    heading:       dir != null ? parseFloat(dir) : null,
    altitude:      alt != null ? parseInt(alt) : null,
    satellites:    sat != null ? parseInt(sat) : null,
    ignition:      null,
    gsm_signal:    null,
    battery_mv:    null,
    ext_voltage_mv: null,
    ts:            Date.now(),
  });
  console.log(`[Teltonika] getgps position stored for ${imei}: ${lat},${lng}`);
}

// Commands a device answers by going away instead of replying.
//
// cpureset returns nothing: the tracker reboots, and the reboot drops the TCP
// link. Every other command here is tracked by putting it in flight and
// waiting for the device to answer, and both of the things that clear a
// command out of flight — the reply timeout and the socket closing — mark it
// failed. So a reset that worked perfectly would land in the command history
// as "Failed — No reply — connection closed", and the operator, reading that,
// would send it again.
//
// There is no reply to wait for, so it is never put in flight. The write
// going out on an open socket is the whole of what we will ever know about
// it, and the response text says exactly that rather than implying the device
// confirmed anything.
const NO_REPLY_COMMANDS = new Set(['cpureset']);

// ── Dispatch a command to a connected device ──────────────────────────────────
function dispatchCommand(socket, imei, cmdId, command) {
  try {
    socket.write(buildCommandPacket(command));
    if (NO_REPLY_COMMANDS.has(command)) {
      pgDb.query(
        `UPDATE tracking_commands SET status='delivered', sent_at=NOW(), responded_at=NOW(), response=$2 WHERE id=$1`,
        [cmdId, 'Sent — this command reboots the device, which replies by disconnecting']
      ).catch(console.error);
    } else {
      (socket.inflight ||= []).push({ id: cmdId, sentAt: Date.now() });
      pgDb.query(`UPDATE tracking_commands SET status='sent', sent_at=NOW() WHERE id=$1`, [cmdId])
        .catch(console.error);
    }
    console.log(`[Teltonika] → ${imei}: ${command}`);
  } catch (err) {
    console.error(`[Teltonika] send failed (${imei}):`, err.message);
    pgDb.query(`UPDATE tracking_commands SET status='failed' WHERE id=$1`, [cmdId])
      .catch(console.error);
  }
}

// The mirror of the engine-cut re-assert: if the last engine command this
// device was sent is a restore that never got a reply, the device may still
// be holding the cut — re-send it rather than leave the bike immobilised.
async function resendLostRestore(socket, imei, device) {
  const restoreCmd = restoreCommandForModel(device.model);
  const { rows } = await pgDb.query(
    `SELECT command, status FROM tracking_commands
     WHERE device_id=$1 AND command LIKE 'setdigout%' AND created_at > NOW() - INTERVAL '24 hours'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [device.id]
  );
  if (rows[0]?.command !== restoreCmd || rows[0].status !== 'failed') return;
  const { rows: ins } = await pgDb.query(
    `INSERT INTO tracking_commands (device_id, command, status, created_at) VALUES ($1,$2,'pending',NOW()) RETURNING id`,
    [device.id, restoreCmd]
  );
  dispatchCommand(socket, imei, ins[0].id, restoreCmd);
  console.log(`[Teltonika] Re-sending unanswered engine restore on reconnect for ${imei}`);
}

// Everything owed to a device that has just connected: queued commands, then
// the engine-state re-assert.
async function flushOnConnect(socket, imei, cached) {
  // Before anything is sent: an automatic cut that has waited more than an
  // hour for this connection is dropped rather than delivered, and the row
  // read at login must stop saying the bike should be cut.
  let device = cached;
  try {
    const lapsed = await lapseUnsentAutomaticCuts({ deviceId: cached.id });
    if (lapsed.engineCuts.length) device = { ...cached, engine_cut_active: false, engine_cut_reason: null };
  } catch (e) {
    console.error(`[Teltonika] could not expire stale automatic cuts for ${imei}:`, e.message);
  }

  // Flush queued commands
  const { rows: pending } = await pgDb.query(
    `SELECT * FROM tracking_commands WHERE device_id=$1 AND status='pending' ORDER BY created_at ASC`,
    [device.id]
  );
  for (const cmd of pending) dispatchCommand(socket, imei, cmd.id, cmd.command);

  // setdigout does not survive a device power cycle — a rider can defeat
  // an engine cut just by disconnecting/reconnecting the bike battery.
  // Every reconnect is exactly when that would show up, so re-assert the
  // cut here unconditionally (harmless if it was never actually lost)
  // whenever this device is flagged as should-stay-cut.
  if (device.engine_cut_active) {
    const cutCmd = cutCommandForModel(device.model);
    const { rows: cutCmdRows } = await pgDb.query(
      `INSERT INTO tracking_commands (device_id, command, status, created_at) VALUES ($1,$2,'pending',NOW()) RETURNING id`,
      [device.id, cutCmd]
    );
    dispatchCommand(socket, imei, cutCmdRows[0].id, cutCmd);
    console.log(`[Teltonika] Re-asserting engine cut on reconnect for ${imei} (reason: ${device.engine_cut_reason || 'unknown'})`);
  } else {
    await resendLostRestore(socket, imei, device);
  }
}

// ── Handle one TCP connection ─────────────────────────────────────────────────
function handleConnection(socket) {
  const remoteAddress = socket.remoteAddress?.replace(/^::ffff:/, ''); // strip IPv6 wrapper
  let imei = null;
  let authed = false;
  let cachedDevice = null;
  let buf = Buffer.alloc(0);

  // Serial processing queue: ensures data chunks are processed one at a time
  // even while async DB ops are in flight (prevents interleaved writes)
  let processing = Promise.resolve();
  socket.inflight = [];
  let flushTimer = null;
  let flushed = false;

  async function runConnectFlush() {
    if (flushed || socket.destroyed) return;
    flushed = true;
    clearTimeout(flushTimer);
    await flushOnConnect(socket, imei, cachedDevice);
  }

  socket.setTimeout(300_000, () => socket.destroy());

  socket.on('data', (chunk) => {
    if (buf.length + chunk.length > 1024 * 1024) {
      console.warn(`[Teltonika] ${imei || '?'} buffer overflow — disconnecting`);
      socket.destroy();
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    processing = processing.then(() => processBuffer()).catch((e) =>
      console.error(`[Teltonika] processBuffer error (${imei || '?'}):`, e.message)
    );
  });

  async function processBuffer() {
    if (!authed) {
      if (buf.length < 2) return;
      const imeiLen = buf.readUInt16BE(0);
      if (buf.length < 2 + imeiLen) return;
      imei = buf.slice(2, 2 + imeiLen).toString('ascii');
      buf = buf.slice(2 + imeiLen);

      const { rows } = await pgDb.query('SELECT * FROM tracking_devices WHERE imei=$1', [imei]);
      const device = rows[0];
      if (device) {
        socket.write(Buffer.from([0x01]));
        authed = true;
        cachedDevice = device;
        connections.set(imei, socket);
        if (remoteAddress) deviceAddresses.set(imei, remoteAddress);
        await pgDb.query('UPDATE tracking_devices SET connected=TRUE, last_seen_at=NOW() WHERE imei=$1', [imei]);
        console.log(`[Teltonika] + ${imei} (${device.model})`);
        // Queued commands wait for the device's first data packet. Written
        // straight after the IMEI ack they went unanswered — the device does
        // not take commands until it has sent its records — so the overnight
        // lock and anything else queued while a bike was offline never landed.
        // The timer covers a device that logs in with nothing to send.
        flushTimer = setTimeout(() => {
          processing = processing.then(runConnectFlush).catch(console.error);
        }, CONNECT_FLUSH_FALLBACK_MS);
      } else {
        socket.write(Buffer.from([0x00]));
        console.log(`[Teltonika] rejected unknown IMEI ${imei}`);
        socket.end();
        return;
      }
    }

    while (buf.length >= 12) {
      if (buf.readUInt32BE(0) !== 0) {
        console.warn(`[Teltonika] ${imei} bad preamble — disconnecting`);
        socket.destroy();
        return;
      }
      const dataLen = buf.readUInt32BE(4);
      const total = 4 + 4 + dataLen + 4;
      if (buf.length < total) break;

      const parsed = parsePacket(buf.slice(0, total));
      buf = buf.slice(total);

      if (!parsed) continue;

      if (parsed.crcError) {
        console.warn(`[Teltonika] ${imei} CRC mismatch`);
        continue;
      }

      if (parsed.ack) {
        socket.write(parsed.ack);
        // Refresh device if bike_id is missing — it may have been linked after this connection was made
        if (!cachedDevice?.bike_id && parsed.pingRecords?.length) {
          try {
            const { rows: fresh } = await pgDb.query('SELECT * FROM tracking_devices WHERE imei=$1', [imei]);
            if (fresh[0]) cachedDevice = fresh[0];
          } catch { /* ignore — use stale cache */ }
        }
        if (!cachedDevice?.bike_id && parsed.pingRecords?.length) {
          console.warn(`[Teltonika] ${imei} has ${parsed.pingRecords.length} record(s) but no bike linked`);
        }
        if (cachedDevice?.bike_id && parsed.pingRecords?.length) {
          await storeRecords(imei, cachedDevice, parsed.pingRecords);
        }
        await pgDb.query('UPDATE tracking_devices SET connected=TRUE, last_seen_at=NOW() WHERE imei=$1', [imei]);
        await runConnectFlush();
      }

      if (parsed.commandResponse) {
        await storeCommandResponse(imei, parsed.commandResponse, socket);
      }
    }
  }

  socket.on('close', () => {
    clearTimeout(flushTimer);
    // Anything still awaiting a reply will never get one on this connection.
    failCommands(socket.inflight.splice(0).map((c) => c.id), 'No reply — connection closed');
    if (imei && connections.get(imei) === socket) {
      connections.delete(imei);
      pgDb.query('UPDATE tracking_devices SET connected=FALSE WHERE imei=$1', [imei]).catch(() => {});
      console.log(`[Teltonika] - ${imei}`);
    }
  });

  socket.on('error', (err) =>
    console.error(`[Teltonika] socket error (${imei || '?'}):`, err.message)
  );
}

// ── Public API ────────────────────────────────────────────────────────────────
function sendCommand(imei, cmdId, command) {
  const socket = connections.get(imei);
  if (!socket || socket.destroyed) return false;
  dispatchCommand(socket, imei, cmdId, command);
  return true;
}

function getConnectedIMEIs() {
  return [...connections.keys()];
}

function start(port) {
  _tcpPort = port;
  // Hydrate open trips from Postgres before accepting connections
  tripService.hydrateOpenTrips().catch(console.error);
  // Replies to anything in flight before this process started can't arrive on
  // a connection this process owns — close those rows out instead of leaving
  // them at 'sent' forever.
  pgDb.query(
    `UPDATE tracking_commands SET status='failed', response=COALESCE(response, 'No reply — server restarted')
     WHERE status='sent'`
  ).catch(console.error);
  setInterval(expireStaleInflight, 30_000).unref();
  // flushOnConnect does this for a device as it connects; the sweep is for
  // the ones that stay away, so the console stops showing a bike as
  // immobilised on the strength of a command that was never sent.
  setInterval(() => {
    lapseUnsentAutomaticCuts().catch((e) => console.error('[Teltonika] automatic cut expiry sweep failed:', e.message));
  }, 5 * 60_000).unref();

  const server = net.createServer(handleConnection);
  server.listen(port, () => console.log(`📡 Teltonika TCP server on :${port}`));
  server.on('error', (err) => console.error('[Teltonika] server error:', err));
  return server;
}

// Device-offline alerting lives solely in tripService.js's checkOfflineDevices()
// (wired into the scheduler every 5 min). This file used to run a second,
// independent offline checker on a 10-min/75-min-threshold poll, cooldown-gated
// by an in-memory Map — that Map reset to empty on every deploy, so any device
// that had been offline for a while got a fresh duplicate alert on every
// restart instead of once per hour as intended, and it bypassed the
// alert_settings enabled/disabled toggle entirely since it wrote tracking_alerts
// directly rather than going through fireAlert(). tripService.js's version only
// fires on an actual connected→disconnected transition (a persisted DB column,
// not memory), which is both deploy-safe and naturally exactly-once per
// disconnect — no duplicate needed here.

module.exports = { start, sendCommand, getConnectedIMEIs, sendWakePacket, trackingEvents };
