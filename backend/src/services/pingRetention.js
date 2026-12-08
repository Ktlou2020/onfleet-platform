'use strict';

// Deletes positions older than the retention period, a bike at a time.
//
// Per bike because the table's only useful index is (bike_id, recorded_at):
// "everything older than X" across all bikes at once is a scan of the whole
// table, while "this bike, older than X" is a range in that index. In small
// batches with a breath between them, because the first run has months of
// backlog to clear and must not hold up the inserts of bikes that are riding.

const pgDb = require('../pgDb');
const { PING_RETENTION_DAYS } = require('../constants/gps');

const BATCH_ROWS = 5000;
const PAUSE_BETWEEN_BATCHES_MS = 100;
const RUN_BUDGET_MS = 20 * 60 * 1000;

// A retention period this short is a mistake in the caller, not a policy, and
// the delete cannot be taken back.
const MIN_RETENTION_DAYS = 30;

// The days either side of an insurance claim's incident, or of a theft case
// while it was open, are evidence and are kept whatever their age.
const EVIDENCE_MARGIN_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

// Every bike that has positions, read off the index one distinct value at a
// time — SELECT DISTINCT would read every row to find a few hundred bikes.
// Taken from the pings themselves rather than from bikes, so that positions
// left behind by a bike since removed are pruned too.
async function bikeIdsWithPings(db = pgDb) {
  const { rows } = await db.query(`
    WITH RECURSIVE ids AS (
      (SELECT bike_id FROM gps_pings ORDER BY bike_id LIMIT 1)
      UNION ALL
      SELECT (SELECT bike_id FROM gps_pings WHERE bike_id > ids.bike_id ORDER BY bike_id LIMIT 1)
        FROM ids WHERE ids.bike_id IS NOT NULL
    )
    SELECT bike_id FROM ids WHERE bike_id IS NOT NULL`);
  return rows.map((r) => r.bike_id);
}

async function deleteBatch(bikeId, cutoff, batchRows, db = pgDb) {
  const { rowCount } = await db.query(
    `DELETE FROM gps_pings
      WHERE id IN (
        SELECT p.id FROM gps_pings p
         WHERE p.bike_id = $1 AND p.recorded_at < $2
           AND NOT EXISTS (
             SELECT 1 FROM insurance_claims c
              WHERE c.bike_id = p.bike_id
                AND p.recorded_at BETWEEN COALESCE(c.incident_date::timestamptz, c.filed_at) - ($4 || ' days')::interval
                                      AND COALESCE(c.incident_date::timestamptz, c.filed_at) + ($4 || ' days')::interval)
           AND NOT EXISTS (
             SELECT 1 FROM theft_cases t
              WHERE t.bike_id = p.bike_id
                AND p.recorded_at BETWEEN t.opened_at - ($4 || ' days')::interval
                                      AND COALESCE(t.closed_at, NOW()) + ($4 || ' days')::interval)
         LIMIT $3)`,
    [bikeId, cutoff, batchRows, String(EVIDENCE_MARGIN_DAYS)]);
  return rowCount;
}

let running = false;

/**
 * One pruning run. Stops when every bike is done or the time budget is spent,
 * whichever comes first; an unfinished run simply carries on the next night.
 */
async function prunePings({
  retentionDays = PING_RETENTION_DAYS,
  now = new Date(),
  budgetMs = RUN_BUDGET_MS,
  batchRows = BATCH_ROWS,
  pauseMs = PAUSE_BETWEEN_BATCHES_MS,
  db = pgDb,
} = {}) {
  if (!(retentionDays >= MIN_RETENTION_DAYS)) {
    throw new Error(`ping retention of ${retentionDays} days refused — the minimum is ${MIN_RETENTION_DAYS}`);
  }
  if (running) return { skipped: 'already running' };
  running = true;
  const startedAt = Date.now();
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  let deleted = 0;
  let bikesPruned = 0;
  let finished = true;
  try {
    const bikeIds = await bikeIdsWithPings(db);
    for (const bikeId of bikeIds) {
      let fromThisBike = 0;
      for (;;) {
        if (Date.now() - startedAt >= budgetMs) { finished = false; break; }
        const n = await deleteBatch(bikeId, cutoff, batchRows, db);
        fromThisBike += n;
        if (n < batchRows) break;
        if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
      deleted += fromThisBike;
      if (fromThisBike) bikesPruned += 1;
      if (!finished) break;
    }
    return { deleted, bikesPruned, bikesChecked: bikeIds.length, cutoff: cutoff.toISOString(), finished };
  } finally {
    running = false;
  }
}

module.exports = { prunePings, bikeIdsWithPings, MIN_RETENTION_DAYS, EVIDENCE_MARGIN_DAYS };
