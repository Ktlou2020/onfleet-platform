'use strict';

const pgDb = require('../pgDb');

// Where a zone is, in the one shape it takes wherever it leaves the platform:
// the geofence list, a pulled alert and a pushed one. An alert used to carry
// only the zone's id and name, so a control room was told a bike had entered
// "Cosmo City 1" and had no way to draw it.
function zoneShape(geofence) {
  return {
    center: { lat: geofence.lat, lng: geofence.lng },
    radius_m: geofence.radius_m,
    polygon_coords: geofence.polygon_coords || null,
  };
}

// Adds `zone` to every alert detail that names a geofence — one query for the
// lot. A detail whose zone has since been deleted is returned as it was.
async function attachZones(details, db = pgDb) {
  const ids = [...new Set(details.map((d) => Number(d?.geofence_id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return details;
  const { rows } = await db.query(
    'SELECT id, lat, lng, radius_m, polygon_coords FROM geofences WHERE id = ANY($1)', [ids]);
  const zones = new Map(rows.map((g) => [g.id, zoneShape(g)]));
  return details.map((d) => (zones.has(Number(d?.geofence_id)) ? { ...d, zone: zones.get(Number(d.geofence_id)) } : d));
}

module.exports = { zoneShape, attachZones };
