import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { pgDb, resetAllPgTables, createPgUser, createPgBike } from './helpers/testPgDb.js';

const { prunePings, bikeIdsWithPings } = createRequire(import.meta.url)('../src/services/pingRetention.js');

const NOW = new Date('2026-12-08T12:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

async function ping(bikeId, recordedAt) {
  await pgDb.query(
    `INSERT INTO gps_pings (bike_id, lat, lng, speed_kmh, recorded_at) VALUES ($1, -26.2, 28.0, 0, $2)`,
    [bikeId, recordedAt]);
}

async function agesKept(bikeId) {
  const { rows } = await pgDb.query(
    `SELECT recorded_at FROM gps_pings WHERE bike_id = $1 ORDER BY recorded_at DESC`, [bikeId]);
  return rows.map((r) => Math.round((NOW.getTime() - new Date(r.recorded_at).getTime()) / 86_400_000));
}

const run = (opts = {}) => prunePings({ now: NOW, pauseMs: 0, ...opts });

// Positions are kept for ninety days. Past that they are deleted, except where
// they are the record of something that went wrong.
describe.skipIf(!process.env.DATABASE_URL)('pruning old positions', () => {
  let bike;

  beforeEach(async () => {
    await resetAllPgTables();
    bike = await createPgBike();
  });

  it('deletes positions older than ninety days and keeps the rest', async () => {
    for (const age of [1, 30, 89, 91, 120, 300]) await ping(bike.id, daysAgo(age));

    const result = await run();
    expect(result).toMatchObject({ deleted: 3, bikesPruned: 1, bikesChecked: 1, finished: true });
    expect(await agesKept(bike.id)).toEqual([1, 30, 89]);
  });

  it('works through a backlog larger than one batch', async () => {
    for (let i = 0; i < 12; i += 1) await ping(bike.id, daysAgo(100 + i));
    await ping(bike.id, daysAgo(5));

    const result = await run({ batchRows: 5 });
    expect(result.deleted).toBe(12);
    expect(await agesKept(bike.id)).toEqual([5]);
  });

  it('prunes every bike, including one that no longer exists', async () => {
    const other = await createPgBike();
    const removedBikeId = 987654; // gps_pings has no foreign key onto bikes
    for (const id of [bike.id, other.id, removedBikeId]) {
      await ping(id, daysAgo(200));
      await ping(id, daysAgo(2));
    }

    expect((await bikeIdsWithPings()).sort((a, b) => a - b)).toEqual([bike.id, other.id, removedBikeId].sort((a, b) => a - b));
    const result = await run();
    expect(result).toMatchObject({ deleted: 3, bikesPruned: 3, bikesChecked: 3 });
    for (const id of [bike.id, other.id, removedBikeId]) expect(await agesKept(id)).toEqual([2]);
  });

  it('keeps the week either side of an insurance claim\'s incident', async () => {
    const admin = (await createPgUser({ role: 'superadmin' })).user;
    await pgDb.query(
      `INSERT INTO insurance_claims (bike_id, claim_type, description, incident_date, filed_by)
       VALUES ($1, 'accident', 'Rear-ended at a junction', $2, $3)`,
      [bike.id, daysAgo(200).slice(0, 10), admin.id]);
    for (const age of [190, 196, 204, 210, 230]) await ping(bike.id, daysAgo(age));

    await run();
    // 196 and 204 fall inside the seven days around day 200; the others do not.
    expect(await agesKept(bike.id)).toEqual([196, 204]);
  });

  it('keeps everything from a week before a theft case that is still open', async () => {
    await pgDb.query(`INSERT INTO theft_cases (bike_id, status, opened_at) VALUES ($1, 'with_police', $2)`, [bike.id, daysAgo(150)]);
    for (const age of [95, 120, 150, 156, 160]) await ping(bike.id, daysAgo(age));

    await run();
    expect(await agesKept(bike.id)).toEqual([95, 120, 150, 156]);
  });

  it('keeps a closed theft case\'s positions only for the time it was open', async () => {
    await pgDb.query(
      `INSERT INTO theft_cases (bike_id, status, opened_at, closed_at) VALUES ($1, 'recovered', $2, $3)`,
      [bike.id, daysAgo(150), daysAgo(140)]);
    for (const age of [100, 132, 135, 145, 156, 160]) await ping(bike.id, daysAgo(age));

    await run();
    expect(await agesKept(bike.id)).toEqual([135, 145, 156]);
  });

  it('stops when its time is up and says it has not finished', async () => {
    await ping(bike.id, daysAgo(200));
    const result = await run({ budgetMs: 0 });
    expect(result).toMatchObject({ deleted: 0, finished: false });
    expect(await agesKept(bike.id)).toEqual([200]);
  });

  it('refuses a retention period short enough to be a mistake', async () => {
    await ping(bike.id, daysAgo(20));
    await expect(run({ retentionDays: 7 })).rejects.toThrow(/refused/);
    await expect(run({ retentionDays: undefined, now: NOW })).resolves.toMatchObject({ deleted: 0 });
    expect(await agesKept(bike.id)).toEqual([20]);
  });

  it('does nothing when there are no positions at all', async () => {
    expect(await run()).toMatchObject({ deleted: 0, bikesChecked: 0, finished: true });
  });
});
