# OnFleet Africa — Integration API

Reference for third-party systems integrating with the OnFleet platform (fleet
management, control rooms, monitoring providers).

Base URL: `https://portal.onfleet.africa/api/v1`

---

## 1. Authentication

**Token, not username/password.** Every request carries a bearer API key:

```
Authorization: Bearer onfleet_plat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- Keys are issued by OnFleet and shown **once** at creation — only a SHA-256 hash is stored, so a lost key must be replaced, not recovered.
- Keys can be revoked individually and take effect immediately.
- There is no login, session, or token-refresh step. The key is the credential.

### Key scopes

| Scope | Sees |
|---|---|
| `platform` | Every vehicle, group, rider and alarm across all fleet owners **and** platform-owned stock |
| `organization` | Only the vehicles belonging to one fleet owner |
| `funder` | **Only** the finance of named bike pools — nothing else at all |

A control room monitoring the whole estate needs a **platform** key. Endpoints
marked *platform-only* below return `403` for an organization key.

A **funder** key is deliberately the narrowest thing we issue. It reaches
`/pools`, `/pools/{id}` and `/pools/{id}/payments` for the pools it was issued
against and returns `403 FUNDER_KEY_SCOPE` on every other endpoint, including
ones added after the key was created. It can read nothing about riders: no
name, no phone number, no email appears in any response it can reach. It
cannot write anything.

### Errors

| Status | Meaning |
|---|---|
| `401` | Missing, invalid, or revoked key |
| `403` | Key scope insufficient for this endpoint |
| `400` | Malformed parameter (message explains which) |
| `429` | Rate limited |

**Rate limit:** 300 requests per 15 minutes. A 30-minute sync cycle is well
within this.

---

## 2. Endpoints

### `GET /vehicles` — vehicle sync

One row per vehicle, carrying its group, tracker, last known position, and the
rider currently responsible for it **with their contact details**. This is the
endpoint to poll for a periodic sync; no joining across other endpoints needed.

```json
{
  "count": 2,
  "synced_at": "2026-08-26T10:29:45.346Z",
  "vehicles": [
    {
      "id": 2,
      "registration": "REG46",
      "vin": "VIN46TEST",
      "make": "TestMake",
      "model": "TestModel",
      "year": 2024,
      "color": "Red",
      "engine_cc": 150,
      "status": "active",
      "odometer_km": "0.00",
      "next_service_date": "2026-09-01",
      "insurance_expiry": "2027-01-31",
      "license_disc_expiry": "2027-03-31",
      "created_at": "2026-08-17T09:23:58.910Z",
      "last_known_position": { "lat": -26.2041, "lng": 28.0473, "at": "2026-08-26T10:28:58.479Z" },
      "group": { "id": 1, "name": "Johannesburg Hub", "city": "Johannesburg" },
      "fleet_label": null,
      "owner": { "type": "platform", "id": null, "name": null },
      "tracker": { "imei": "111222333444555", "model": "FMB920" },
      "driver": {
        "id": 2,
        "name": "Test User 48",
        "phone": "+27821234567",
        "email": "rider@example.test",
        "agreement_id": 1,
        "agreement_no": "OF-TEST-47",
        "agreement_status": "active"
      }
    }
  ]
}
```

Notes:
- `driver` is `null` for unallocated stock — the vehicle exists but nobody is currently responsible for it.
- `group` is `null` if the vehicle is not assigned to a hub. `fleet_label` is a free-text tag used by some vehicles instead.
- `owner.type` is `platform` or `fleet_owner`. Organization keys only ever see `fleet_owner` vehicles belonging to them.
- `tracker` is `null` if no GPS device is fitted.

**Vehicle `status` values:** `ready_to_go`, `active`, `stationary`, `repairs`,
`not_available`, `stolen`, `written_off`, `sold`, `paid_off`.

### `GET /groups` — vehicle groups

Groups are hubs (depots/branches). `vehicle_count` is the number of vehicles
currently assigned.

```json
{
  "count": 1,
  "groups": [
    {
      "id": 1,
      "name": "Johannesburg Hub",
      "address": "12 Main Rd",
      "city": "Johannesburg",
      "contact_name": "Hub Manager",
      "contact_phone": "+27115550100",
      "organization_id": 1,
      "organization_name": "Test Org 43",
      "vehicle_count": 1
    }
  ]
}
```

### `GET /event-types` — alarm catalogue

Every alarm identifier the platform can emit, with its severity. Use this to
build your event mapping up front rather than discovering names by observation.

```json
{ "count": 20, "event_types": [ { "type": "panic", "severity": "critical" } ] }
```

### `GET /geofences` — zones *(platform-only)*

Every zone the platform watches, where it is, and which vehicles are inside it
right now. Zone alarms (`geofence_enter`, `geofence_exit`, `danger_zone_enter`,
`danger_zone_exit`, `engine_cut_auto`) refer to a zone by `detail.geofence_id`,
which is the `id` here.

| Parameter | Description |
|---|---|
| `active` | `false` to include zones that have been switched off; omitted, only live zones are returned |

```json
{
  "count": 1,
  "geofences": [
    {
      "id": 4,
      "name": "Cosmo City 1",
      "zone_type": "danger",
      "color": "#E53935",
      "center": { "lat": -26.0359, "lng": 27.932 },
      "radius_m": 620,
      "polygon_coords": null,
      "pinned_vehicle_id": null,
      "active": true,
      "created_at": "2026-08-03T19:52:11.000Z",
      "vehicles_inside": [ { "vehicle_id": 2, "entered_at": "2026-12-08T10:00:00.000Z" } ]
    }
  ]
}
```

A zone is a circle (`center` + `radius_m`) unless `polygon_coords` is set, in
which case it is that outline — an array of `[lat, lng]` points — and `center`
is only its midpoint. `zone_type` is one of `standard`, `safe`, `warning` or
`danger`; a vehicle that stays inside a `danger` zone has its engine cut.
`pinned_vehicle_id` is set when a zone applies to one vehicle only.
`vehicle_id` is the `id` from `GET /vehicles`.

### `GET /alerts` — alarm history *(platform-only)*

Pull alarms that have already been raised. Complements the webhook: use it to
backfill after downtime, or to reconcile what you received against what we sent.

| Parameter | Description |
|---|---|
| `since` | ISO 8601 timestamp; only alarms at or after this time |
| `event_type` | Restrict to one alarm type |
| `limit` | Max rows, default 100, cap 500 |

```json
{
  "count": 1,
  "alerts": [
    {
      "id": 9,
      "event_type": "panic",
      "severity": "critical",
      "occurred_at": "2026-08-26T10:29:23.308Z",
      "acknowledged_at": null,
      "resolved_at": null,
      "vehicle": { "id": 2, "registration": "REG46", "make": "TestMake", "model": "TestModel" },
      "contact": { "phone": "0101411165", "hours": "office" },
      "driver": { "name": "Test User 48", "phone": "0101411165" },
      "detail": { "lat": -26.2041, "lng": 28.0473 }
    }
  ]
}
```

### `GET /pools` — bike pool finance

A pool is a set of bikes financed together — one funder's tranche — and this
is its position: what was advanced, what has come back, what is late and how
late, and what is unlikely to come back at all.

```
GET /api/v1/pools?status=open
```

```json
{
  "count": 1,
  "as_at": "2026-10-05T04:47:07.707Z",
  "pools": [{
    "id": 1,
    "name": "Tranche 1 — Soweto delivery",
    "reference": "SVC-2026-01",
    "funder": "SV Capital",
    "status": "open",
    "advanced_on": "2026-02-01",
    "summary": {
      "bikes": 2,
      "bikes_by_status": { "active": 2 },
      "bikes_earning": 1,

      "capital_advanced": 90000.00,
      "cost_basis": 56000.00,
      "capital_recovery_pct": 5.5,
      "recovered_against_capital": -85053.00,

      "contracted_total": 66300.00,
      "collected_gross": 5100.00,
      "collected_net": 4947.00,
      "processing_fees": 153.00,
      "outstanding": 61200.00,
      "paid_off_pct": 7.7,

      "billed_to_date": 2550.00,
      "collected_against_billed": 0.00,
      "settled_against_billed": 0.00,
      "collection_rate_pct": 0.0,
      "arrears_total": 2550.00,
      "arrears_by_age": {
        "days_1_30": 2550.00, "days_31_60": 0.00,
        "days_61_90": 0.00,   "days_90_plus": 0.00
      },

      "collected_allocated": 0.00,
      "unallocated_cash": 5100.00,
      "capital_at_risk": 0.00,
      "weeks_contracted": 78,
      "weeks_paid": 0,
      "last_payment_at": "2026-09-28T06:00:00.000Z"
    }
  }]
}
```

**Reading these numbers.** Several pairs look redundant and are not.

| Field | Means |
|---|---|
| `capital_advanced` | What the funder wired. Null if it was never recorded. |
| `cost_basis` | What the bikes cost **us**. Differs from the above by deposits, delivery and PDI — a funder reconciling their own books wants `capital_advanced`. |
| `collected_gross` | What riders paid. |
| `collected_net` | What landed in the bank after the payment processor's fee. **Reconcile bank statements against this one.** |
| `contracted_total` | The sum of every live agreement on these bikes. Not a forecast — what riders are contractually committed to. |
| `billed_to_date` | Of that, how much has actually fallen due. Waived weeks are excluded. |
| `settled_against_billed` | Weeks that have fallen due and were cleared by an administrator **without a payment** — a free week, a previous rider's arrears, a payment already counted elsewhere. Never included in `collected_*`. `billed_to_date = collected_against_billed + settled_against_billed + arrears_total`. Zero unless the operator has settled a week. |
| `collection_rate_pct` | `collected_against_billed ÷ billed_to_date`. Performance against what was owed, not against the whole contract. Settled weeks are not collections. |
| `collected_allocated` | Cash applied to a specific week of a rider's schedule. |
| `unallocated_cash` | `collected_gross − collected_allocated`. See the warning below. |
| `capital_at_risk` | Outstanding on bikes that are stolen or written off. Not money that is merely late. |

> **`unallocated_cash` above zero.** A pool can truthfully report money
> collected and a collection rate of zero at the same time: a payment is cash
> that arrived, an allocation is that cash applied to a week. A rider paying
> four weeks ahead puts this legitimately above zero. A large or growing
> figure means receipts are not being reconciled and the collection rate is
> understating the pool. If the two disagree, `collected_gross` is the cash.

### `GET /pools/{id}` — one pool, with its bikes

Same `summary`, plus a `bikes` array carrying the same fields per vehicle:
registration, VIN, status, cost basis, current agreement number, contracted
total, collected, outstanding, arrears and weeks paid.

**Every total equals the sum of the rows beneath it.** This is a property the
test suite enforces, so the breakdown can be used to explain the headline.

A pool this key may not read returns `404`, not `403` — the distinction would
otherwise let you discover which other tranches exist by walking the ids.

### `GET /pools/{id}/payments` — transaction feed

One row per successful payment, for reconciling against a bank statement.

```
GET /api/v1/pools/1/payments?since=2026-09-01T00:00:00Z&limit=500
```

```json
{
  "count": 1,
  "payments": [{
    "id": 4821,
    "paid_at": "2026-09-28T06:00:00.000Z",
    "amount_gross": 850.00,
    "processing_fee": 25.50,
    "amount_net": 824.50,
    "method": "paystack",
    "reference": "DEV-P1",
    "provider_reference": "ps_8f2a...",
    "vehicle": { "id": 1, "registration": "REG45" },
    "agreement_no": "OF-2026-548317",
    "week_number": 12,
    "week_due_date": "2026-09-28"
  }]
}
```

`since` makes it incremental: a nightly job asks for everything after its last
successful run rather than re-pulling the pool's history. An unparseable
`since` is a `400` rather than a silent full dump. `limit` defaults to 500 and
caps at 2000.

No rider appears on these rows. A funder is owed an account of the money, not
of the people.

### Also available

`GET /bikes`, `GET /agreements`, `GET /riders` — earlier, narrower endpoints
retained for existing integrations. `/vehicles` supersedes `/bikes`.

---

## 3. Webhooks — alarm push

The platform POSTs every tracking alarm to your endpoint as it occurs.

### Registration

OnFleet registers your endpoint and returns a **signing secret**, shown once.
Requirements:

- **HTTPS only.** Payloads carry rider names and phone numbers.
- Respond **2xx** promptly. Anything else is treated as a failure and retried.
- By default you receive **all** event types; a subset can be pinned on request. Leaving it open means alarm types added later reach you automatically.

### Request

```
POST https://your-system.example/webhooks/onfleet
Content-Type: application/json
User-Agent: OnFleet-Webhooks/1
X-OnFleet-Event: panic
X-OnFleet-Event-Id: alert-9
X-OnFleet-Delivery: 42
X-OnFleet-Signature: sha256=<hmac>
```

```json
{
  "event_id": "alert-9",
  "event_type": "panic",
  "severity": "critical",
  "occurred_at": "2026-08-26T10:29:23.308Z",
  "sent_at": "2026-08-26T10:29:23.316Z",
  "vehicle": {
    "id": 2,
    "registration": "REG46",
    "make": "TestMake",
    "model": "TestModel",
    "group": { "id": 1, "name": "Johannesburg Hub" },
    "last_known_position": { "lat": -26.2041, "lng": 28.0473, "at": "2026-08-26T10:28:58.479Z" }
  },
  "contact": { "phone": "0101411165", "hours": "office" },
  "driver": { "id": 2, "name": "Test User 48", "phone": "0101411165", "agreement_no": "OF-TEST-47" },
  "detail": { "lat": -26.2041, "lng": 28.0473 }
}
```

`detail` varies by event type — it carries the specifics of that alarm (speed
and limit for `speeding`, zone name for geofence events, battery millivolts for
`low_battery`, risk score and reasons for `theft_risk`, and so on).

An alarm about a zone also says where the zone is, so it can be drawn without
a second request. The same `zone` block appears in `GET /alerts`:

```json
"detail": {
  "geofence_id": 4,
  "geofence_name": "Cosmo City 1",
  "zone_type": "danger",
  "lat": -26.0361, "lng": 27.9318,
  "metres_inside": 112,
  "zone": { "center": { "lat": -26.0359, "lng": 27.932 }, "radius_m": 620, "polygon_coords": null }
}
```

`zone` is omitted if the zone has since been deleted.

### Verifying the signature

HMAC-SHA256 over the **exact raw request body**, keyed on your signing secret,
hex-encoded, prefixed `sha256=`. Compute it on the raw bytes before any JSON
parsing or re-serialisation.

```js
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-onfleet-signature']));
```

```python
expected = 'sha256=' + hmac.new(SECRET.encode(), raw_body, hashlib.sha256).hexdigest()
valid = hmac.compare_digest(expected, request.headers['X-OnFleet-Signature'])
```

Reject any request that fails verification.

### Retries and idempotency

- Failed deliveries retry with backoff at roughly **1m, 5m, 15m, 1h, 6h** — six attempts over about six hours. An endpoint offline for a few hours receives the backlog once it returns.
- **`event_id` is stable across retries.** Deduplicate on it; the same alarm is never queued twice for the same endpoint, but a retry may arrive after your system already processed an earlier attempt whose response was lost.
- Request timeout is 10 seconds. Acknowledge quickly and process asynchronously.

### Test events

OnFleet can send a specimen event on demand so you can validate reachability and
your signature check before a real alarm occurs. It is identical in shape but
carries `"event_type": "test"` and `registration: "TEST-123"` — ignore or
discard these in production handling.

---

## 3b. Webhooks — pool finance push

A **funder** endpoint receives pool finance as it happens, so SV Capital's
platform does not have to poll. Registered per pool, signed the same way as
alarm webhooks, and retried on the same schedule.

**It never receives an alarm.** Alarm payloads carry a rider's name and phone
number; a funder endpoint is outside the company. The two feeds are separate
scopes and a test enforces that removing the separation fails the build.

### Events

| Event | Kind | When |
|---|---|---|
| `pool.payment_received` | delta | A rider on a pooled bike paid, within about a minute |
| `pool.composition_changed` | delta | Bikes moved into or out of the tranche, immediately |
| `pool.daily_summary` | position | 06:00 SAST daily — the whole `summary` block from `GET /pools/{id}` |

**Deltas do not carry the position, and the position does not carry deltas.**
Putting a freshly computed summary on every payment would mean two events
arriving a second apart disagreeing about the same pool. To get the position
after a payment, read `GET /pools/{id}`, or wait for the morning summary.

```json
{
  "event_id": "pool-payment-9",
  "event_type": "pool.payment_received",
  "occurred_at": "2026-10-05T05:49:40.763Z",
  "sent_at": "2026-10-05T05:49:49.784Z",
  "pool": { "id": 2, "name": "Tranche 1 — Soweto delivery", "reference": "SVC-2026-01", "funder": "SV Capital" },
  "payment": {
    "id": 9, "paid_at": "2026-10-05T05:49:40.763Z",
    "amount_gross": 850.00, "processing_fee": 25.50, "amount_net": 824.50,
    "method": "paystack", "reference": "HOOK-TEST-1", "provider_reference": null
  },
  "vehicle": { "id": 1, "registration": "REG45" },
  "agreement_no": "OF-2026-548317",
  "week_number": 12,
  "week_due_date": "2026-09-28"
}
```

### What is *not* pushed

There is no per-event push for a bike being stolen or written off, or an
agreement defaulting. Those move `capital_at_risk`, `arrears_total` and
`collection_rate_pct` in the **next morning's** `pool.daily_summary`, which is
how a funder learns about them — up to 24 hours later.

If that latency matters for a specific event, say so and it can be added; it
needs change detection on bike and agreement status, which the schema does not
currently support cleanly. Anything needing a response within the hour should
reach a person, not a webhook.

### Delivery is at-least-once

Verify the signature exactly as for alarm webhooks (§3), then **dedupe on
`event_id`**, which is also sent as `X-OnFleet-Event-Id`.

A duplicate is not hypothetical. The payload is POSTed and the result recorded
as two steps; a container restarting between them re-sends on the next sweep.
Observed in testing: the same `pool-payment-9` was delivered twice after a
process was killed mid-flight, and a receiver keying on `event_id` treats the
second as a no-op.

- `pool-payment-{payment_id}` — one per payment, forever
- `pool-summary-{pool_id}-{YYYY-MM-DD}` — one per pool per day
- `pool-composition-{pool_id}-{epoch_ms}` — one per move

Payments are swept on a rolling 7-day window rather than fired at the moment
of insert, because a payment can become successful through several paths and
some settle hours after they were created. An endpoint never receives anything
that happened before it was registered, so adding a URL does not replay
history you have already reconciled.

### Registering one

Admin → **Bike pools** → *Push updates*, or:

```
POST /api/admin/integrations/webhooks
{ "name": "SV Capital", "url": "https://...", "scope": "funder", "pool_ids": [2] }
```

HTTPS only. The signing secret is shown once. Omitting `event_types` sends
every pool event, including ones added later; pin the list to opt out of that.

---

## 4. Alarm reference

| Event type | Severity | Meaning |
|---|---|---|
| `panic` | critical | Panic/SOS button pressed |
| `tamper` | critical | GPS unit tampered with |
| `power_disconnect` | critical | External power disconnected |
| `movement` | critical | Movement with ignition off |
| `theft_risk` | critical | Behavioural anomaly score breach |
| `night_movement` | critical | Movement 00:00–04:00 |
| `towing` | critical | Sustained movement, ignition off |
| `engine_cut_auto` | critical | Engine cut automatically on no-go zone entry |
| `speeding` | high | Over the configured speed limit |
| `harsh_brake` | high | Harsh braking |
| `geofence_exit` | high | Left a geofence |
| `harsh_accel` | medium | Harsh acceleration |
| `harsh_cornering` | medium | Harsh cornering |
| `geofence_enter` | medium | Entered a geofence |
| `low_battery` | medium | Tracker battery low |
| `long_trip` | medium | Trip exceeding 4 hours |
| `battery_declining` | medium | Tracker battery degrading over days |
| `idle` | low | Extended idle |
| `device_offline` | low | Tracker stopped reporting |
| `bike_dormant` | low | No trips for several days |

Severities are advisory: they reflect how OnFleet triages internally and are
provided so an integrator can prioritise without hard-coding a list.

---

## 5. Suggested integration shape

1. **Initial load** — `GET /vehicles` and `GET /groups`; store vehicles by `id` (stable) and keep `registration` for display.
2. **Periodic sync** — repeat `GET /vehicles` on your normal cycle (30 minutes is fine). Treat it as the full current state: vehicles absent from the response are no longer in scope, `driver` changes as bikes are reallocated.
3. **Alarms** — receive by webhook. Verify the signature, dedupe on `event_id`, act on `event_type` + `severity`, and call `contact.phone` — OnFleet's office line (010 141 1165) for alarms raised Monday to Friday 08:00–17:00 Johannesburg time, and the after-hours line (081 539 5612) at all other times, including South African public holidays. `driver.phone` carries the same number; `contact` is present even when no rider is assigned.
4. **Recovery** — after any downtime, `GET /alerts?since=<last event you processed>` to close the gap. Retries also cover this, but the pull is authoritative.
