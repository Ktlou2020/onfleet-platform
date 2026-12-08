'use strict';

const pgDb = require('../pgDb');
const { CUT_COMMANDS } = require('./engineCommands');
const { logAudit } = require('../utils/helpersPg');

// An engine cut that nobody decided, and that never reached the bike.
//
// The night lock, the overnight curfew and a no-go zone all cut an engine on
// what a bike was doing at one moment: parked at midnight, moving at one in
// the morning, inside a zone. If the tracker is not connected at that moment
// the command waits, and it used to wait for ever — to be sent whenever the
// bike next dialled in, to a bike that by then could be anywhere, doing
// anything, for a reason that had stopped being true hours ago.
//
// So an automatic cut gets an hour. If its command has still not gone out by
// then, the command is dropped and so is the state that would have re-sent it
// on reconnect. If the reason is still true when the bike does report, the
// same rule fires again on a reading taken then.
//
// Two things are deliberately left alone:
//
//   A cut a person asked for. That is a decision about the bike, not about a
//   moment, and it stands until a person lifts it.
//
//   A cut that was sent, answered or not. From there it is a standing cut, and
//   re-asserting it on every reconnect is what stops a battery pull undoing it.
const UNSENT_AUTOMATIC_CUT_TTL = '1 hour';

// A cut "went out" if any cut command for this device was written to a socket
// at or after the moment the state was set. sent_at is only ever stamped by
// the dispatch that writes it. The minute's grace is because the command row
// and the flag are written a few milliseconds apart, in either order.
const cutWentOutSince = (column) => `
  EXISTS (SELECT 1 FROM tracking_commands c
           WHERE c.device_id = d.id AND c.command = ANY($1) AND c.sent_at IS NOT NULL
             AND c.created_at >= ${column} - INTERVAL '1 minute')`;

/**
 * Drop automatic cuts that never left the server. For one device when it has
 * just connected, or for all of them on the sweep.
 *
 * Returns the ids of the devices whose engine cut or night lock was let go,
 * so a caller holding one of those rows in memory can stop believing it.
 */
async function lapseUnsentAutomaticCuts({ deviceId = null, db = pgDb } = {}) {
  const scoped = (alias) => (deviceId == null ? '' : ` AND ${alias} = $2`);
  const params = deviceId == null ? [CUT_COMMANDS] : [CUT_COMMANDS, deviceId];

  const { rowCount: commands } = await db.query(
    `UPDATE tracking_commands
        SET status = 'expired',
            response = COALESCE(response, 'Not sent within an hour — automatic cut dropped')
      WHERE status = 'pending' AND created_by IS NULL AND command = ANY($1)
        AND created_at < NOW() - INTERVAL '${UNSENT_AUTOMATIC_CUT_TTL}'${scoped('device_id')}`, params);

  // engine_cut_by IS NULL is "no person did this". The reason check keeps out
  // the one case where a person's cut carries no name: flags set to
  // 'Manual cut' by the December 2026 reconciliation.
  const { rows: engineCuts } = await db.query(
    `UPDATE tracking_devices d
        SET engine_cut_active = FALSE, engine_cut_reason = NULL, engine_cut_at = NULL
       FROM tracking_devices before
      WHERE before.id = d.id
        AND d.engine_cut_active = TRUE AND d.engine_cut_by IS NULL
        AND COALESCE(d.engine_cut_reason, '') NOT LIKE 'Manual cut%'
        AND d.engine_cut_at < NOW() - INTERVAL '${UNSENT_AUTOMATIC_CUT_TTL}'
        AND NOT ${cutWentOutSince('d.engine_cut_at')}${scoped('d.id')}
      RETURNING d.id, d.imei, d.bike_id, before.engine_cut_reason AS reason, before.engine_cut_at AS cut_at`, params);

  const { rows: nightLocks } = await db.query(
    `UPDATE tracking_devices d
        SET night_lock_active = FALSE, night_locked_at = NULL
      WHERE d.night_lock_active = TRUE
        AND d.night_locked_at < NOW() - INTERVAL '${UNSENT_AUTOMATIC_CUT_TTL}'
        AND NOT ${cutWentOutSince('d.night_locked_at')}${scoped('d.id')}
      RETURNING d.id, d.imei, d.bike_id`, params);

  for (const row of engineCuts) {
    console.log(`[auto-cut] dropped for ${row.imei} — not sent within an hour (${row.reason || 'no reason recorded'})`);
    await logAudit(null, 'tracking.automatic_cut_lapsed', 'tracking_devices', row.id,
      { bike_id: row.bike_id, imei: row.imei, reason: row.reason, decided_at: row.cut_at });
  }
  for (const row of nightLocks) {
    console.log(`[night-lock] let go of ${row.imei} — the lock was never sent`);
  }

  return {
    commands,
    engineCuts: engineCuts.map((r) => r.id),
    nightLocks: nightLocks.map((r) => r.id),
  };
}

module.exports = { lapseUnsentAutomaticCuts };
