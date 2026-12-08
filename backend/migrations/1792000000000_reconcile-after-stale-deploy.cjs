'use strict';

// One-time reconciliation after a stale build ran in production.
//
// From 2026-12-07 07:21 UTC until this migration ran, production served a
// build from early August (pre-Postgres cutover). It kept writing the
// tracking tables in this database — pings, trips, alerts, commands,
// geofences — but knew nothing of the state this codebase keeps alongside
// them. Left alone, three things would go wrong the moment this code starts
// again:
//
//   1. Alert escalation has no age cap. Every critical alert raised during
//      the gap is unacknowledged and at round 0, so the first sweep would
//      email and WhatsApp the duty phones about all of them at once.
//   2. engine_cut_active is what gets re-asserted on reconnect. A bike an
//      operator restored during the gap would be cut again on its next
//      connection, and one they cut would show as running.
//   3. The stale build re-seeded named zones whenever one was missing, which
//      here means "deliberately deleted or re-typed". Danger zones cut the
//      engine on entry.
//
// Only operator decisions are carried over (commands with created_by set).
// The stale build's own bulk curfew cuts and restores are not: they say
// nothing about whether a particular bike should be immobilised.

const WINDOW_START = '2026-12-07 07:21:00+00';

// Zone names the stale build seeded on every start.
const STALE_SEED_ZONES = [
  'Cleveland - Theft Zone', 'Cosmo City 1', 'Cosmo City 2', 'Cosmo 3', 'Mogale City Strip Zone',
  'Mooiplaas - Stripping Area', 'Oliven', 'Witpoortjie', 'Zanspriut',
  'Ivory Park - Hijacking Zone', 'Tembisa - High Risk Area', 'Alexandra - Hijacking Hotspot',
  'Vosloorus - Hijacking Zone', 'Kempton Park / OR Tambo Risk', 'Roodepoort / Florida Risk Zone',
  'Jabulani - Soweto Risk Zone', 'Moroka - Soweto Risk Zone', 'Benoni N12 - Snake Road Zone',
  'Sandringham - Hijacking Zone', 'Olievenhoutbosch Risk Zone',
];

const sqlList = (items) => items.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');

exports.up = (pgm) => {
  pgm.sql(`
DO $reconcile$
DECLARE
  win            CONSTANT timestamptz := '${WINDOW_START}';
  n_alerts       integer := 0;
  n_restored     integer := 0;
  n_cut          integer := 0;
  n_queue        integer := 0;
  n_zones        integer := 0;
BEGIN
  -- 1. Nothing already on the books gets escalated. Alerts stay unacknowledged
  --    and visible; only the paging is spent.
  UPDATE tracking_alerts
     SET escalation_round = 4
   WHERE acknowledged_at IS NULL AND resolved_at IS NULL AND escalation_round < 4;
  GET DIAGNOSTICS n_alerts = ROW_COUNT;

  -- 2. Engine state follows the last thing an operator asked of each bike
  --    during the gap. 'setdigout 1 0' / '2 0' were that build's (mis-encoded)
  --    restore; its 'setdigout 1 1' / '2 1' cut never held, so it carries no state.
  WITH last_manual AS (
    SELECT DISTINCT ON (device_id) device_id, command
      FROM tracking_commands
     WHERE created_at >= win AND created_by IS NOT NULL
       AND command LIKE 'setdigout%' AND status IN ('pending', 'sent', 'delivered')
     ORDER BY device_id, created_at DESC, id DESC
  )
  UPDATE tracking_devices d
     SET engine_cut_active = FALSE, engine_cut_reason = NULL, engine_cut_at = NULL, engine_cut_by = NULL,
         night_lock_active = FALSE, night_locked_at = NULL
    FROM last_manual m
   WHERE m.device_id = d.id
     AND m.command IN ('setdigout 0', 'setdigout ?0', 'setdigout 1 0', 'setdigout 2 0');
  GET DIAGNOSTICS n_restored = ROW_COUNT;

  WITH last_manual AS (
    SELECT DISTINCT ON (device_id) device_id, command, created_at
      FROM tracking_commands
     WHERE created_at >= win AND created_by IS NOT NULL
       AND command LIKE 'setdigout%' AND status IN ('pending', 'sent', 'delivered')
     ORDER BY device_id, created_at DESC, id DESC
  )
  UPDATE tracking_devices d
     SET engine_cut_active = TRUE, engine_cut_reason = 'Manual cut', engine_cut_at = m.created_at, engine_cut_by = NULL
    FROM last_manual m
   WHERE m.device_id = d.id
     AND m.command IN ('setdigout 1', 'setdigout ?1');
  GET DIAGNOSTICS n_cut = ROW_COUNT;

  -- Cuts still queued from the gap are dropped: from here the intended state
  -- is engine_cut_active, which is re-asserted on reconnect. Queued restores stay.
  UPDATE tracking_commands
     SET status = 'expired'
   WHERE status = 'pending' AND created_at >= win
     AND command LIKE 'setdigout%' AND command NOT IN ('setdigout 0', 'setdigout ?0');
  GET DIAGNOSTICS n_queue = ROW_COUNT;

  -- The stale build's user ids are not this database's.
  UPDATE tracking_commands SET created_by = NULL WHERE created_at >= win AND created_by IS NOT NULL;

  -- 3. Zones that build planted are switched off, not deleted. A seed-log
  --    entry older than the gap is what tells a re-planted copy from a zone
  --    this codebase seeded itself on a fresh install.
  UPDATE geofences g
     SET active = FALSE
   WHERE g.created_at >= win AND g.created_by IS NULL AND g.active
     AND g.name IN (${sqlList(STALE_SEED_ZONES)})
     AND EXISTS (SELECT 1 FROM geofence_seed_log l WHERE l.name = g.name AND l.seeded_at < win);
  GET DIAGNOSTICS n_zones = ROW_COUNT;

  RAISE NOTICE 'reconcile-after-stale-deploy: alerts=% restored=% cut=% queued_cuts_dropped=% zones_off=%',
    n_alerts, n_restored, n_cut, n_queue, n_zones;

  -- A record an operator can find. Never allowed to fail the migration.
  BEGIN
    INSERT INTO audit_logs (actor_id, action, entity, entity_id, metadata)
    VALUES (NULL, 'system.reconcile_after_stale_deploy', 'tracking_devices', NULL,
            json_build_object(
              'window_start', win, 'alerts_escalation_suppressed', n_alerts,
              'bikes_marked_restored', n_restored, 'bikes_marked_cut', n_cut,
              'queued_cuts_dropped', n_queue, 'reseeded_zones_deactivated', n_zones)::text);
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'reconcile-after-stale-deploy: audit row not written: %', SQLERRM;
  END;
END
$reconcile$;
  `);
};

// Nothing to undo: the previous values were themselves stale.
exports.down = () => {};
