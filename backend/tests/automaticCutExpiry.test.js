import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import { createRequire } from 'node:module';
import { pgDb, resetAllPgTables, createPgUser, createPgBike } from './helpers/testPgDb.js';

const require_ = createRequire(import.meta.url);
const teltonika = require_('../src/tcp/teltonikaServer.js');
const { lapseUnsentAutomaticCuts } = require_('../src/services/automaticCutExpiry.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await wait(25);
  }
}

const IMEI = '353201352350943';
const openSockets = [];

function crc16(buf) {
  let crc = 0;
  for (const b of buf) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

// One Codec 8 record with no IO — a tracker's first packet, which is what the
// server waits for before sending anything it has queued.
function avlPacket() {
  const rec = Buffer.alloc(8 + 1 + 15 + 2 + 4);
  rec.writeUInt32BE(Math.floor(Date.now() / 4294967296), 0);
  rec.writeUInt32BE(Date.now() % 4294967296, 4);
  const data = Buffer.concat([Buffer.from([0x08, 0x01]), rec, Buffer.from([0x01])]);
  const p = Buffer.alloc(8 + data.length + 4);
  p.writeUInt32BE(data.length, 4);
  data.copy(p, 8);
  p.writeUInt32BE(crc16(data), 8 + data.length);
  return p;
}

function commandsIn(buf) {
  const out = [];
  let o = 0;
  while (o + 8 <= buf.length) {
    const dataLen = buf.readUInt32BE(o + 4);
    const len = buf.readUInt32BE(o + 11);
    out.push(buf.slice(o + 15, o + 15 + len).toString('ascii'));
    o += 12 + dataLen;
  }
  return out;
}

async function connectDevice(port) {
  const sock = net.connect(port, '127.0.0.1');
  openSockets.push(sock);
  let received = Buffer.alloc(0);
  sock.on('data', (d) => { received = Buffer.concat([received, d]); });
  await new Promise((r) => sock.once('connect', r));
  const imei = Buffer.from(IMEI, 'ascii');
  const hello = Buffer.alloc(2); hello.writeUInt16BE(imei.length);
  sock.write(Buffer.concat([hello, imei]));
  await until(() => received.length >= 1);
  sock.write(avlPacket());
  await until(() => received.length >= 5);
  return { sock, commands: () => commandsIn(received.slice(5)) };
}

// An automatic cut is a judgement about a moment. If it has not reached the
// bike within the hour, the moment has gone and so does the cut.
describe.skipIf(!process.env.DATABASE_URL)('an automatic engine cut that was never sent', () => {
  let device, operator;

  beforeEach(async () => {
    await resetAllPgTables();
    operator = (await createPgUser({ role: 'superadmin' })).user;
    const bike = await createPgBike();
    const { rows } = await pgDb.query(
      `INSERT INTO tracking_devices (imei, bike_id, model) VALUES ($1,$2,'FMB920') RETURNING id`, [IMEI, bike.id]);
    device = rows[0];
  });

  const command = async (cmd, { minutesAgo = 0, status = 'pending', by = null } = {}) => {
    const { rows } = await pgDb.query(
      `INSERT INTO tracking_commands (device_id, command, status, created_by, created_at, sent_at)
       VALUES ($1,$2,$3,$4, NOW() - ($5 || ' minutes')::interval,
               CASE WHEN $3 IN ('sent','delivered','failed') THEN NOW() - ($5 || ' minutes')::interval END)
       RETURNING id`, [device.id, cmd, status, by, String(minutesAgo)]);
    return rows[0].id;
  };
  // What autoCut and the manual cut route leave behind, respectively.
  const flagCut = (minutesAgo, { reason = 'Entered no-go zone: Cosmo City 1', by = null } = {}) => pgDb.query(
    `UPDATE tracking_devices SET engine_cut_active = TRUE, engine_cut_reason = $2, engine_cut_by = $3,
            engine_cut_at = NOW() - ($4 || ' minutes')::interval WHERE id = $1`,
    [device.id, reason, by, String(minutesAgo)]);
  const flagNightLock = (minutesAgo) => pgDb.query(
    `UPDATE tracking_devices SET night_lock_active = TRUE, night_locked_at = NOW() - ($2 || ' minutes')::interval WHERE id = $1`,
    [device.id, String(minutesAgo)]);
  const state = async () => (await pgDb.query(
    'SELECT engine_cut_active, engine_cut_reason, night_lock_active FROM tracking_devices WHERE id = $1', [device.id])).rows[0];
  const statusOf = async (id) => (await pgDb.query('SELECT status FROM tracking_commands WHERE id = $1', [id])).rows[0].status;

  describe('after an hour', () => {
    it('is dropped, and the bike is no longer marked as cut', async () => {
      const cut = await command('setdigout 1', { minutesAgo: 61 });
      await flagCut(61);

      const result = await lapseUnsentAutomaticCuts();
      expect(result).toMatchObject({ commands: 1, engineCuts: [device.id] });
      expect(await statusOf(cut)).toBe('expired');
      expect(await state()).toMatchObject({ engine_cut_active: false, engine_cut_reason: null });
    });

    it('leaves a record of having let it go', async () => {
      await command('setdigout 1', { minutesAgo: 90 });
      await flagCut(90);
      await lapseUnsentAutomaticCuts();
      const { rows } = await pgDb.query(
        `SELECT entity_id, metadata FROM audit_logs WHERE action = 'tracking.automatic_cut_lapsed'`);
      expect(rows).toHaveLength(1);
      expect(rows[0].entity_id).toBe(device.id);
      expect(JSON.parse(rows[0].metadata).reason).toBe('Entered no-go zone: Cosmo City 1');
    });

    it('lets go of a night lock that was never sent, so a live report can decide again', async () => {
      const cut = await command('setdigout 1', { minutesAgo: 75 });
      await flagNightLock(75);

      const result = await lapseUnsentAutomaticCuts();
      expect(result.nightLocks).toEqual([device.id]);
      expect(await statusOf(cut)).toBe('expired');
      expect((await state()).night_lock_active).toBe(false);
    });
  });

  describe('is left alone', () => {
    it('inside the hour', async () => {
      const cut = await command('setdigout 1', { minutesAgo: 59 });
      await flagCut(59);
      await lapseUnsentAutomaticCuts();
      expect(await statusOf(cut)).toBe('pending');
      expect((await state()).engine_cut_active).toBe(true);
    });

    it('once it has gone out, answered or not — from then it is a standing cut', async () => {
      for (const status of ['sent', 'failed', 'delivered']) {
        await pgDb.query('DELETE FROM tracking_commands');
        await command('setdigout 1', { minutesAgo: 300, status });
        await flagCut(300);
        expect((await lapseUnsentAutomaticCuts()).engineCuts).toEqual([]);
        expect((await state()).engine_cut_active).toBe(true);
      }
    });

    it('when a night lock\'s cut went out', async () => {
      await command('setdigout 1', { minutesAgo: 120, status: 'delivered' });
      await flagNightLock(120);
      await lapseUnsentAutomaticCuts();
      expect((await state()).night_lock_active).toBe(true);
    });
  });

  describe('a cut a person asked for', () => {
    it('waits as long as it takes', async () => {
      const cut = await command('setdigout 1', { minutesAgo: 600, by: operator.id });
      await flagCut(600, { reason: 'Manual cut', by: operator.id });

      const result = await lapseUnsentAutomaticCuts();
      expect(result).toEqual({ commands: 0, engineCuts: [], nightLocks: [] });
      expect(await statusOf(cut)).toBe('pending');
      expect((await state()).engine_cut_active).toBe(true);
    });

    it('stands even where the record of who asked was lost', async () => {
      // The December 2026 reconciliation carried manual cuts over without a name.
      await flagCut(600, { reason: 'Manual cut', by: null });
      await lapseUnsentAutomaticCuts();
      expect((await state()).engine_cut_active).toBe(true);
    });
  });

  it('never drops a restore, however long it has waited', async () => {
    const restore = await command('setdigout 0', { minutesAgo: 6000 });
    await lapseUnsentAutomaticCuts();
    expect(await statusOf(restore)).toBe('pending');
  });

  it('only touches the device it was asked about', async () => {
    const otherBike = await createPgBike();
    const { rows } = await pgDb.query(
      `INSERT INTO tracking_devices (imei, bike_id, model, engine_cut_active, engine_cut_reason, engine_cut_at)
       VALUES ('353201352350000', $1, 'FMB920', TRUE, 'Entered no-go zone: Oliven', NOW() - INTERVAL '3 hours') RETURNING id`, [otherBike.id]);
    await command('setdigout 1', { minutesAgo: 180 });
    await flagCut(180);

    const result = await lapseUnsentAutomaticCuts({ deviceId: device.id });
    expect(result.engineCuts).toEqual([device.id]);
    const other = await pgDb.query('SELECT engine_cut_active FROM tracking_devices WHERE id = $1', [rows[0].id]);
    expect(other.rows[0].engine_cut_active).toBe(true);
  });

  describe('when the tracker finally connects', () => {
    let server, port;

    beforeEach(async () => {
      server = teltonika.start(0);
      await new Promise((r) => server.once('listening', r));
      port = server.address().port;
    });

    afterEach(async () => {
      openSockets.splice(0).forEach((s) => s.destroy());
      await new Promise((r) => server.close(r));
    });

    it('is sent nothing if the cut is more than an hour old', async () => {
      const cut = await command('setdigout 1', { minutesAgo: 200 });
      await flagCut(200);
      const check = await command('getinfo'); // something else queued, to know the flush has run

      const { commands } = await connectDevice(port);
      await until(() => commands().length >= 1);
      await wait(150);
      expect(commands()).toEqual(['getinfo']);
      expect(await statusOf(cut)).toBe('expired');
      expect(await statusOf(check)).not.toBe('pending');
      expect((await state()).engine_cut_active).toBe(false);
    });

    it('is still cut if it connects inside the hour', async () => {
      await command('setdigout 1', { minutesAgo: 20 });
      await flagCut(20);

      const { commands } = await connectDevice(port);
      await until(() => commands().length >= 2);
      // The queued command, then the reconnect re-assert of the standing cut.
      expect(commands()).toEqual(['setdigout 1', 'setdigout 1']);
      expect((await state()).engine_cut_active).toBe(true);
    });

    it('gets a person\'s cut however late', async () => {
      await command('setdigout 1', { minutesAgo: 600, by: operator.id });
      await flagCut(600, { reason: 'Manual cut', by: operator.id });

      const { commands } = await connectDevice(port);
      await until(() => commands().length >= 2);
      expect(commands()).toEqual(['setdigout 1', 'setdigout 1']);
    });
  });
});
