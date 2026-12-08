import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { MapContainer, TileLayer, Marker, Popup, Polyline, Circle, Polygon, CircleMarker, useMap, useMapEvents } from 'react-leaflet';
import { MAP_TILES } from '../../utils/mapTiles';
import { useIsMobile, useFitHeight, SHEET_HEIGHTS, SHEET_HALF_SHARE } from '../../utils/mobileMap';
import SheetHandle, { sheetStyle } from '../../components/SheetHandle';
import MarkerClusterGroup from 'react-leaflet-cluster';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import {
  Wifi, WifiOff, Zap, ZapOff, Radio, Info, RefreshCw, Plus, Trash2, CheckCircle, Clock, XCircle,
  AlertCircle, X, Search, Layers, Maximize2, Navigation, Gauge, Mountain, MapPin, Activity,
  Shield, Bell, Route, BellOff, Pencil, Settings, Mail, Moon, Battery, BatteryLow, BatteryMedium,
  BatteryFull, Satellite, Play, Pause, SkipBack, LayoutDashboard, List as ListIcon,
  Map as MapIcon, Eye, RotateCcw,
} from 'lucide-react';
import api from '../../api';
import toast from 'react-hot-toast';
import { Modal, ConfirmModal } from '../../components/ui';
import DevicePicker from '../../components/DevicePicker';
import { ALERT_LABELS, ALERT_COLORS, ALERT_SEVERITY, ALERT_FILTER_GROUPS, CRITICAL_ALERT_TYPES } from '../../lib/alertMeta';
import {
  SAST, fmtSASTtime, fmtSAST, fmtSASTshort, todayInSAST,
  parseIo, battPct, extBattPct, DeviceBatteryIcon, DeviceSignalIcon, SEVERITY_RANK, computeDeviceHealth, healthReasonText } from '../../lib/trackingHelpers';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: new URL('leaflet/dist/images/marker-icon-2x.png', import.meta.url).href,
  iconUrl: new URL('leaflet/dist/images/marker-icon.png', import.meta.url).href,
  shadowUrl: new URL('leaflet/dist/images/marker-shadow.png', import.meta.url).href,
});

let _pulseCSSInjected = false;
function ensurePulseCSS() {
  if (_pulseCSSInjected) return;
  _pulseCSSInjected = true;
  const s = document.createElement('style');
  s.textContent = `@keyframes gps-pulse{0%{transform:translate(-50%,-50%) scale(.5);opacity:.8}100%{transform:translate(-50%,-50%) scale(2.8);opacity:0}}.gps-pulse-ring{position:absolute;top:50%;left:50%;width:14px;height:14px;border-radius:50%;animation:gps-pulse 1.8s ease-out infinite;}`;
  document.head.appendChild(s);
}

function makeIcon(color, pulse = false, riskLevel = null) {
  ensurePulseCSS();
  const ring = pulse ? `<div class="gps-pulse-ring" style="background:${color};"></div>` : '';
  const riskRing = riskLevel === 'critical'
    ? '<div style="position:absolute;inset:-5px;border-radius:50%;border:2px solid #dc2626;box-shadow:0 0 0 2px rgba(220,38,38,.25);"></div>'
    : riskLevel === 'elevated'
      ? '<div style="position:absolute;inset:-5px;border-radius:50%;border:2px solid #f59e0b;"></div>'
      : '';
  return L.divIcon({
    className: '',
    html: `<div style="position:relative;width:14px;height:14px;">${riskRing}${ring}<div style="position:absolute;inset:0;border-radius:50%;background:${color};border:2px solid rgba(255,255,255,.9);box-shadow:0 1px 6px rgba(0,0,0,.55);"></div></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

function makeReplayMarkerIcon(color) {
  return L.divIcon({
    className: '',
    html: `<div style="width:22px;height:22px;border-radius:50%;background:${color};border:3px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,.65);"></div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

function fmtReplayTime(ms) {
  if (!ms || ms < 0) return '0:00';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function speedColor(kmh) {
  const s = Number(kmh) || 0;
  if (s < 5)  return '#94a3b8';
  if (s < 30) return '#22c55e';
  if (s < 70) return '#f97316';
  return '#ef4444';
}

// A device counts as "active" the moment its IMEI holds a TCP connection,
// however old its last position fix is — so a tracker that stays connected but
// stops sending fixes would otherwise keep rendering whatever speed and
// ignition it last reported, and a bike parked months ago still reads as
// driving. Motion is only shown when the fix behind it is recent enough to
// still describe the present.
const POSITION_FRESH_MS = 15 * 60 * 1000;

export function positionIsFresh(d) {
  const at = d?.last_location_at;
  if (!at) return false;
  const age = Date.now() - new Date(at).getTime();
  return Number.isFinite(age) && age >= 0 && age < POSITION_FRESH_MS;
}

const fmtBacklogDay = (d) => d
  ? new Date(d).toLocaleDateString('en-ZA', { ...SAST, day: 'numeric', month: 'short' })
  : '';

// Why a connected tracker has no current position.
//
// Three different situations used to share the words "no fix", and they want
// opposite things from whoever reads them:
//
//   catching up   the tracker is talking, and sending positions, but every
//                 one is months old. It ran without a server, buffered to its
//                 own memory and is now replaying oldest-first. Nothing is
//                 broken and nothing will improve by waiting a few minutes —
//                 Pillion had one that would have taken three weeks. Clear
//                 the backlog from Controls.
//   no satellite  the tracker has never reported a position at all. It has
//                 GSM but no GNSS lock. Somebody has to go and look at the
//                 antenna.
//   no fix        it has reported positions before, just not in the last
//                 quarter of an hour. Usually a parked bike with its GNSS
//                 asleep, and usually nothing at all.
//
// The first two read as "the tracker is broken" when they are labelled the
// same, and only one of them is.
export function noFixState(d) {
  const seen = d?.backlog_seen_at;
  if (seen) {
    // Same window a position has to fall inside to count as current. A
    // too-old record arriving within it means the replay is happening now.
    const age = Date.now() - new Date(seen).getTime();
    if (Number.isFinite(age) && age >= 0 && age < POSITION_FRESH_MS) {
      const reached = fmtBacklogDay(d.backlog_until);
      return {
        id: 'catching_up',
        label: reached ? `catching up · ${reached}` : 'catching up',
        color: '#6366f1',
        title: `Replaying stored records${reached ? `, and has reached ${reached}` : ''}. This tracker recorded positions while it had no server and is uploading them oldest-first; it has no live position until it catches up, which can take weeks. Clear the device backlog from Controls to stop it, or use Request current position for a fix right now.`,
      };
    }
  }
  if (!d?.last_location_at) {
    return {
      id: 'no_satellite',
      label: 'no satellite fix',
      color: '#f97316',
      title: 'Connected over the mobile network, but this tracker has never reported a position — it has not achieved a satellite lock. Check the GPS antenna and where the bike is parked.',
    };
  }
  return {
    id: 'stale',
    label: 'no fix',
    color: 'var(--muted)',
    title: 'Connected, but no position fix in the last 15 minutes — speed and ignition below are the last values reported, not current. Normal for a parked bike with its GPS asleep.',
  };
}

function deviceIcon(d) {
  const status = d.device_status || (d.connected ? 'active' : 'offline');
  const riskLevel = (d.risk_level === 'critical' || d.risk_level === 'elevated') ? d.risk_level : null;
  if (status === 'offline') return makeIcon('#94a3b8', false, riskLevel);
  if (status === 'sleeping') return makeIcon('#6366f1', false, riskLevel); // indigo — sleeping
  if (!positionIsFresh(d)) return makeIcon('#f97316', false, riskLevel); // connected, but no current fix
  const moving = (Number(d.speed_kmh) || 0) > 5;
  return d.ignition ? makeIcon('#22c55e', moving, riskLevel) : makeIcon('#f97316', false, riskLevel);
}

function DeviceStatusIcon({ status, size = 12 }) {
  if (status === 'sleeping') return <Moon size={size} color="#6366f1" />;
  if (status === 'active')   return <Wifi size={size} color="#22c55e" />;
  return <WifiOff size={size} color="#94a3b8" />;
}

// bottomInset: share of the map covered from below (the phone's detail sheet).
// The bike is centred in the part still visible instead of behind the sheet.
function FlyTo({ position, bottomInset = 0 }) {
  const map = useMap();
  useEffect(() => {
    if (!position) return;
    if (!bottomInset) { map.flyTo(position, 15, { duration: 1.2 }); return; }
    const shift = (map.getSize().y * bottomInset) / 2;
    const target = map.unproject(map.project(position, 15).add([0, shift]), 15);
    map.flyTo(target, 15, { duration: 1.2 });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [position, map]);
  return null;
}

function FitBounds({ trigger, positions }) {
  const map = useMap();
  const posRef = useRef(positions);
  posRef.current = positions;
  useEffect(() => {
    if (!trigger || !posRef.current.length) return;
    map.fitBounds(L.latLngBounds(posRef.current), { padding: [50, 50], maxZoom: 14 });
  }, [trigger, map]);
  return null;
}

function MapClickHandler({ onMapClick }) {
  useMapEvents({ click: (e) => onMapClick(e.latlng) });
  return null;
}

function PolygonDrawer({ onAddPoint, onFinish }) {
  useMapEvents({
    click(e) { onAddPoint([e.latlng.lat, e.latlng.lng]); },
    dblclick(e) { e.originalEvent.preventDefault(); onFinish(); },
  });
  return null;
}

function ReplayCamera({ position, follow, active }) {
  const map = useMap();
  const prevPos = useRef(null);
  useEffect(() => {
    if (!active || !follow || !position) return;
    if (!prevPos.current) map.setView(position, Math.max(map.getZoom(), 15), { animate: false });
    else map.panTo(position, { animate: true, duration: 0.4, easeLinearity: 1 });
    prevPos.current = position;
  }, [position, follow, active, map]);
  useEffect(() => { if (!active) prevPos.current = null; }, [active]);
  return null;
}

function SpeedTrail({ positions }) {
  if (positions.length < 2) return null;
  const segments = [];
  let color = speedColor(positions[0].speed_kmh);
  let seg = [[positions[0].lat, positions[0].lng]];
  for (let i = 1; i < positions.length; i++) {
    const c = speedColor(positions[i].speed_kmh);
    seg.push([positions[i].lat, positions[i].lng]);
    if (c !== color) {
      if (seg.length > 1) segments.push({ pts: seg, color });
      color = c;
      seg = [[positions[i].lat, positions[i].lng]];
    }
  }
  if (seg.length > 1) segments.push({ pts: seg, color });
  return <>{segments.map((s, i) => <Polyline key={i} positions={s.pts} color={s.color} weight={3} opacity={0.85} />)}</>;
}

const TILES = MAP_TILES;

const TRAIL_RANGES = [
  { id: '1h',  label: '1 h',   hours: 1 },
  { id: '6h',  label: '6 h',   hours: 6 },
  { id: '24h', label: '24 h',  hours: 24 },
  { id: '7d',  label: '7 d',   hours: 168 },
];

const ENGINE_CMDS = [
  { id: 'cut_engine',     label: 'Cut engine',     desc: 'Disable ignition',   icon: ZapOff, danger: true },
  { id: 'restore_engine', label: 'Restore engine', desc: 'Re-enable ignition', icon: Zap,   danger: false },
];
const DIAG_CMDS = [
  { id: 'get_status',   label: 'Status',      icon: Info },
  { id: 'get_info',     label: 'Device info', icon: Info },
  { id: 'get_ver',      label: 'Firmware',    icon: Info },
  { id: 'fota_connect', label: 'FOTA update', icon: Radio },
];

// What the fleet's own routes implement, mirroring FLEET_TRACKING_PRESETS in
// backend/src/routes/fleet.js. A list rather than something derived from the
// tier, because this is not a question of what a fleet pays for: reading a
// firmware version and pushing a firmware update are maintenance of the
// operator's hardware and are not offered at any price.
const FLEET_COMMANDS = new Set(['cut_engine', 'restore_engine', 'get_info', 'get_status', 'get_gps']);
const MODELS = [
  { value: 'FMB920', label: 'FMB920 — standard GPS tracker' },
  { value: 'FMB965', label: 'FMB965 — advanced tracker (LTE)' },
  { value: 'FMC920', label: 'FMC920 — compact 4G tracker' },
  { value: 'other',  label: 'Other model' },
];
const STATUS_ICON = {
  pending:   <Clock size={12} style={{ color: '#f97316' }} />,
  sent:      <Clock size={12} style={{ color: '#4FA8E0' }} />,
  delivered: <CheckCircle size={12} style={{ color: '#22c55e' }} />,
  failed:    <XCircle size={12} style={{ color: '#ef4444' }} />,
  expired:   <Clock size={12} style={{ color: 'var(--muted)' }} />,
};

function playAlertBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.18, 0.36].forEach(t => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.type = 'square';
      osc.frequency.setValueAtTime(880, ctx.currentTime + t);
      gain.gain.setValueAtTime(0.22, ctx.currentTime + t);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.14);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + 0.14);
    });
  } catch { /* AudioContext may be blocked before user gesture */ }
}

const EMPTY_FORM = { imei: '', model: 'FMB920', bike_id: '', label: '' };
const EMPTY_GEO  = { name: '', lat: '', lng: '', radius_m: 500, bike_id: '', polygon_coords: null, zone_type: 'standard' };

const ZONE_TYPES = [
  { value: 'standard', label: 'Standard',  badge: 'ZONE',    color: '#1E88D1', bg: 'rgba(30,136,209,.12)' },
  { value: 'safe',     label: 'Safe Zone', badge: 'SAFE',    color: '#16A34A', bg: 'rgba(22,163,74,.12)'  },
  { value: 'warning',  label: 'Caution',   badge: 'CAUTION', color: '#D97706', bg: 'rgba(217,119,6,.12)'  },
  { value: 'danger',   label: 'No-Go',     badge: 'NO-GO',   color: '#E53935', bg: 'rgba(229,57,53,.12)'  },
];
const ZONE_COLOR = Object.fromEntries(ZONE_TYPES.map(z => [z.value, z.color]));

function BikeCombobox({ bikes, value, onChange }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    const close = (e) => { if (containerRef.current && !containerRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const selected = value ? bikes.find(b => String(b.id) === String(value)) : null;
  const inputDisplay = open ? query : (selected ? `${selected.registration} — ${selected.make} ${selected.model}` : '');

  const filtered = bikes.filter(b => {
    if (!query) return true;
    const q = query.toLowerCase();
    return [b.registration, b.make, b.model, b.owner?.name]
      .some(v => v && String(v).toLowerCase().includes(q));
  }).slice(0, 80);

  return (
    <div ref={containerRef} style={{ position: 'relative' }}>
      <input
        className="input"
        placeholder="Search by registration, make or model…"
        value={inputDisplay}
        onChange={e => { setQuery(e.target.value); setOpen(true); }}
        onFocus={() => { setQuery(''); setOpen(true); }}
        onKeyDown={e => { if (e.key === 'Escape') setOpen(false); }}
        autoComplete="off"
      />
      {open && (
        <div style={{ position: 'absolute', zIndex: 9999, top: '100%', left: 0, right: 0, marginTop: 2, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6, maxHeight: 220, overflowY: 'auto', boxShadow: '0 4px 16px rgba(0,0,0,.18)' }}>
          <div
            onMouseDown={e => { e.preventDefault(); onChange(null); setQuery(''); setOpen(false); }}
            style={{ padding: '8px 12px', cursor: 'pointer', fontSize: 12, color: 'var(--muted)', borderBottom: '1px solid var(--border)', fontStyle: 'italic' }}
          >— Not assigned —</div>
          {filtered.length === 0
            ? <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--muted)' }}>No bikes match "{query}"</div>
            : filtered.map(b => (
              <div
                key={b.id}
                onMouseDown={e => { e.preventDefault(); onChange(b.id); setQuery(''); setOpen(false); }}
                style={{
                  padding: '8px 12px', cursor: 'pointer', fontSize: 13,
                  background: String(value) === String(b.id) ? 'var(--primary)' : 'transparent',
                  color: String(value) === String(b.id) ? '#fff' : 'var(--text)',
                }}
              >
                <div>
                  <strong>{b.registration}</strong>
                  <span style={{ opacity: .7, marginLeft: 6 }}>{b.make} {b.model}</span>
                </div>
                {/* Whose bike it is, and whether it already has a tracker.
                    Without the owner, two customers' registrations look the
                    same; without the tracker, you find out by 409 after
                    typing an IMEI. */}
                <div style={{ fontSize: 11, opacity: .65, marginTop: 1 }}>
                  {b.owner?.name || 'Platform stock'}
                  {b.tracker && ` · already fitted with ${b.tracker.imei}`}
                </div>
              </div>
            ))
          }
        </div>
      )}
    </div>
  );
}

async function reverseGeocode(lat, lng) {
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`, { headers: { 'Accept-Language': 'en' } });
    const j = await r.json();
    return j.display_name?.split(',').slice(0, 3).join(', ') || null;
  } catch { return null; }
}

function fmtDuration(sec) {
  if (!sec) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m} min`;
}

// Must match ESCALATION_DELAY_MS/CRITICAL_TYPES in backend/src/services/alertEscalationService.js.
// Computes eligibility from the alert itself rather than trusting a caller-supplied
// isCritical, since theft_risk criticality is payload-based (level==='critical'),
// not type-based, and not every call site parses payload the same way.
const ESCALATION_DELAY_MS = 15 * 60_000;
function escalationCountdownMs(a, now) {
  if (a.acknowledged_at || a.resolved_at || a.escalated_at) return null;
  if (!CRITICAL_ALERT_TYPES.has(a.alert_type)) return null;
  if (a.alert_type === 'theft_risk') {
    let payload = {};
    try { payload = JSON.parse(a.payload || '{}'); } catch { /* skip */ }
    if (payload.level !== 'critical') return null;
  }
  return new Date(a.created_at).getTime() + ESCALATION_DELAY_MS - now;
}
function EscalationCountdownBadge({ alert, now, size = 9 }) {
  const msLeft = escalationCountdownMs(alert, now);
  if (msLeft == null) return null;
  return msLeft > 0
    ? <span title="Re-notifies the assigned recipients if still unacknowledged" style={{ fontSize: size, fontWeight: 700, color: '#b45309', border: '1px solid #b45309', padding: '0 4px', borderRadius: 4 }}>Escalates in {Math.max(1, Math.ceil(msLeft / 60_000))}m</span>
    : <span title="Past the escalation threshold — re-notification is due" style={{ fontSize: size, fontWeight: 700, color: '#fff', background: '#b45309', padding: '0 4px', borderRadius: 4, opacity: .75 }}>Escalating…</span>;
}
const fmtPingDate = (dateStr) => {
  const today = todayInSAST();
  if (dateStr === today) return 'Today';
  const d = new Date(dateStr + 'T12:00:00+02:00');
  return d.toLocaleDateString('en-ZA', { ...SAST, weekday: 'short', day: 'numeric', month: 'short' });
};

// The API client has no timeout of its own, so a command request that never
// came back left every control disabled until the page was reloaded.
const COMMAND_TIMEOUT_MS = 20_000;
// How long "Request current position" waits for the tracker's answer.
const POSITION_WAIT_MS = 60_000;

// ── Command label mapping ─────────────────────────────────────────────────────
const CMD_LABEL_MAP = {
  'getgps':         'Request Position',
  'fota connect':   'FOTA Update',
  'getinfo':        'Device Info',
  'getstatus':      'Connection Status',
  'getver':         'Firmware Version',
  'getparam 2004':  'Server Domain',
  // What engineCommands.js actually sends. These four were missing, so every
  // cut and restore in the history read as a raw 'setdigout 1'.
  'setdigout 1':    'Cut Engine',
  'setdigout 0':    'Restore Engine',
  'setdigout ?1':   'Cut Engine',
  'setdigout ?0':   'Restore Engine',
  // The two-number forms an older build sent, named by what the tracker did
  // with them: the second number is a timeout, not a state.
  'setdigout 1 1':  'Cut Engine (old syntax — held 1 s only)',
  'setdigout 1 0':  'Restore Engine (old syntax — cut instead)',
  'setdigout 2 1':  'Cut Engine (old syntax — rejected)',
  'setdigout 2 0':  'Restore Engine (old syntax — rejected)',
  'cpureset':       'Reset Device',
  'deleterecords':  'Clear Device Backlog',
};
function getCmdLabel(raw) { return CMD_LABEL_MAP[String(raw || '').trim()] || raw || '—'; }

// ── Parse raw Teltonika command responses into readable key-value rows ─────────
function parseCommandResponse(command, raw) {
  if (!raw) return null;
  const r = raw.trim();

  // Error responses
  if (/unknown command|invalid format|invalid command/i.test(r)) {
    return [{ label: 'Error', value: r, error: true }];
  }

  // getver — "Ver:04.00.00_13 GPS:AXN_5.1.9 Hw:FMB920 Md:13 IMEI:... Uptime:21846 ..."
  if (r.startsWith('Ver:')) {
    const v   = r.match(/Ver:([\S]+)/)?.[1];
    const gps = r.match(/GPS:([\S]+)/)?.[1];
    const hw  = r.match(/Hw:([\S]+)/)?.[1];
    const ut  = r.match(/Uptime:(\d+)/)?.[1];
    const bl  = r.match(/BL:([\S]+)/)?.[1];
    const rows = [];
    if (hw)  rows.push({ label: 'Hardware',  value: hw });
    if (v)   rows.push({ label: 'Firmware',  value: v });
    if (gps) rows.push({ label: 'GPS chip',  value: gps });
    if (bl)  rows.push({ label: 'Bootloader', value: bl });
    if (ut)  { const s = Number(ut); rows.push({ label: 'Uptime', value: `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m` }); }
    return rows.length ? rows : null;
  }

  // getinfo — "RTC:... UpTime:21816s PWR:SoftReset RST:0 GPS:3 SAT:17 TTFF:8 ..."
  if (r.startsWith('RTC:') || /UpTime:/i.test(r)) {
    const ut   = r.match(/UpTime:(\d+)/i)?.[1];
    const sat  = r.match(/SAT:(\d+)/)?.[1];
    const fix  = r.match(/GPS:(\d+)/)?.[1];
    const rec  = r.match(/REC:(\d+)/)?.[1];
    const pwr  = r.match(/PWR:([\S]+)/)?.[1];
    const rows = [];
    if (ut)  { const s = Number(ut); rows.push({ label: 'Uptime', value: `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m` }); }
    if (fix) rows.push({ label: 'GPS fix',    value: fix === '3' ? '3D (good)' : fix === '2' ? '2D (weak)' : 'No fix', warn: fix !== '3' });
    if (sat) rows.push({ label: 'Satellites', value: `${sat} visible` });
    if (pwr) rows.push({ label: 'Last reset', value: pwr });
    if (rec) rows.push({ label: 'Records queued', value: rec });
    return rows.length ? rows : null;
  }

  // getstatus — "Data Link: 1 GPRS: 1 Phone: 0 SIM: 0 OP: 6 5501 Signal: 3 ..."
  if (/Data Link:|GPRS:|Signal:/i.test(r)) {
    const gprs   = r.match(/GPRS:\s*(\d+)/)?.[1];
    const signal = r.match(/Signal:\s*(\d+)/)?.[1];
    const sim    = r.match(/SIM:\s*(\d+)/)?.[1];
    const roam   = r.match(/Roaming:\s*(\d+)/)?.[1];
    const rows = [];
    if (gprs)   rows.push({ label: 'GPRS data',  value: gprs === '1'   ? 'Connected' : 'Disconnected', warn: gprs !== '1' });
    if (signal) rows.push({ label: 'GSM signal', value: `${signal} / 5`, warn: Number(signal) < 2 });
    if (sim)    rows.push({ label: 'SIM',        value: sim === '1' ? 'Ready' : 'Not ready', warn: sim !== '1' });
    if (roam)   rows.push({ label: 'Roaming',    value: roam === '1' ? 'Yes' : 'No' });
    return rows.length ? rows : null;
  }

  // getgps — "Lat:XX.XXXXXX Long:YY.YYYYYY Alt:ZZZ Speed:0 Dir:0 Sat:N Fix:1 UTC:YYYY/MM/DD HH:MM:SS"
  if (/^Lat:/i.test(r)) {
    const lat  = r.match(/Lat:([\d.-]+)/i)?.[1];
    const lng  = r.match(/Long:([\d.-]+)/i)?.[1];
    const alt  = r.match(/Alt:([\d.-]+)/i)?.[1];
    const spd  = r.match(/Speed:([\d.]+)/i)?.[1];
    const sat  = r.match(/Sat:(\d+)/i)?.[1];
    const fix  = r.match(/Fix:(\d+)/i)?.[1];
    const utc  = r.match(/UTC:([\d/ :]+)/i)?.[1]?.trim();
    const rows = [];
    if (lat && lng) rows.push({ label: 'Position', value: `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}` });
    if (alt)  rows.push({ label: 'Altitude',   value: `${alt} m` });
    if (spd)  rows.push({ label: 'Speed',       value: `${spd} km/h` });
    if (sat)  rows.push({ label: 'Satellites',  value: `${sat} visible`, warn: Number(sat) < 4 });
    if (fix)  rows.push({ label: 'GPS fix',     value: fix === '1' ? 'Active' : 'No fix', warn: fix !== '1' });
    if (utc)  rows.push({ label: 'Device time', value: utc + ' UTC' });
    return rows.length ? rows : null;
  }

  // setdigout (engine cut/restore) — no meaningful response body
  if (/setdigout/.test(String(command))) {
    return [{ label: 'Result', value: r || 'Command applied' }];
  }

  return null; // fall back to raw monospace display
}

// Phones get a different layout: the map fills the screen, the device list
// opens over it, and the selected bike's details sit in a bottom sheet. The
// desktop three-column layout squeezed a 272px list and a 380px panel onto a
// 375px screen, leaving no map at all.
/**
 * The tracking console, shared by three callers.
 *
 * The admin portal and the control room both mount this against the
 * platform's own /api/tracking routes. The fleet portal mounts it against
 * /api/fleet/tracking, which is the same screen scoped to one customer's
 * bikes — so a fleet owner gets the structure the operator has rather than a
 * thinner imitation of it that drifts every time this one is improved.
 *
 * apiBase defaults to the platform path, so admin and control room behave
 * exactly as they did.
 *
 * `tier` gates by what the fleet pays for, against the published plan copy:
 * basic buys the map, trips, the bike, who is on it, alert history and the
 * immobiliser; workshop adds notes. Null means ungated, which is the
 * operator looking at their own estate.
 *
 * Alert settings stay operator-only for now, tier or not: the dialog picks
 * who gets notified from platform staff, and a fleet-side version needs its
 * own notification-users endpoint before the button can do anything but
 * fail.
 */
export default function Tracking({ readOnly = false, apiBase = '/tracking', tier = null }) {
  // What this fleet's plan includes, against the published copy. A null tier
  // is the operator looking at their own estate and gates nothing.
  //
  // Driver sits in basic deliberately: a telematics customer who buys none
  // of the rent-to-own machinery still has people riding their bikes, and
  // "who is on this one" is part of knowing where it is.
  // Administering devices — registering them, allocating them to a bike,
  // signing off an installation, commanding them in bulk — is the operator's
  // job on every deployment. A fleet watches its own vehicles and can stop
  // one; it does not fit trackers. None of those routes exist under
  // /api/fleet/tracking either, so this is what keeps the fleet mount from
  // firing calls that 404.
  const isOperatorConsole = tier === null;

  // Whether this mount can actually send a command, which is a different
  // question from whether the screen has a button for it — and until now the
  // screen did not ask. Three mounts, three answers, and the backend gives
  // them: the platform's command endpoint is adminOnly, so the control room,
  // which has this screen open all night, could send none of these and every
  // button in the Controls tab answered 403; the fleet's routes know a shorter
  // list, so Firmware and FOTA came back "Unknown preset" there.
  //
  // A button that fails is worse than no button. It reads as a broken tracker
  // — which is exactly what somebody is on this screen to find out about —
  // rather than as a screen offering something it was never going to do.
  const canSend = useCallback((id) => {
    if (readOnly) return false;
    if (isOperatorConsole) return true;
    return FLEET_COMMANDS.has(id);
  }, [readOnly, isOperatorConsole]);

  const diagCmds = useMemo(() => DIAG_CMDS.filter((c) => canSend(c.id)), [canSend]);

  const tierAllows = useCallback((needed) => {
    if (!tier) return true;
    const ladder = ['basic', 'workshop', 'fleet', 'complete'];
    const have = ladder.indexOf(String(tier).toLowerCase());
    return have >= 0 && have >= ladder.indexOf(needed);
  }, [tier]);
  const isMobile = useIsMobile();
  const [mobileView, setMobileView] = useState('map');   // 'map' | 'list'
  const [sheetSize, setSheetSize] = useState('half');    // 'peek' | 'half' | 'full'
  const [showLegend, setShowLegend] = useState(false);
  // Install check: proof that a tracker really works, run at the bike
  const [installCheck, setInstallCheck] = useState(null);
  const [installBusy, setInstallBusy] = useState(false);
  const rootRef = useRef(null);
  const mobileHeight = useFitHeight(rootRef, isMobile);
  const [searchParams, setSearchParams] = useSearchParams();

  // ── device list & selection ──────────────────────────────────────
  const [devices,      setDevices]      = useState([]);
  const [mapDevices,   setMapDevices]   = useState([]);
  const [selected,     setSelected]     = useState(null);

  // Ticks the escalation countdown badges without a full data refresh
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // ── bulk device selection ──────────────────────────────────────────
  const [bulkMode,       setBulkMode]       = useState(false);
  const [bulkSelectedIds,setBulkSelectedIds]= useState(() => new Set());
  const [bulkConfirm,    setBulkConfirm]    = useState(null); // 'cut_engine' | 'restore_engine' | null
  const [bulkBusy,       setBulkBusy]       = useState(false);
  const [trail,        setTrail]        = useState([]);
  const [commands,     setCommands]     = useState([]);
  const [flyTo,        setFlyTo]        = useState(null);
  const [fitTrigger,   setFitTrigger]   = useState(0);
  const [loading,      setLoading]      = useState(true);
  const [bikes,        setBikes]        = useState([]);
  const [deviceSearch, setDeviceSearch] = useState('');
  const [tileMode,     setTileMode]     = useState('street');
  const [trailRange,   setTrailRange]   = useState('6h');
  const [address,      setAddress]      = useState(null);
  const [sseOnline,    setSseOnline]    = useState(false);
  const [sendingCmd,   setSendingCmd]   = useState(null);
  const [requestingPos,setRequestingPos]= useState(new Set()); // device IDs with pending getgps

  // ── add-device modal ─────────────────────────────────────────────
  const [showAdd,  setShowAdd]  = useState(false);
  const [addForm,  setAddForm]  = useState(EMPTY_FORM);
  const [adding,   setAdding]   = useState(false);

  // ── edit-device modal ─────────────────────────────────────────────
  const [showEditDevice, setShowEditDevice] = useState(false);
  const [editDeviceForm, setEditDeviceForm] = useState({ model: 'FMB920', label: '', bike_id: null, speed_limit_kmh: 120 });
  const [savingEdit, setSavingEdit] = useState(false);

  // ── sidebar tabs ─────────────────────────────────────────────────
  const [sideTab, setSideTab] = useState('devices');

  // ── alerts ───────────────────────────────────────────────────────
  const [alerts,          setAlerts]          = useState([]);
  const [alertsUnread,    setAlertsUnread]    = useState(0);
  const [alertTypeFilter, setAlertTypeFilter] = useState('');

  // ── alert settings modal ──────────────────────────────────────────
  const [showAlertSettings,    setShowAlertSettings]    = useState(false);
  const [showNightCurfew,     setShowNightCurfew]     = useState(false);
  const [curfew,              setCurfew]              = useState(null);
  const [alertSettings,        setAlertSettings]        = useState([]);
  const [notifUsers,           setNotifUsers]           = useState([]);
  const [savingAlertSettings,  setSavingAlertSettings]  = useState(false);
  const [alertSettingsDeviceId,setAlertSettingsDeviceId]= useState(null); // null = global
  const [applySettingsToAll,   setApplySettingsToAll]   = useState(false);

  // ── geofences ────────────────────────────────────────────────────
  const [geofences,       setGeofences]       = useState([]);
  const [showGeoForm,     setShowGeoForm]     = useState(false);
  const [geoForm,         setGeoForm]         = useState(EMPTY_GEO);
  const [geoSubmitting,   setGeoSubmitting]   = useState(false);
  const [pickingCenter,   setPickingCenter]   = useState(false);
  const [drawingPolygon,  setDrawingPolygon]  = useState(false);
  const [polygonPoints,   setPolygonPoints]   = useState([]);

  // ── detail panel tabs ─────────────────────────────────────────────
  const [detailTab, setDetailTab] = useState('activity');
  const [trips,        setTrips]        = useState([]);
  const [activityStats, setActivityStats] = useState(null); // { today: {trips,km,sec}, week: {trips,km,sec,top_speed_kmh} }
  const [dayPings,     setDayPings]     = useState([]);  // newest-first, pings for pingDate
  const [pingDate,     setPingDate]     = useState(() => todayInSAST());
  const [pingDateLoading, setPingDateLoading] = useState(false);
  const [bikeNotes,    setBikeNotes]    = useState([]);
  const [newNoteText,  setNewNoteText]  = useState('');
  const [noteForWorkshop, setNoteForWorkshop] = useState(false);
  const [savingNote,   setSavingNote]   = useState(false);
  const [bikeAlertHistory, setBikeAlertHistory] = useState([]);
  const [loadingBikeAlertHistory, setLoadingBikeAlertHistory] = useState(false);

  // ── trip replay ──────────────────────────────────────────────
  const [replayTrip,    setReplayTrip]    = useState(null);
  const [replayPings,   setReplayPings]   = useState([]);
  const [replayIdx,     setReplayIdx]     = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replaySpeed,   setReplaySpeed]   = useState(5);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayFollow,  setReplayFollow]  = useState(true);

  // ── trip map preview (static route on map) ───────────────
  const [previewTripId, setPreviewTripId] = useState(null);
  const [previewRoute,  setPreviewRoute]  = useState([]);

  const selectedRef         = useRef(null);
  const mountedRef          = useRef(true);
  const geocodeVersionRef   = useRef(0);
  const selectVersionRef    = useRef(0);
  const doDeviceRefreshRef  = useRef(null);
  const scheduleNextPollRef = useRef(null);
  const awaitingPositionRef = useRef(new Set()); // device IDs waiting for getgps response
  const positionWaitTimersRef = useRef(new Map()); // device ID → timer that stops waiting
  const pingDateRef = useRef(todayInSAST()); // mirrors pingDate for use inside SSE closure

  useEffect(() => { selectedRef.current = selected; }, [selected]);
  useEffect(() => { pingDateRef.current = pingDate; }, [pingDate]);
  useEffect(() => {
    mountedRef.current = true;
    const timers = positionWaitTimersRef.current;
    return () => { mountedRef.current = false; timers.forEach(clearTimeout); };
  }, []);

  // Remove .content padding for edge-to-edge layout
  useEffect(() => {
    const el = document.querySelector('.content');
    if (!el) return;
    const prev = { padding: el.style.padding, overflow: el.style.overflow };
    el.style.padding = '0';
    el.style.overflow = 'hidden';
    return () => { el.style.padding = prev.padding; el.style.overflow = prev.overflow; };
  }, []);

  // Replay controls sit above the sheet, so shrink it out of the way
  useEffect(() => { if (isMobile && replayTrip) setSheetSize('peek'); }, [isMobile, replayTrip]);

  // Request browser notification permission once (silently — no prompt if already decided)
  // Not every browser has Notification — Safari on an iPhone only does inside
  // an installed app — and touching it there threw and blanked the page.
  useEffect(() => {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  }, []);

  // Escape cancels center picking or polygon drawing
  useEffect(() => {
    if (!pickingCenter && !drawingPolygon) return;
    const handler = (e) => {
      if (e.key === 'Escape') {
        setPickingCenter(false);
        setDrawingPolygon(false);
        setPolygonPoints([]);
        setShowGeoForm(true);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [pickingCenter, drawingPolygon]);

  // ── data loaders ─────────────────────────────────────────────────

  // Settled separately: with Promise.all one request failing threw away the
  // other's answer, so a slow map left the device list empty as well.
  const loadDevices = useCallback(async () => {
    const [devs, map] = await Promise.allSettled([
      api.get(`${apiBase}/devices`),
      api.get(`${apiBase}/map`),
    ]);
    if (devs.status === 'fulfilled') setDevices(devs.value.data);
    if (map.status === 'fulfilled') setMapDevices(map.value.data);
  }, [apiBase]);

  const loadBikes = useCallback(async () => {
    try {
      // Not /bikes: that list answers "which bikes does the platform own",
      // which excludes every bike belonging to a fleet owner. On Pillion the
      // operator owns none of them, so this picker was simply empty and a
      // tracker could not be allocated to anything at all.
      const { data } = await api.get(`${apiBase}/allocatable-bikes`);
      setBikes(data.bikes || []);
    } catch { /* silent */ }
  }, [apiBase]);

  const loadGeofences = useCallback(async () => {
    try {
      const { data } = await api.get(`${apiBase}/geofences`);
      setGeofences(data);
    } catch { /* silent */ }
  }, [apiBase]);

  const loadAlerts = useCallback(async () => {
    try {
      const { data } = await api.get(`${apiBase}/alerts?limit=100`);
      setAlerts(data);
    } catch { /* silent */ }
  }, [apiBase]);

  // The overnight curfew. Loaded when the panel is opened rather than with the
  // page: it is rarely looked at, but when it is looked at it is usually 01:00
  // and something has gone wrong, so it must be current.
  const openNightCurfew = useCallback(async () => {
    setShowNightCurfew(true);
    setCurfew(null);
    try {
      const { data } = await api.get(`${apiBase}/night-curfew`);
      setCurfew(data);
    } catch {
      toast.error('Could not load the curfew settings');
      setShowNightCurfew(false);
    }
  }, [apiBase]);

  const setCurfewEnabled = useCallback(async (enabled) => {
    setCurfew(c => c && { ...c, enabled });          // answer the click immediately
    try {
      await api.put(`${apiBase}/night-curfew`, { enabled });
      toast.success(enabled ? 'Overnight curfew on' : 'Overnight curfew off — no bike will be cut automatically at night');
    } catch {
      setCurfew(c => c && { ...c, enabled: !enabled }); // put it back; it did not take
      toast.error('Could not change the curfew');
    }
  }, [apiBase]);

  const setBikeExempt = useCallback(async (bikeId, exempt, registration) => {
    try {
      await api.put(`${apiBase}/night-curfew/bike/${bikeId}`, { exempt });
      const { data } = await api.get(`${apiBase}/night-curfew`);
      setCurfew(data);
      toast.success(exempt
        ? `${registration || 'Bike'} may now move at night`
        : `${registration || 'Bike'} is back under the curfew`);
    } catch {
      toast.error('Could not change that bike');
    }
  }, [apiBase]);

  const openAlertSettings = useCallback(async (deviceId = null) => {
    try {
      const url = deviceId ? `/tracking/alert-settings?device_id=${deviceId}` : '/tracking/alert-settings';
      const [{ data: settings }, { data: users }] = await Promise.all([
        api.get(url),
        api.get(`${apiBase}/notification-users`),
      ]);
      setAlertSettings(settings);
      setNotifUsers(users);
      setAlertSettingsDeviceId(deviceId);
      setApplySettingsToAll(false);
      setShowAlertSettings(true);
    } catch { toast.error('Could not load alert settings'); }
  }, [apiBase]);

  const changeAlertSettingsDevice = useCallback(async (newDeviceId) => {
    try {
      const url = newDeviceId ? `/tracking/alert-settings?device_id=${newDeviceId}` : '/tracking/alert-settings';
      const { data: settings } = await api.get(url);
      setAlertSettings(settings);
      setAlertSettingsDeviceId(newDeviceId);
      setApplySettingsToAll(false);
    } catch { toast.error('Could not load settings for device'); }
  }, []);

  const saveAlertSettings = useCallback(async (applyToAll) => {
    setSavingAlertSettings(true);
    try {
      const body = applyToAll
        ? { settings: alertSettings, apply_to_all: true }
        : alertSettingsDeviceId
          ? { settings: alertSettings, device_id: alertSettingsDeviceId }
          : { settings: alertSettings };
      await api.put(`${apiBase}/alert-settings`, body);
      toast.success(applyToAll ? 'Applied to all devices' : 'Alert settings saved');
      setShowAlertSettings(false);
    } catch { toast.error('Failed to save settings'); }
    finally { setSavingAlertSettings(false); }
  }, [alertSettings, alertSettingsDeviceId, apiBase]);

  const resetDeviceAlertSettings = useCallback(async () => {
    if (!alertSettingsDeviceId) return;
    try {
      await api.delete(`${apiBase}/alert-settings/device/${alertSettingsDeviceId}`);
      // Reload to show inherited global values
      const { data: settings } = await api.get(`${apiBase}/alert-settings`);
      setAlertSettings(settings.map(s => ({ ...s, device_override: false })));
      toast.success('Reset to global defaults');
    } catch { toast.error('Failed to reset'); }
  }, [alertSettingsDeviceId, apiBase]);

  const loadTrips = useCallback(async (bikeId) => {
    try {
      const [{ data }, { data: stats }] = await Promise.all([
        api.get(`${apiBase}/trips?bike_id=${bikeId}&limit=30`),
        api.get(`${apiBase}/trips/stats?bike_id=${bikeId}`),
      ]);
      setTrips(data);
      setActivityStats(stats);
    } catch { /* silent */ }
  }, [apiBase]);

  const loadBikeNotes = useCallback(async (bikeId) => {
    try {
      const { data } = await api.get(`${apiBase}/bikes/${bikeId}/notes`);
      setBikeNotes(data);
    } catch { /* silent */ }
  }, [apiBase]);

  // A note ticked for the workshop stops being a note and becomes a standing
  // instruction: it sits at the top of every job card for this bike until a
  // technician marks it done. Off by default — most notes here are about a
  // rider or a payment and have no business in a workshop, and a panel full of
  // somebody else's business is one nobody reads.
  const addBikeNote = useCallback(async (bikeId) => {
    const note = newNoteText.trim();
    if (!note) return;
    setSavingNote(true);
    try {
      const { data } = await api.post(`${apiBase}/bikes/${bikeId}/notes`, { note, for_workshop: noteForWorkshop });
      setBikeNotes((prev) => [data, ...prev]);
      setNewNoteText('');
      setNoteForWorkshop(false);
      if (noteForWorkshop) toast.success('The workshop will see this on the next job card');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Failed to save note');
    } finally {
      setSavingNote(false);
    }
  }, [newNoteText, noteForWorkshop, apiBase]);

  const loadBikeAlertHistory = useCallback(async (bikeId) => {
    setLoadingBikeAlertHistory(true);
    try {
      const { data } = await api.get(`${apiBase}/alerts?bike_id=${bikeId}&limit=50`);
      setBikeAlertHistory(data);
    } catch { /* silent */ }
    finally { setLoadingBikeAlertHistory(false); }
  }, [apiBase]);

  useEffect(() => {
    setLoading(true);
    Promise.all([loadDevices(), ...(!readOnly && isOperatorConsole ? [loadBikes()] : []), loadGeofences()]).finally(() => setLoading(false));
  }, [loadDevices, loadBikes, loadGeofences, readOnly, isOperatorConsole]);

  // ── SSE real-time feed ───────────────────────────────────────────
  useEffect(() => {
    let abort = new AbortController();
    let retryTimer;

    async function connect() {
      try {
        const token = localStorage.getItem('of_token');
        // Not api.* but a raw fetch, so the apiBase rewrite missed it and the
        // fleet mount was streaming from the platform's own endpoint — a 403
        // and no live updates at all.
        const res = await fetch(`/api${apiBase}/live`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: abort.signal,
        });
        if (!res.ok) { scheduleRetry(); return; }
        setSseOnline(true);

        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const chunks = buf.split('\n\n');
          buf = chunks.pop() || '';
          for (const chunk of chunks) {
            let evtType = 'message';
            const dataLines = [];
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) evtType = line.slice(6).trim();
              else if (line.startsWith('data:'))  dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) continue;
            try {
              const p = JSON.parse(dataLines.join(''));
              if (!mountedRef.current) continue;

              if (evtType === 'ping') {
                const wasAsleep = Date.now() - lastSsePingRef.current > 10 * 60 * 1000;
                lastSsePingRef.current = Date.now();
                if (wasAsleep) {
                  // Device just woke up — refresh device list immediately and reset to 10 s cadence
                  doDeviceRefreshRef.current?.();
                  scheduleNextPollRef.current?.(true);
                }
                // Clear position-request indicator if this is the response we were waiting for
                if (awaitingPositionRef.current.has(p.device_id)) {
                  awaitingPositionRef.current.delete(p.device_id);
                  setRequestingPos(prev => { const s = new Set(prev); s.delete(p.device_id); return s; });
                  toast.success(`Position updated: ${p.lat?.toFixed(5)}, ${p.lng?.toFixed(5)}`);
                }
                setMapDevices(prev => {
                  const idx = prev.findIndex(d => d.id === p.device_id);
                  if (idx === -1) return prev;
                  const next = [...prev];
                  next[idx] = { ...next[idx], lat: p.lat, lng: p.lng, speed_kmh: p.speed, heading: p.heading, altitude: p.altitude, satellites: p.satellites, ignition: p.ignition, last_location_at: new Date(p.ts).toISOString(), last_seen_at: new Date(p.ts).toISOString(), connected: 1, device_status: 'active', gsm_signal: p.gsm_signal, battery_mv: p.battery_mv, ext_voltage_mv: p.ext_voltage_mv };
                  return next;
                });
                // The sidebar device list/panel reads from `devices`, a separate state
                // array from `mapDevices` (used for map pins) — without this, a device
                // that first comes online purely via live SSE pings (no page reload)
                // stays stuck showing stale offline/never-seen info in the list even
                // though the map itself updates correctly.
                setDevices(prev => prev.map(d =>
                  d.id === p.device_id ? { ...d, connected: 1, device_status: 'active', last_seen_at: new Date(p.ts).toISOString() } : d
                ));
                if (selectedRef.current === p.device_id) {
                  setTrail(t => {
                    const pt = { lat: p.lat, lng: p.lng, speed_kmh: p.speed };
                    if (t.length && t[t.length - 1].lat === pt.lat && t[t.length - 1].lng === pt.lng) return t;
                    return [...t, pt];
                  });
                  const pingObj = { lat: p.lat, lng: p.lng, speed_kmh: p.speed, recorded_at: new Date(p.ts).toISOString(), ignition: p.ignition };
                  // Add to day pings if the ping falls on the currently viewed day
                  const pingDay = new Date(p.ts).toLocaleDateString('en-CA', SAST);
                  if (pingDay === pingDateRef.current) {
                    setDayPings(prev => {
                      if (prev.length && prev[0].lat === pingObj.lat && prev[0].lng === pingObj.lng) return prev;
                      return [pingObj, ...prev].slice(0, 1000);
                    });
                  }
                }
              } else if (evtType === 'alert') {
                setAlertsUnread(n => n + 1);
                setAlerts(prev => [p, ...prev].slice(0, 200));
                const riskLevel = p.alert_type === 'theft_risk' ? (() => { try { return JSON.parse(p.payload)?.level; } catch { return null; } })() : null;
                if (CRITICAL_ALERT_TYPES.has(p.alert_type) && (p.alert_type !== 'theft_risk' || riskLevel === 'critical')) {
                  playAlertBeep();
                  const label = ALERT_LABELS[p.alert_type] || p.alert_type;
                  const reg   = p.bike_registration || `Bike #${p.bike_id}`;
                  if ('Notification' in window && Notification.permission === 'granted') {
                    new Notification(`🚨 ${label}`, { body: reg, tag: `gps-${p.alert_type}`, silent: true });
                  }
                }
              } else if (evtType === 'risk_update') {
                setMapDevices(prev => prev.map(d =>
                  d.bike_id === p.bike_id ? { ...d, risk_score: p.score, risk_level: p.level, risk_reasons: p.reasons } : d
                ));
              } else if (evtType === 'device_status') {
                setMapDevices(prev => prev.map(d =>
                  d.id === p.device_id ? { ...d, connected: 0, device_status: 'offline' } : d
                ));
                setDevices(prev => prev.map(d =>
                  d.id === p.device_id ? { ...d, connected: 0, device_status: 'offline' } : d
                ));
              }
            } catch { /* ignore parse errors */ }
          }
        }
        if (mountedRef.current) setSseOnline(false);
        if (mountedRef.current) scheduleRetry();
      } catch (err) {
        if (mountedRef.current) setSseOnline(false);
        if (err.name !== 'AbortError' && mountedRef.current) scheduleRetry();
      }
    }

    function scheduleRetry() { retryTimer = setTimeout(connect, 5_000); }
    connect();
    return () => { abort.abort(); clearTimeout(retryTimer); setSseOnline(false); };
  }, [apiBase]);

  // ── Adaptive device-list refresh ─────────────────────────────────
  // Active devices: poll every 10 s. When no movement is detected for
  // 10 min (last SSE ping is old), switch to hourly polling so we don't
  // hammer the server while everything is sleeping. Any SSE ping with
  // movement triggers an immediate refresh and resets to 10 s cadence.
  const lastSsePingRef  = useRef(0);       // epoch ms of last movement ping
  const adaptivePollRef = useRef(null);    // current timeout handle

  const doDeviceRefresh = useCallback(async () => {
    if (!mountedRef.current || document.hidden) return;
    // As in loadDevices: a refresh that fails leaves what is on screen alone,
    // and one half failing does not cost the other.
    const [devs, mapRes] = await Promise.allSettled([
      api.get(`${apiBase}/devices`),
      api.get(`${apiBase}/map`),
    ]);
    if (!mountedRef.current) return;
    if (devs.status === 'fulfilled') setDevices(devs.value.data);
    if (mapRes.status === 'fulfilled') {
      const map = mapRes.value.data;
      setMapDevices(prev => map.map(incoming => {
        const live = prev.find(p => p.id === incoming.id);
        if (!live) return incoming;
        return { ...incoming, lat: live.lat ?? incoming.lat, lng: live.lng ?? incoming.lng, speed_kmh: live.speed_kmh ?? incoming.speed_kmh, heading: live.heading ?? incoming.heading, satellites: live.satellites ?? incoming.satellites, ignition: live.ignition ?? incoming.ignition, gsm_signal: live.gsm_signal ?? incoming.gsm_signal, battery_mv: live.battery_mv ?? incoming.battery_mv, ext_voltage_mv: live.ext_voltage_mv ?? incoming.ext_voltage_mv };
      }));
    }
  }, [apiBase]);

  const scheduleNextPoll = useCallback((forceActive = false) => {
    clearTimeout(adaptivePollRef.current);
    const timeSincePing = Date.now() - lastSsePingRef.current;
    const sleeping = !forceActive && timeSincePing > 10 * 60 * 1000;
    const delay = sleeping ? 60 * 60 * 1000 : 10_000;
    adaptivePollRef.current = setTimeout(async () => {
      await doDeviceRefresh();
      scheduleNextPoll();
    }, delay);
  }, [doDeviceRefresh]);

  // Keep refs in sync so the SSE closure (deps=[]) can call latest versions
  useEffect(() => { doDeviceRefreshRef.current = doDeviceRefresh; }, [doDeviceRefresh]);
  useEffect(() => { scheduleNextPollRef.current = scheduleNextPoll; }, [scheduleNextPoll]);

  useEffect(() => {
    scheduleNextPoll(true);
    return () => clearTimeout(adaptivePollRef.current);
  }, [scheduleNextPoll]);

  // ── trail ────────────────────────────────────────────────────────

  const loadTrail = useCallback(async (deviceId, range, version) => {
    const hours = TRAIL_RANGES.find(r => r.id === range)?.hours || 6;
    const from = new Date(Date.now() - hours * 3_600_000).toISOString();
    try {
      const { data } = await api.get(`${apiBase}/devices/${deviceId}/positions?limit=500&from=${encodeURIComponent(from)}`);
      if (selectedRef.current !== deviceId) return; // another device was picked while this was on its way
      if (version === undefined || selectVersionRef.current === version) {
        setTrail(data.map(p => ({ lat: p.lat, lng: p.lng, speed_kmh: p.speed_kmh })));
      }
    } catch { /* silent */ }
  }, [apiBase]);

  const loadDayPings = useCallback(async (deviceId, dateStr) => {
    if (!deviceId) return;
    setPingDateLoading(true);
    try {
      const from = encodeURIComponent(new Date(dateStr + 'T00:00:00+02:00').toISOString());
      const to   = encodeURIComponent(new Date(dateStr + 'T23:59:59+02:00').toISOString());
      const { data } = await api.get(`${apiBase}/devices/${deviceId}/positions?limit=1000&from=${from}&to=${to}`);
      if (selectedRef.current !== deviceId || pingDateRef.current !== dateStr) return;
      setDayPings([...data].reverse()); // newest-first
    } catch { /* silent */ } finally {
      setPingDateLoading(false);
    }
  }, [apiBase]);

  const startReplay = useCallback(async (trip) => {
    if (!selected) return;
    setReplayLoading(true);
    try {
      const from = encodeURIComponent(new Date(trip.started_at).toISOString());
      const to   = trip.ended_at ? `&to=${encodeURIComponent(new Date(trip.ended_at).toISOString())}` : '';
      const { data } = await api.get(`${apiBase}/devices/${selected}/positions?limit=1000&from=${from}${to}`);
      if (data.length < 2) { toast.error('Not enough GPS data to replay this trip'); return; }
      setReplayPings(data); // oldest-first from backend
      setReplayIdx(0);
      setReplayPlaying(true);
      setReplayTrip(trip);
      setReplayFollow(true);
    } catch { toast.error('Could not load trip data'); }
    finally { setReplayLoading(false); }
  }, [selected, apiBase]);

  const stopReplay = useCallback(() => {
    setReplayTrip(null);
    setReplayPings([]);
    setReplayIdx(0);
    setReplayPlaying(false);
  }, []);

  const toggleTripPreview = useCallback(async (trip) => {
    if (previewTripId === trip.id) {
      setPreviewTripId(null);
      setPreviewRoute([]);
      return;
    }
    setPreviewTripId(trip.id);
    setPreviewRoute([]);
    try {
      const from = encodeURIComponent(new Date(trip.started_at).toISOString());
      const to   = trip.ended_at ? `&to=${encodeURIComponent(new Date(trip.ended_at).toISOString())}` : '';
      const { data } = await api.get(`${apiBase}/devices/${selected}/positions?limit=1000&from=${from}${to}`);
      setPreviewRoute(data.map(p => [p.lat, p.lng]));
      if (data.length > 0) setFlyTo([data[0].lat, data[0].lng]);
    } catch { setPreviewTripId(null); }
  }, [previewTripId, selected, apiBase]);

  // Replay tick — advance one ping at a time using real time gaps / speed multiplier
  useEffect(() => {
    if (!replayPlaying || replayPings.length === 0) return;
    if (replayIdx >= replayPings.length - 1) { setReplayPlaying(false); return; }
    const curr = replayPings[replayIdx];
    const next = replayPings[replayIdx + 1];
    const gap  = Math.max(0, new Date(next.recorded_at) - new Date(curr.recorded_at));
    const delay = Math.max(40, Math.min(gap / replaySpeed, 3000));
    const t = setTimeout(() => setReplayIdx(i => i + 1), delay);
    return () => clearTimeout(t);
  }, [replayPlaying, replayIdx, replayPings, replaySpeed]);

  const selectDevice = useCallback(async (device) => {
    const version = ++selectVersionRef.current;
    const todayStr = todayInSAST();
    setSelected(device.id);
    setInstallCheck(null);
    setMobileView('map');
    setSheetSize('half');
    setDetailTab('activity');
    setTrips([]);
    setActivityStats(null);
    setDayPings([]);
    setPingDate(todayStr);
    pingDateRef.current = todayStr;
    setAddress(null);
    setPreviewTripId(null);
    setPreviewRoute([]);
    if (device.lat && device.lng) {
      setFlyTo([device.lat, device.lng]);
      const geocodeVersion = ++geocodeVersionRef.current;
      reverseGeocode(device.lat, device.lng).then(addr => {
        if (mountedRef.current && geocodeVersionRef.current === geocodeVersion) setAddress(addr);
      });
    }
    try {
      const deviceBikeId = device.bike_id;
      const [, { data: cmds }, tripsRes, statsRes] = await Promise.all([
        loadTrail(device.id, trailRange, version),
        api.get(`${apiBase}/devices/${device.id}/commands`),
        deviceBikeId ? api.get(`${apiBase}/trips?bike_id=${deviceBikeId}&limit=30`) : Promise.resolve({ data: [] }),
        deviceBikeId ? api.get(`${apiBase}/trips/stats?bike_id=${deviceBikeId}`) : Promise.resolve({ data: null }),
      ]);
      if (mountedRef.current && selectVersionRef.current === version) {
        setCommands(cmds);
        setTrips(tripsRes.data);
        setActivityStats(statsRes.data);
      }
    } catch { /* silent */ }
    loadDayPings(device.id, todayStr);
  }, [loadTrail, loadDayPings, trailRange, apiBase]);

  // Deep link from the notification bell (?bike=<id>) — select that bike's
  // device once the device list has loaded, then drop the param so a
  // manual refresh doesn't keep re-selecting it.
  useEffect(() => {
    const bikeIdParam = searchParams.get('bike');
    if (!bikeIdParam || !devices.length) return;
    const device = devices.find((d) => String(d.bike_id) === bikeIdParam);
    if (device) selectDevice(device);
    const next = new URLSearchParams(searchParams);
    next.delete('bike');
    setSearchParams(next, { replace: true });
  }, [devices, searchParams, setSearchParams, selectDevice]);

  // selectDevice fetches both for a newly picked device. These used to depend
  // on `selected` too, so picking a device fetched its trail and its day twice.
  useEffect(() => {
    if (selectedRef.current) loadTrail(selectedRef.current, trailRange);
  }, [trailRange, loadTrail]);

  useEffect(() => {
    if (selectedRef.current) loadDayPings(selectedRef.current, pingDate);
  }, [pingDate, loadDayPings]);

  const refreshCommands = useCallback(async () => {
    if (!selected) return;
    try {
      const { data } = await api.get(`${apiBase}/devices/${selected}/commands`);
      setCommands(data);
    } catch { /* silent */ }
  }, [selected, apiBase]);

  // ── commands ─────────────────────────────────────────────────────

  const sendPreset = useCallback(async (presetId) => {
    if (!selected) return;
    if (presetId === 'cut_engine') {
      const dev = devices.find(d => d.id === selected);
      if (!window.confirm(`Cut the engine on ${dev?.label || dev?.registration || 'this device'}?\nThe rider will lose ignition power.`)) return;
    }
    // A reset is not destructive, but it does buy a blind minute, and on an
    // immobilised bike the cut goes with the reboot until the tracker comes
    // back and the server re-asserts it. Both worth reading before clicking.
    if (presetId === 'reset_device') {
      const dev = devices.find(d => d.id === selected);
      const lines = [
        `Reset the tracker on ${dev?.label || dev?.registration || 'this device'}?`,
        '',
        'It reboots and reconnects in about a minute. Settings and stored trips survive; you will have no position for that minute.',
      ];
      if (dev?.engine_cut_active) {
        lines.push('', 'This bike is immobilised. A reboot clears the cut on the device — the engine can start until the tracker reconnects and the cut is re-applied.');
      }
      if (!window.confirm(lines.join('\n'))) return;
    }
    // The one genuinely destructive command on this screen. It erases records
    // on the tracker, not in the console, and those are different things:
    // somebody reading "clear history" will assume this wipes the trips they
    // can already see, and it does the opposite — it throws away the ones
    // they have never seen yet.
    if (presetId === 'clear_backlog') {
      const dev = devices.find(d => d.id === selected);
      const lines = [
        `Erase the records stored on the tracker on ${dev?.label || dev?.registration || 'this device'}?`,
        '',
        'This cannot be undone. Any trips the device has recorded but not yet uploaded are lost for good.',
        'Trips already in the console are not touched.',
        '',
        'Do this when a tracker is replaying months of old positions and you need its live position back.',
      ];
      if (!window.confirm(lines.join('\n'))) return;
    }
    setSendingCmd(presetId);
    try {
      const { data } = await api.post(`${apiBase}/devices/${selected}/commands`, { preset: presetId }, { timeout: COMMAND_TIMEOUT_MS });
      toast.success(data.note || 'Command queued');
      await refreshCommands();
    } catch (err) {
      // No answer is not the same as no: the command may have been queued.
      toast.error(err.code === 'ECONNABORTED'
        ? 'No answer from the server — check the command history before sending again'
        : (err.response?.data?.error || 'Failed to send command'));
      refreshCommands();
    } finally {
      setSendingCmd(null);
    }
  }, [selected, devices, refreshCommands, apiBase]);

  const requestPosition = useCallback(async (deviceId) => {
    if (!deviceId) return;
    setRequestingPos(prev => new Set([...prev, deviceId]));
    awaitingPositionRef.current.add(deviceId);
    // A sleeping tracker may not answer for hours, and until it did the button
    // stayed on "Waiting for device…". The request stays queued either way;
    // only the button is given back.
    clearTimeout(positionWaitTimersRef.current.get(deviceId));
    positionWaitTimersRef.current.set(deviceId, setTimeout(() => {
      if (!mountedRef.current || !awaitingPositionRef.current.has(deviceId)) return;
      awaitingPositionRef.current.delete(deviceId);
      setRequestingPos(prev => { const s = new Set(prev); s.delete(deviceId); return s; });
    }, POSITION_WAIT_MS));
    try {
      const { data } = await api.post(`${apiBase}/devices/${deviceId}/commands`, { preset: 'get_gps' }, { timeout: COMMAND_TIMEOUT_MS });
      toast.success(data.note || 'Position request sent');
      if (deviceId === selected) {
        await refreshCommands();
        setDetailTab('info'); // switch to Controls tab to show command history
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to request position');
      setRequestingPos(prev => { const s = new Set(prev); s.delete(deviceId); return s; });
      awaitingPositionRef.current.delete(deviceId);
    }
    // requestingPos is cleared by the SSE ping that answers it, or by the timer above
  }, [selected, refreshCommands, apiBase]);

  // ── add device ───────────────────────────────────────────────────

  const addDevice = useCallback(async () => {
    const imei = addForm.imei.trim();
    if (!imei) return toast.error('IMEI is required');
    if (!/^\d{15,17}$/.test(imei)) return toast.error('IMEI must be 15–17 digits');
    setAdding(true);
    try {
      await api.post(`${apiBase}/devices`, { ...addForm, imei, bike_id: addForm.bike_id || null });
      toast.success('Device registered');
      setShowAdd(false);
      setAddForm(EMPTY_FORM);
      await loadDevices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to register device');
    } finally {
      setAdding(false);
    }
  }, [addForm, loadDevices, apiBase]);

  const saveDeviceEdit = useCallback(async () => {
    setSavingEdit(true);
    try {
      await api.put(`${apiBase}/devices/${selected}`, { ...editDeviceForm, bike_id: editDeviceForm.bike_id || null });
      toast.success('Device updated');
      setShowEditDevice(false);
      await loadDevices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not update device');
    } finally {
      setSavingEdit(false);
    }
  }, [selected, editDeviceForm, loadDevices, apiBase]);

  const deleteDevice = useCallback(async (e, id) => {
    e.stopPropagation();
    const dev = devices.find(d => d.id === id);
    if (!window.confirm(`Remove ${dev?.label || dev?.imei}?`)) return;
    try {
      await api.delete(`${apiBase}/devices/${id}`);
      if (selected === id) { setSelected(null); setTrail([]); setCommands([]); setAddress(null); setTrips([]); setDayPings([]); }
      await loadDevices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed');
    }
  }, [selected, devices, loadDevices, apiBase]);

  // ── bulk device commands ─────────────────────────────────────────

  const toggleBulkSelect = useCallback((id) => {
    setBulkSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const exitBulkMode = useCallback(() => {
    setBulkMode(false);
    setBulkSelectedIds(new Set());
  }, []);

  const runBulkCommand = useCallback(async () => {
    const preset = bulkConfirm;
    if (!preset) return;
    setBulkBusy(true);
    try {
      const { data } = await api.post(`${apiBase}/devices/commands-bulk`, { preset, ids: [...bulkSelectedIds] });
      toast.success(`${preset === 'cut_engine' ? 'Engine cut' : 'Engine restore'} sent to ${data.sent_count} device(s)${data.skipped_count ? `, ${data.skipped_count} skipped` : ''}`);
      exitBulkMode();
      setBulkConfirm(null);
      await loadDevices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Bulk command failed');
    } finally {
      setBulkBusy(false);
    }
  }, [bulkConfirm, bulkSelectedIds, loadDevices, exitBulkMode, apiBase]);

  // ── geofences ────────────────────────────────────────────────────

  const saveGeofence = useCallback(async () => {
    if (!geoForm.name.trim()) return toast.error('Name is required');
    const hasPolygon = Array.isArray(geoForm.polygon_coords) && geoForm.polygon_coords.length >= 3;
    if (!hasPolygon && (!geoForm.lat || !geoForm.lng)) return toast.error('Pick a center, enter coordinates, or draw an outline');
    setGeoSubmitting(true);
    try {
      const zt = geoForm.zone_type || 'standard';
      const body = {
        name: geoForm.name.trim(),
        bike_id: geoForm.bike_id || null,
        zone_type: zt,
        color: ZONE_COLOR[zt] || '#1E88D1',
      };
      if (hasPolygon) {
        body.polygon_coords = geoForm.polygon_coords;
      } else {
        body.lat = Number(geoForm.lat);
        body.lng = Number(geoForm.lng);
        body.radius_m = Number(geoForm.radius_m);
      }
      await api.post(`${apiBase}/geofences`, body);
      toast.success('Geofence created');
      setShowGeoForm(false);
      setGeoForm(EMPTY_GEO);
      await loadGeofences();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed');
    } finally {
      setGeoSubmitting(false);
    }
  }, [geoForm, loadGeofences, apiBase]);

  const deleteGeofence = useCallback(async (id) => {
    if (!window.confirm('Delete this geofence?')) return;
    try {
      await api.delete(`${apiBase}/geofences/${id}`);
      setGeofences(prev => prev.filter(g => g.id !== id));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed');
    }
  }, [apiBase]);

  const handleMapClick = useCallback((latlng) => {
    if (!pickingCenter) return;
    setGeoForm(f => ({ ...f, lat: latlng.lat.toFixed(6), lng: latlng.lng.toFixed(6) }));
    setPickingCenter(false);
    setShowGeoForm(true);
  }, [pickingCenter]);

  const startPolygonDraw = useCallback(() => {
    setShowGeoForm(false);
    setDrawingPolygon(true);
    setPolygonPoints([]);
    setSideTab('geofences');
  }, []);

  const addPolygonPoint = useCallback((point) => {
    setPolygonPoints(prev => [...prev, point]);
  }, []);

  const undoPolygonPoint = useCallback(() => {
    setPolygonPoints(prev => prev.slice(0, -1));
  }, []);

  const clearPolygon = useCallback(() => {
    setPolygonPoints([]);
    setGeoForm(f => ({ ...f, polygon_coords: null }));
  }, []);

  // editingGeofenceIdRef and finishPolygonForGeofence must be declared
  // BEFORE finishPolygon to avoid a TDZ ReferenceError on render.
  const editingGeofenceIdRef = useRef(null);

  const drawPolygonForGeofence = useCallback((gf) => {
    editingGeofenceIdRef.current = gf.id;
    setDrawingPolygon(true);
    setPolygonPoints([]);
    setSideTab('geofences');
  }, []);

  const finishPolygonForGeofence = useCallback(async (points) => {
    const id = editingGeofenceIdRef.current;
    editingGeofenceIdRef.current = null;
    setDrawingPolygon(false);
    if (!id || points.length < 3) return;
    try {
      await api.put(`${apiBase}/geofences/${id}`, { polygon_coords: points });
      toast.success('Polygon saved');
      await loadGeofences();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save polygon');
    }
  }, [loadGeofences, apiBase]);

  const finishPolygon = useCallback(() => {
    if (editingGeofenceIdRef.current) {
      finishPolygonForGeofence(polygonPoints);
    } else {
      if (polygonPoints.length >= 3) {
        setGeoForm(f => ({ ...f, polygon_coords: polygonPoints, lat: '', lng: '' }));
      }
      setDrawingPolygon(false);
      setShowGeoForm(true);
    }
  }, [polygonPoints, finishPolygonForGeofence]);

  // ── alerts ───────────────────────────────────────────────────────

  const acknowledgeAlert = useCallback(async (id) => {
    try {
      await api.put(`${apiBase}/alerts/${id}/acknowledge`);
      setAlerts(prev => prev.map(a => a.id === id ? { ...a, acknowledged_at: new Date().toISOString() } : a));
    } catch { toast.error('Failed'); }
  }, [apiBase]);

  const acknowledgeAll = useCallback(async () => {
    try {
      await api.post(`${apiBase}/alerts/acknowledge-all`);
      setAlerts(prev => prev.map(a => ({ ...a, acknowledged_at: a.acknowledged_at || new Date().toISOString() })));
      setAlertsUnread(0);
    } catch { toast.error('Failed'); }
  }, [apiBase]);

  // ── derived ──────────────────────────────────────────────────────

  const selectedDevice    = devices.find(d => d.id === selected);
  const selectedMapDevice = mapDevices.find(d => d.id === selected);
  const allPositions      = mapDevices.filter(d => d.lat && d.lng).map(d => [d.lat, d.lng]);

  const filteredDevices = deviceSearch
    ? devices.filter(d => [d.label, d.imei, d.registration, d.model].some(v => String(v || '').toLowerCase().includes(deviceSearch.toLowerCase())))
    : devices;

  // Devices worth a second look, computed from data already on screen (no
  // extra request) — surfaces exactly what you'd otherwise only notice by
  // clicking into every device one at a time.
  const deviceHealth = useMemo(() => computeDeviceHealth(devices, mapDevices), [devices, mapDevices]);

  const clearDeviceHealth = useCallback(async (e, deviceId, signature) => {
    e.stopPropagation();
    try {
      await api.put(`${apiBase}/devices/${deviceId}/health-ack`, { signature });
      setDevices(prev => prev.map(d => d.id === deviceId ? { ...d, health_ack_signature: signature } : d));
    } catch {
      toast.error('Could not clear');
    }
  }, [apiBase]);

  const runInstallCheck = useCallback(async (deviceId) => {
    setInstallBusy(true);
    try {
      const { data } = await api.get(`${apiBase}/devices/${deviceId}/install-check`);
      setInstallCheck(data);
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not run the install check');
    } finally { setInstallBusy(false); }
  }, [apiBase]);

  const commissionDevice = useCallback(async (deviceId, ready) => {
    const overrideReason = ready ? null : window.prompt('Some checks have not passed. Sign off anyway? Say why:');
    if (!ready && !overrideReason) return;
    setInstallBusy(true);
    try {
      await api.post(`${apiBase}/devices/${deviceId}/commission`, { override_reason: overrideReason });
      toast.success('Install signed off');
      await runInstallCheck(deviceId);
      loadDevices();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not sign off this install');
    } finally { setInstallBusy(false); }
  }, [runInstallCheck, loadDevices, apiBase]);

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 'calc(100vh - 64px)' }}>
      <div style={{ color: 'var(--muted)', fontSize: 14 }}>Loading tracking…</div>
    </div>
  );

  // ── render ───────────────────────────────────────────────────────

  return (
    <div ref={rootRef} style={{ display: 'flex', height: isMobile && mobileHeight ? mobileHeight : 'calc(100vh - 64px)', overflow: 'hidden', position: 'relative' }}>

      {/* ── Left sidebar ──────────────────────────────────────────── */}
      <div style={isMobile
        ? { display: mobileView === 'list' ? 'flex' : 'none', flexDirection: 'column', position: 'absolute', inset: 0, zIndex: 1200, background: 'var(--surface-2)' }
        : { width: 272, minWidth: 272, display: 'flex', flexDirection: 'column', borderRight: '1px solid var(--border)', background: 'var(--surface-2)' }}>

        {/* Header */}
        <div style={{ padding: '10px 12px 0', background: 'var(--surface)', borderBottom: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <span style={{ fontWeight: 700, fontSize: 13, flex: 1 }}>GPS Tracking</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <div style={{ width: 7, height: 7, borderRadius: '50%', background: sseOnline ? '#22c55e' : '#94a3b8' }} title={sseOnline ? 'Live feed active' : 'Reconnecting…'} />
              <span style={{ fontSize: 10, color: 'var(--muted)', fontWeight: 600 }}>{sseOnline ? 'LIVE' : 'offline'}</span>
            </div>
            <Link to="/admin/tracking/dashboard" className="btn btn-sm btn-secondary" title="Dashboard"><LayoutDashboard size={12} /></Link>
            <button className="btn btn-sm btn-secondary" title="Refresh" onClick={loadDevices}><RefreshCw size={12} /></button>
            {!readOnly && isOperatorConsole && <button className="btn btn-sm btn-primary" onClick={() => setShowAdd(true)}><Plus size={12} /> Add</button>}
            {isMobile && <button className="btn btn-sm btn-secondary" onClick={() => setMobileView('map')} aria-label="Show map"><MapIcon size={12} /> Map</button>}
          </div>

          {/* Tab bar */}
          <div style={{ display: 'flex', marginBottom: 0 }}>
            {[
              ['devices',   'Devices',    null],
              ['health',    'Health',     deviceHealth.length || null],
              ['alerts',    'Alerts',     alertsUnread || null],
              ['geofences', 'Geofences',  null],
            ].map(([tab, label, badge]) => (
              <button
                key={tab}
                onClick={() => {
                  setSideTab(tab);
                  if (tab === 'alerts') { setAlertsUnread(0); loadAlerts(); }
                  if (tab === 'geofences') loadGeofences();
                }}
                style={{
                  flex: 1, padding: isMobile ? '10px 2px 11px' : '6px 2px 7px', fontSize: isMobile ? 13 : 11,
                  fontWeight: sideTab === tab ? 700 : 400,
                  color: sideTab === tab ? 'var(--primary)' : 'var(--muted)',
                  background: 'none', border: 'none',
                  borderBottom: sideTab === tab ? '2px solid var(--primary)' : '2px solid transparent',
                  marginBottom: -1, cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4,
                }}
              >
                {label}
                {badge ? <span style={{ background: '#ef4444', color: '#fff', borderRadius: 8, fontSize: 9, padding: '0 4px', fontWeight: 700, lineHeight: '14px' }}>{badge}</span> : null}
              </button>
            ))}
          </div>
        </div>

        {/* ── Devices tab ─────────────────────────────────────────── */}
        {sideTab === 'devices' && <>
          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)', display: 'flex', gap: 6 }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <Search size={12} style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)', pointerEvents: 'none' }} />
              <input
                value={deviceSearch}
                onChange={e => setDeviceSearch(e.target.value)}
                placeholder="Search devices…"
                style={{ width: '100%', paddingLeft: 26, paddingRight: 8, fontSize: 12, height: 30, boxSizing: 'border-box' }}
              />
            </div>
            {/* Operator only: commanding devices in bulk has no route under
                /api/fleet/tracking, so on a fleet mount this opened a toolbar
                whose Cut and Restore buttons answered 404. */}
            {!readOnly && isOperatorConsole && (
              <button
                className="btn btn-sm btn-secondary"
                style={{ fontSize: 11, flexShrink: 0 }}
                onClick={() => (bulkMode ? exitBulkMode() : setBulkMode(true))}
              >
                {bulkMode ? 'Cancel' : 'Select'}
              </button>
            )}
          </div>

          {bulkMode && (
            <div style={{ padding: '7px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>{bulkSelectedIds.size} selected</span>
              <button
                className="btn btn-sm btn-secondary"
                style={{ fontSize: 10, padding: '2px 6px' }}
                onClick={() => setBulkSelectedIds(new Set(filteredDevices.map(d => d.id)))}
              >Select all</button>
              {bulkSelectedIds.size > 0 && (
                <button className="btn btn-sm btn-secondary" style={{ fontSize: 10, padding: '2px 6px' }} onClick={() => setBulkSelectedIds(new Set())}>Clear</button>
              )}
              <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                <button
                  className="btn btn-sm btn-danger"
                  style={{ fontSize: 11 }}
                  disabled={bulkSelectedIds.size === 0}
                  onClick={() => setBulkConfirm('cut_engine')}
                ><ZapOff size={11} /> Cut engine</button>
                <button
                  className="btn btn-sm"
                  style={{ fontSize: 11 }}
                  disabled={bulkSelectedIds.size === 0}
                  onClick={() => setBulkConfirm('restore_engine')}
                ><Zap size={11} /> Restore</button>
              </div>
            </div>
          )}

          <div style={{ flex: 1, overflowY: 'auto' }}>
            {filteredDevices.length === 0 ? (
              <div style={{ padding: '40px 20px', textAlign: 'center' }}>
                {devices.length === 0 ? (
                  <>
                    <div style={{ fontSize: 36, marginBottom: 10 }}>📡</div>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>No trackers yet</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 16, lineHeight: 1.5 }}>Register a Teltonika device to start tracking bikes</div>
                    {!readOnly && isOperatorConsole && <button className="btn btn-sm btn-primary" onClick={() => setShowAdd(true)}><Plus size={12} /> Register device</button>}
                  </>
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>No devices match "{deviceSearch}"</div>
                )}
              </div>
            ) : filteredDevices.map(d => {
              const isSelected = d.id === selected;
              const mapD = mapDevices.find(m => m.id === d.id);
              const kmh = Number(mapD?.speed_kmh) || 0;
              const isBulkSelected = bulkSelectedIds.has(d.id);
              return (
                <div
                  key={d.id}
                  onClick={() => (bulkMode ? toggleBulkSelect(d.id) : selectDevice(mapD || d))}
                  style={{
                    padding: '10px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)',
                    borderLeft: `3px solid ${isBulkSelected ? '#f97316' : isSelected ? 'var(--primary)' : 'transparent'}`,
                    background: isBulkSelected ? 'rgba(249,115,22,.08)' : isSelected ? 'rgba(30,136,209,.08)' : 'transparent',
                    transition: 'background 0.12s',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {bulkMode && (
                      <input
                        type="checkbox"
                        checked={isBulkSelected}
                        onChange={() => toggleBulkSelect(d.id)}
                        onClick={e => e.stopPropagation()}
                      />
                    )}
                    <DeviceStatusIcon status={d.device_status} size={12} />
                    <span style={{ fontWeight: 600, fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {d.label || d.registration || d.imei}
                    </span>
                    {(mapD?.risk_level === 'critical' || mapD?.risk_level === 'elevated') && (
                      <span
                        title={`AI risk score ${mapD.risk_score}/100${mapD.risk_reasons?.length ? `\n${mapD.risk_reasons.join('\n')}` : ''}`}
                        style={{
                          fontSize: 9, fontWeight: 700, flexShrink: 0, padding: '1px 5px', borderRadius: 8,
                          background: mapD.risk_level === 'critical' ? '#dc2626' : '#f59e0b', color: '#fff',
                        }}
                      >⚠ {mapD.risk_score}</span>
                    )}
                    {d.device_status === 'sleeping' && (
                      <span style={{ fontSize: 10, color: '#6366f1', fontWeight: 600, flexShrink: 0 }}>Sleep</span>
                    )}
                    {d.device_status === 'active' && !positionIsFresh(mapD || d) && (() => {
                      const nf = noFixState(d);
                      return <span title={nf.title}
                        style={{ fontSize: 10, color: nf.color, fontWeight: nf.id === 'stale' ? 400 : 600, flexShrink: 0 }}>{nf.label}</span>;
                    })()}
                    {d.device_status === 'active' && positionIsFresh(mapD || d) && kmh > 5 && (
                      <span style={{ fontSize: 10, color: speedColor(kmh), fontWeight: 700, flexShrink: 0 }}>{Math.round(kmh)} km/h</span>
                    )}
                    {d.device_status === 'active' && positionIsFresh(mapD || d) && kmh <= 5 && mapD?.ignition !== null && (
                      <span style={{ fontSize: 10, color: mapD?.ignition ? '#22c55e' : 'var(--muted)', flexShrink: 0 }}>{mapD?.ignition ? 'IGN' : 'idle'}</span>
                    )}
                    {canSend('get_gps') && <button className="btn btn-sm" style={{ padding: '2px 4px', opacity: requestingPos.has(d.id) ? 1 : 0.45, background: 'transparent', minWidth: 0, color: requestingPos.has(d.id) ? '#1E88D1' : undefined }}
                      title="Request current position"
                      onClick={e => { e.stopPropagation(); requestPosition(d.id); }}
                      disabled={requestingPos.has(d.id)}>
                      <MapPin size={10} />
                    </button>}
                    {!readOnly && isOperatorConsole && <button className="btn btn-sm" style={{ padding: '2px 4px', opacity: 0.45, background: 'transparent', minWidth: 0 }}
                      onClick={e => deleteDevice(e, d.id)} title="Remove"><Trash2 size={10} /></button>}
                  </div>
                  <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2, paddingLeft: 18, fontFamily: 'monospace', letterSpacing: '.3px' }}>{d.imei}</div>
                  {d.organization_name && <div style={{ fontSize: 10, color: 'var(--primary)', marginTop: 2, paddingLeft: 18, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.organization_name}</div>}
                  {!d.bike_id && <div style={{ fontSize: 10, color: '#f97316', marginTop: 2, paddingLeft: 18 }}>⚠ No bike linked — positions not stored</div>}
                  <div style={{ fontSize: 10, marginTop: 2, paddingLeft: 18, display: 'flex', alignItems: 'center', gap: 6 }}>
                    {d.device_status === 'active' ? (
                      <>
                        <span style={{ color: '#22c55e' }}>● Online · {d.model}</span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 2 }}>
                          {(() => { const io = parseIo(mapD?.io_data); return (<>
                            <DeviceSignalIcon gsm={mapD?.gsm_signal ?? io.gsm} size={11} />
                            <DeviceBatteryIcon battMv={mapD?.battery_mv ?? io.battMv} extMv={mapD?.ext_voltage_mv ?? io.extMv} size={11} />
                            {(mapD?.satellites ?? 0) > 0 && <span style={{ display: 'flex', alignItems: 'center', gap: 2, color: (mapD?.satellites || 0) >= 6 ? '#22c55e' : '#f97316' }}><Satellite size={10} /><span style={{ fontSize: 9 }}>{mapD.satellites}</span></span>}
                          </>); })()}
                        </span>
                      </>
                    ) : d.device_status === 'sleeping' ? (
                      <span style={{ color: '#6366f1' }}>◐ Sleeping · last seen {d.last_seen_at ? fmtSASTshort(d.last_seen_at) : 'never'}</span>
                    ) : (
                      <span style={{ color: 'var(--muted)' }}>Last seen {d.last_seen_at ? fmtSASTshort(d.last_seen_at) : 'never'}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div style={{ padding: '7px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface)', display: 'flex', gap: 12, fontSize: 11, color: 'var(--muted)' }}>
            <span><span style={{ color: '#22c55e', fontWeight: 700 }}>{devices.filter(d => d.device_status === 'active').length}</span> online</span>
            {devices.some(d => d.device_status === 'sleeping') && (
              <span><span style={{ color: '#6366f1', fontWeight: 700 }}>{devices.filter(d => d.device_status === 'sleeping').length}</span> sleeping</span>
            )}
            <span><span style={{ color: 'var(--text)', fontWeight: 600 }}>{devices.length}</span> total</span>
          </div>
        </>}

        {/* ── Health tab ──────────────────────────────────────────── */}
        {sideTab === 'health' && <>
          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)' }}>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>Devices worth a look — battery, signal, GPS fix, connectivity</span>
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {deviceHealth.length === 0 ? (
              <div style={{ padding: '40px 20px', textAlign: 'center' }}>
                <div style={{ fontSize: 36, marginBottom: 10 }}>✅</div>
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>Fleet looks healthy</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>No devices currently need attention</div>
              </div>
            ) : deviceHealth.map(({ device: d, mapD, reasons, signature }) => {
              const worst = reasons.reduce((w, r) => SEVERITY_RANK[r.severity] < SEVERITY_RANK[w.severity] ? r : w, reasons[0]);
              const stripeColor = worst.severity === 'high' ? '#ef4444' : worst.severity === 'medium' ? '#f97316' : '#94a3b8';
              return (
                <div
                  key={d.id}
                  onClick={() => { selectDevice(mapD || d); setSideTab('devices'); }}
                  style={{ padding: '10px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)', borderLeft: `3px solid ${stripeColor}` }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12, flex: 1 }}>{d.label || d.registration || d.imei}</span>
                    <button
                      className="btn btn-sm btn-secondary"
                      style={{ fontSize: 10, padding: '2px 7px', flexShrink: 0 }}
                      title="Clear after reading — reappears if the issue changes"
                      onClick={(e) => clearDeviceHealth(e, d.id, signature)}
                    >Clear</button>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                    {reasons.map((r, i) => (
                      <span key={i} style={{
                        fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 8,
                        color: r.severity === 'high' ? '#ef4444' : r.severity === 'medium' ? '#f97316' : 'var(--muted)',
                        background: r.severity === 'high' ? 'rgba(239,68,68,0.1)' : r.severity === 'medium' ? 'rgba(249,115,22,0.1)' : 'rgba(148,163,184,0.1)',
                      }}>{healthReasonText(r)}</span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>}

        {/* ── Alerts tab ──────────────────────────────────────────── */}
        {sideTab === 'alerts' && <>
          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11, color: 'var(--muted)', flex: 1 }}>Recent events</span>
            {!readOnly && (isOperatorConsole || tierAllows('complete')) && <button className="btn btn-sm btn-secondary" title="Alert settings" onClick={() => openAlertSettings()}><Settings size={11} /></button>}
            {/* Operator-only, whatever the tier. The curfew immobilises bikes
                fleet-wide on a timer; that is a safety decision the platform
                takes, not a switch a customer flips. It also has no
                fleet-scoped endpoint, so for a fleet this opened an empty
                modal whose toggle would have failed. */}
            {tier === null && <button className="btn btn-sm btn-secondary" title="Overnight curfew (00:00–04:00)" onClick={openNightCurfew}><Moon size={11} /></button>}
            <button className="btn btn-sm btn-secondary" onClick={loadAlerts}><RefreshCw size={11} /></button>
            {alerts.some(a => !a.acknowledged_at) && (
              <button className="btn btn-sm btn-secondary" style={{ fontSize: 11 }} onClick={acknowledgeAll}>Ack all</button>
            )}
          </div>
          {/* Filter chips */}
          <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--border)', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {ALERT_FILTER_GROUPS.map(g => (
              <button
                key={g.id}
                onClick={() => setAlertTypeFilter(g.id)}
                style={{
                  fontSize: 10, padding: '2px 8px', borderRadius: 12, border: '1px solid var(--border)',
                  fontWeight: alertTypeFilter === g.id ? 700 : 400,
                  background: alertTypeFilter === g.id ? 'var(--primary)' : 'transparent',
                  color: alertTypeFilter === g.id ? '#fff' : 'var(--muted)',
                  cursor: 'pointer',
                }}
              >{g.label}</button>
            ))}
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {(() => {
              const group = ALERT_FILTER_GROUPS.find(g => g.id === alertTypeFilter);
              const visible = group?.types
                ? alerts.filter(a => group.types.includes(a.alert_type))
                : alerts;
              if (visible.length === 0) return (
                <div style={{ padding: '40px 20px', textAlign: 'center' }}>
                  <BellOff size={28} style={{ color: 'var(--muted)', marginBottom: 8 }} />
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>{alerts.length === 0 ? 'No alerts yet' : 'No alerts in this category'}</div>
                </div>
              );
              return visible.map(a => {
                let payload = {};
                try { payload = JSON.parse(a.payload || '{}'); } catch { /* skip */ }
                const isUnread = !a.acknowledged_at;
                const severity = ALERT_SEVERITY[a.alert_type];
                const isCritical = a.alert_type === 'theft_risk' ? payload.level === 'critical' : severity === 'critical';
                const isDangerZone = payload.zone_type === 'danger';
                const hasLocation = payload.lat && payload.lng;
                const alertLabel = isDangerZone && a.alert_type === 'geofence_enter' ? 'Entered no-go zone'
                  : isDangerZone && a.alert_type === 'geofence_exit' ? 'Left no-go zone'
                  : ALERT_LABELS[a.alert_type] || a.alert_type;
                const alertColor = isDangerZone && (a.alert_type === 'geofence_enter' || a.alert_type === 'geofence_exit')
                  ? '#E53935' : ALERT_COLORS[a.alert_type] || '#94a3b8';
                return (
                  <div
                    key={a.id}
                    onClick={() => {
                      if (hasLocation) setFlyTo([payload.lat, payload.lng]);
                      if (a.device_id) {
                        const dev = mapDevices.find(d => d.id === a.device_id);
                        if (dev) { selectDevice(dev); setSideTab('devices'); }
                      }
                    }}
                    style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', opacity: isUnread ? 1 : 0.55, cursor: hasLocation || a.device_id ? 'pointer' : 'default', borderLeft: `3px solid ${(isCritical || isDangerZone) ? alertColor : 'transparent'}` }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                      <div style={{ width: 8, height: 8, borderRadius: '50%', background: alertColor, flexShrink: 0, marginTop: 3 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <span style={{ fontSize: 12, fontWeight: isUnread ? 700 : 400 }}>{alertLabel}</span>
                          {isCritical && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: alertColor, padding: '0 4px', borderRadius: 4 }}>CRITICAL</span>}
                          {isDangerZone && a.alert_type === 'geofence_enter' && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#E53935', padding: '0 4px', borderRadius: 4 }}>NO-GO</span>}
                          {a.escalated_at && <span title={`Escalated ${fmtSASTtime(a.escalated_at)} — still unacknowledged`} style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#b45309', padding: '0 4px', borderRadius: 4 }}>ESCALATED</span>}
                          <EscalationCountdownBadge alert={a} now={nowTick} />
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 1 }}>
                          {a.bike_registration || `Bike #${a.bike_id}`} · {fmtSASTtime(a.created_at)}
                        </div>
                        {payload.speed_kmh && <div style={{ fontSize: 10, color: alertColor, marginTop: 1 }}>{Math.round(payload.speed_kmh)} km/h{payload.limit_kmh ? ` (limit ${payload.limit_kmh})` : ''}</div>}
                        {payload.geofence_name && a.alert_type !== 'engine_cut_auto' && <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 1 }}>Zone: {payload.geofence_name}</div>}
                        {a.alert_type === 'engine_cut_auto' && <div style={{ fontSize: 10, color: '#7c3aed', marginTop: 1 }}>{payload.queued ? 'Queued — sent only if the tracker reconnects within an hour' : 'Command sent'}{payload.geofence_name ? ` · triggered by: ${payload.geofence_name}` : ''}</div>}
                        {payload.idle_sec && <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 1 }}>Idle: {Math.round(payload.idle_sec / 60)} min</div>}
                        {payload.battery_mv && <div style={{ fontSize: 10, color: '#f97316', marginTop: 1 }}>{Math.round((payload.battery_mv - 3200) / 10)}% battery ({payload.battery_mv} mV)</div>}
                        {a.alert_type === 'theft_risk' && (
                          <>
                            <div style={{ fontSize: 10, color: alertColor, marginTop: 1, fontWeight: 700 }}>Risk score: {payload.score}/100</div>
                            {Array.isArray(payload.reasons) && payload.reasons.length > 0 && (
                              <ul style={{ margin: '2px 0 0', paddingLeft: 14, fontSize: 10, color: 'var(--muted)' }}>
                                {payload.reasons.map((r, i) => <li key={i}>{r}</li>)}
                              </ul>
                            )}
                          </>
                        )}
                        {hasLocation && <div style={{ fontSize: 9, color: 'var(--primary)', marginTop: 1 }}>Tap to view on map</div>}
                      </div>
                      {isUnread && (
                        <button className="btn btn-sm" style={{ padding: '2px 6px', fontSize: 10, flexShrink: 0 }} onClick={e => { e.stopPropagation(); acknowledgeAlert(a.id); }}>Ack</button>
                      )}
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </>}

        {/* ── Geofences tab ────────────────────────────────────────── */}
        {sideTab === 'geofences' && <>
          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11, color: 'var(--muted)', flex: 1 }}>{geofences.length} geofence{geofences.length !== 1 ? 's' : ''}</span>
            <button className="btn btn-sm btn-secondary" onClick={loadGeofences}><RefreshCw size={11} /></button>
            {!readOnly && <button className="btn btn-sm btn-primary" onClick={() => setShowGeoForm(true)}><Plus size={11} /> Add</button>}
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {geofences.length === 0 ? (
              <div style={{ padding: '40px 20px', textAlign: 'center' }}>
                <Shield size={28} style={{ color: 'var(--muted)', marginBottom: 8 }} />
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>No geofences</div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 16, lineHeight: 1.5 }}>Add zones to get entry/exit alerts when bikes cross the boundary</div>
                {!readOnly && <button className="btn btn-sm btn-primary" onClick={() => setShowGeoForm(true)}><Plus size={11} /> Add geofence</button>}
              </div>
            ) : geofences.map(gf => {
              const zt = ZONE_TYPES.find(z => z.value === gf.zone_type) || ZONE_TYPES[0];
              return (
                <div key={gf.id} style={{ padding: '9px 12px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 7, borderLeft: `3px solid ${zt.color}` }}>
                  <div style={{ width: 12, height: 12, borderRadius: '50%', border: `2px solid ${zt.color}`, background: zt.bg, flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{gf.name}</div>
                      <span style={{ fontSize: 8, fontWeight: 700, color: '#fff', background: zt.color, padding: '1px 4px', borderRadius: 3, flexShrink: 0 }}>{zt.badge}</span>
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 1 }}>
                      {gf.polygon_coords ? `Polygon · ${gf.polygon_coords.length} pts` : (gf.radius_m >= 1000 ? `${(gf.radius_m / 1000).toFixed(1)} km radius` : `${gf.radius_m} m radius`)}{gf.bike_registration ? ` · ${gf.bike_registration}` : ' · all bikes'}
                    </div>
                  </div>
                  {!readOnly && (
                    <div style={{ display: 'flex', gap: 3, flexShrink: 0 }}>
                      <button className="btn btn-sm" style={{ padding: '2px 5px', fontSize: 10, color: '#7c3aed', borderColor: '#7c3aed', background: 'transparent', minWidth: 0 }}
                        onClick={() => drawPolygonForGeofence(gf)} title="Draw polygon outline">
                        <Pencil size={10} />
                      </button>
                      <button className="btn btn-sm" style={{ padding: '2px 4px', opacity: 0.5, background: 'transparent', minWidth: 0 }}
                        onClick={() => deleteGeofence(gf.id)} title="Delete"><Trash2 size={10} /></button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>}
      </div>

      {/* ── Map ────────────────────────────────────────────────────── */}
      <div style={{ flex: 1, position: 'relative', isolation: 'isolate' }}>

        {pickingCenter && (
          <div style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1100, background: '#1E88D1', color: '#fff', padding: '7px 14px', textAlign: 'center', fontSize: 12, fontWeight: 600 }}>
            Click the map to set the geofence center &nbsp;·&nbsp; Press Esc to cancel
          </div>
        )}

        {drawingPolygon && (
          <div style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1100, background: '#7c3aed', color: '#fff', padding: '7px 14px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>
              {polygonPoints.length === 0 ? 'Click to start drawing the zone outline' : `${polygonPoints.length} point${polygonPoints.length !== 1 ? 's' : ''} — double-click or press Done to finish`}
            </span>
            {polygonPoints.length > 0 && (
              <button onClick={undoPolygonPoint} style={{ background: 'rgba(255,255,255,.2)', border: 'none', color: '#fff', fontSize: 11, padding: '2px 8px', borderRadius: 4, cursor: 'pointer' }}>Undo</button>
            )}
            {polygonPoints.length >= 3 && (
              <button onClick={finishPolygon} style={{ background: '#fff', border: 'none', color: '#7c3aed', fontSize: 11, fontWeight: 700, padding: '2px 10px', borderRadius: 4, cursor: 'pointer' }}>Done</button>
            )}
            <button onClick={() => { setDrawingPolygon(false); setPolygonPoints([]); setShowGeoForm(true); }} style={{ background: 'rgba(255,255,255,.15)', border: 'none', color: '#fff', fontSize: 11, padding: '2px 8px', borderRadius: 4, cursor: 'pointer' }}>Cancel</button>
          </div>
        )}

        <MapContainer center={[-26.2, 28.0]} zoom={10} zoomControl={!isMobile} style={{ height: '100%', width: '100%', cursor: pickingCenter || drawingPolygon ? 'crosshair' : undefined }}>
          <TileLayer key={tileMode} {...TILES[tileMode]} />
          {flyTo && <FlyTo position={flyTo} bottomInset={isMobile && selected ? SHEET_HALF_SHARE : 0} />}
          <FitBounds trigger={fitTrigger} positions={allPositions} />
          {pickingCenter && <MapClickHandler onMapClick={handleMapClick} />}
          {drawingPolygon && <PolygonDrawer onAddPoint={addPolygonPoint} onFinish={finishPolygon} />}

          {/* Polygon being drawn — live preview */}
          {drawingPolygon && polygonPoints.length >= 2 && (
            <Polygon positions={polygonPoints} pathOptions={{ color: '#7c3aed', fillColor: '#7c3aed', fillOpacity: 0.08, weight: 2, dashArray: '6 4' }} />
          )}
          {drawingPolygon && polygonPoints.map((p, i) => (
            <CircleMarker key={i} center={p} radius={5} pathOptions={{ color: '#7c3aed', fillColor: '#fff', fillOpacity: 1, weight: 2 }} />
          ))}

          {/* Geofence zones (polygon or circle) */}
          {geofences.map(gf => {
            const zt = ZONE_TYPES.find(z => z.value === gf.zone_type) || ZONE_TYPES[0];
            const color = gf.color || zt.color;
            const isSolid = gf.zone_type === 'danger' || gf.zone_type === 'warning';
            const popup = (
              <Popup>
                <div style={{ color: zt.color, fontWeight: 700, fontSize: 11, marginBottom: 4 }}>{zt.badge}: {zt.label}</div>
                <strong>{gf.name}</strong><br />
                {gf.polygon_coords ? `Polygon · ${gf.polygon_coords.length} points` : (gf.radius_m >= 1000 ? `Radius: ${(gf.radius_m / 1000).toFixed(1)} km` : `Radius: ${gf.radius_m} m`)}
                {gf.bike_registration ? <><br />Bike: {gf.bike_registration}</> : ''}
              </Popup>
            );
            const opts = { color, fillColor: color, fillOpacity: isSolid ? 0.13 : 0.07, weight: isSolid ? 2.5 : 2, dashArray: isSolid ? undefined : '6 4' };
            if (gf.polygon_coords && Array.isArray(gf.polygon_coords) && gf.polygon_coords.length >= 3) {
              return <Polygon key={gf.id} positions={gf.polygon_coords} pathOptions={opts}>{popup}</Polygon>;
            }
            if (!gf.lat || !gf.lng) return null;
            return <Circle key={gf.id} center={[gf.lat, gf.lng]} radius={gf.radius_m} pathOptions={opts}>{popup}</Circle>;
          })}

          {/* Device markers — clustered once the fleet's dense enough that
              individual markers start overlapping; clustering switches off
              again past zoom 16, where seeing exact positions matters more. */}
          <MarkerClusterGroup chunkedLoading maxClusterRadius={50} disableClusteringAtZoom={16}>
          {mapDevices.map(d => d.lat && d.lng ? (
            <Marker key={d.id} position={[d.lat, d.lng]} icon={deviceIcon(d)} eventHandlers={{ click: () => selectDevice(d) }}>
              <Popup>
                <strong>{d.label || d.registration || d.imei}</strong><br />
                {d.organization_name && <><span style={{ color: '#1E88D1' }}>{d.organization_name}</span><br /></>}
                {d.bike_model} {d.registration}<br />
                {d.device_status === 'active' ? (
                  <>🟢 Online<br />{Math.round(d.speed_kmh || 0)} km/h · {d.heading || 0}° · {d.satellites || '?'} sats</>
                ) : d.device_status === 'sleeping' ? '🟣 Sleeping' : '⚫ Offline'}<br />
                {d.last_location_at ? fmtSAST(d.last_location_at) : '—'}
                {(d.risk_level === 'critical' || d.risk_level === 'elevated') && (
                  <>
                    <br /><span style={{ color: d.risk_level === 'critical' ? '#dc2626' : '#f59e0b', fontWeight: 700 }}>
                      ⚠ AI risk {d.risk_score}/100
                    </span>
                    {d.risk_reasons?.length > 0 && (
                      <ul style={{ margin: '2px 0 0', paddingLeft: 16, fontSize: 11 }}>
                        {d.risk_reasons.map((r, i) => <li key={i}>{r}</li>)}
                      </ul>
                    )}
                  </>
                )}
              </Popup>
            </Marker>
          ) : null)}
          </MarkerClusterGroup>

          <SpeedTrail positions={trail} />
          {trail.length > 0 && (
            <Marker position={[trail[0].lat, trail[0].lng]} icon={makeIcon('#1E88D1')}>
              <Popup>Trail start</Popup>
            </Marker>
          )}
          {trail.length > 1 && (
            <Marker position={[trail[trail.length - 1].lat, trail[trail.length - 1].lng]} icon={deviceIcon(selectedMapDevice || {})}>
              <Popup>Latest position</Popup>
            </Marker>
          )}

          {/* ── Trip preview (static route) ──────────────────── */}
          {previewRoute.length > 1 && (
            <Polyline positions={previewRoute} color="#1E88D1" weight={3} opacity={0.7} dashArray="8 6" />
          )}

          {/* ── Trip replay overlays ─────────────────────────── */}
          {replayPings.length > 0 && (() => {
            const cur = replayPings[replayIdx];
            const fullRoute = replayPings.map(p => [p.lat, p.lng]);
            const played    = replayPings.slice(0, replayIdx + 1);
            return (<>
              {/* Full route faint */}
              <Polyline positions={fullRoute} color="#94a3b8" weight={3} opacity={0.35} />
              {/* Played portion speed-coloured */}
              <SpeedTrail positions={played} />
              {/* Moving marker */}
              {cur && <Marker position={[cur.lat, cur.lng]} icon={makeReplayMarkerIcon(speedColor(cur.speed_kmh))} />}
              {/* Camera follow */}
              <ReplayCamera
                position={cur ? [cur.lat, cur.lng] : null}
                follow={replayFollow}
                active={!!replayTrip}
              />
            </>);
          })()}
        </MapContainer>

        {/* Phone: open the list, with live status and unread alerts at a glance */}
        {isMobile && (
          <div style={{ position: 'absolute', top: 10, left: 10, zIndex: 1000, display: 'flex', gap: 6, alignItems: 'center' }}>
            <button className="btn btn-sm btn-secondary"
              style={{ padding: '8px 12px', fontSize: 13, background: 'var(--surface)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 6, boxShadow: '0 2px 10px rgba(0,0,0,.35)' }}
              onClick={() => setMobileView('list')}>
              <ListIcon size={15} /> Devices
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>{devices.length}</span>
            </button>
            <button className="btn btn-sm btn-secondary"
              style={{ padding: '8px 10px', fontSize: 13, background: 'var(--surface)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 6, boxShadow: '0 2px 10px rgba(0,0,0,.35)' }}
              onClick={() => { setSideTab('alerts'); setAlertsUnread(0); loadAlerts(); setMobileView('list'); }}
              aria-label="Alerts">
              <Bell size={15} />
              {alertsUnread ? <span style={{ background: '#ef4444', color: '#fff', borderRadius: 8, fontSize: 10, padding: '0 5px', fontWeight: 700, lineHeight: '16px' }}>{alertsUnread}</span> : null}
            </button>
            <span style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '6px 8px' }}>
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: sseOnline ? '#22c55e' : '#94a3b8' }} />
              <span style={{ fontSize: 10, color: 'var(--muted)', fontWeight: 600 }}>{sseOnline ? 'LIVE' : 'offline'}</span>
            </span>
          </div>
        )}

        {/* Map controls */}
        <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 1000, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <button
            className="btn btn-sm btn-secondary"
            style={{ fontSize: 11, padding: '6px 10px', background: 'var(--surface)', border: '1px solid var(--border)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', gap: 6 }}
            onClick={() => setTileMode(m => m === 'street' ? 'satellite' : 'street')}
          >
            <Layers size={13} />{isMobile ? '' : (tileMode === 'street' ? 'Satellite' : 'Street')}
          </button>
          {allPositions.length > 0 && (
            <button
              className="btn btn-sm btn-secondary"
              style={{ fontSize: 11, padding: '6px 10px', background: 'var(--surface)', border: '1px solid var(--border)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', gap: 6 }}
              onClick={() => setFitTrigger(t => t + 1)}
            >
              <Maximize2 size={13} />{isMobile ? '' : 'Fit all'}
            </button>
          )}
          {isMobile && (
            <button
              className="btn btn-sm btn-secondary"
              style={{ fontSize: 11, padding: '6px 10px', background: 'var(--surface)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 6 }}
              onClick={() => setShowLegend(v => !v)} aria-expanded={showLegend}>
              <Info size={13} />
            </button>
          )}
        </div>

        {/* Legend */}
        {(!isMobile || showLegend) && <div onClick={() => isMobile && setShowLegend(false)} style={{ position: 'absolute', ...(isMobile ? { top: 150, right: 10 } : { bottom: 30, right: 10 }), zIndex: 1000, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', fontSize: 11, backdropFilter: 'blur(8px)' }}>
          <div style={{ fontWeight: 700, color: 'var(--muted)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 6 }}>Markers</div>
          {[['#22c55e', 'Online · ignition on'], ['#f97316', 'Online · idle'], ['#6366f1', 'Sleeping'], ['#94a3b8', 'Offline']].map(([c, l]) => (
            <div key={l} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
              <div style={{ width: 10, height: 10, borderRadius: '50%', background: c, flexShrink: 0 }} />{l}
            </div>
          ))}
          <div style={{ fontWeight: 700, color: 'var(--muted)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '.5px', marginTop: 8, marginBottom: 5 }}>Trail speed</div>
          {[['#94a3b8', '< 5 km/h'], ['#22c55e', '5–30'], ['#f97316', '30–70'], ['#ef4444', '> 70']].map(([c, l]) => (
            <div key={l} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
              <div style={{ width: 18, height: 3, background: c, flexShrink: 0, borderRadius: 2 }} />{l}
            </div>
          ))}
        </div>}

        {/* ── Replay control bar ──────────────────────────────────── */}
        {replayTrip && (() => {
          const cur     = replayPings[replayIdx];
          const first   = replayPings[0];
          const last    = replayPings[replayPings.length - 1];
          const elapsed = cur && first ? new Date(cur.recorded_at) - new Date(first.recorded_at) : 0;
          const total   = first && last ? new Date(last.recorded_at) - new Date(first.recorded_at) : 0;
          const kmh     = Math.round(cur?.speed_kmh || 0);
          return (
            <div style={{
              position: 'absolute', bottom: isMobile && selectedDevice ? `calc(${SHEET_HEIGHTS[sheetSize]} + 10px)` : 36, left: 12, right: 12, zIndex: 1100,
              background: 'rgba(15,15,20,.88)', backdropFilter: 'blur(10px)',
              borderRadius: 12, padding: '10px 14px', color: '#fff',
              boxShadow: '0 4px 24px rgba(0,0,0,.5)',
              display: 'flex', flexDirection: 'column', gap: 8,
            }}>
              {/* Top row: title + speed badge + close */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                <span style={{ fontWeight: 700, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  Trip replay · {fmtSAST(replayTrip.started_at)}
                </span>
                <span style={{ fontSize: 11, background: speedColor(cur?.speed_kmh), color: '#fff', borderRadius: 6, padding: '1px 7px', fontWeight: 700, minWidth: 40, textAlign: 'center' }}>
                  {kmh} km/h
                </span>
                <button onClick={stopReplay} style={{ background: 'rgba(255,255,255,.12)', border: 'none', borderRadius: 6, color: '#fff', cursor: 'pointer', padding: '3px 6px', display: 'flex', alignItems: 'center' }}>
                  <X size={13} />
                </button>
              </div>
              {/* Scrubber */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', color: '#a0aec0', minWidth: 42 }}>{fmtReplayTime(elapsed)}</span>
                <input
                  type="range" min={0} max={replayPings.length - 1} value={replayIdx}
                  onChange={e => { setReplayPlaying(false); setReplayIdx(Number(e.target.value)); }}
                  style={{ flex: 1, accentColor: '#1E88D1', cursor: 'pointer' }}
                />
                <span style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', color: '#a0aec0', minWidth: 42, textAlign: 'right' }}>{fmtReplayTime(total)}</span>
              </div>
              {/* Bottom row: controls */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button onClick={() => { setReplayIdx(0); setReplayPlaying(false); }}
                  style={{ background: 'rgba(255,255,255,.1)', border: 'none', borderRadius: 6, color: '#fff', cursor: 'pointer', padding: '5px 8px', display: 'flex', alignItems: 'center' }}>
                  <SkipBack size={13} />
                </button>
                <button onClick={() => setReplayPlaying(p => !p)}
                  style={{ background: '#1E88D1', border: 'none', borderRadius: 6, color: '#fff', cursor: 'pointer', padding: '5px 12px', display: 'flex', alignItems: 'center', gap: 4, fontWeight: 700, fontSize: 12 }}>
                  {replayPlaying ? <><Pause size={13} /> Pause</> : <><Play size={13} /> Play</>}
                </button>
                <div style={{ display: 'flex', gap: 3, marginLeft: 4 }}>
                  {[1, 5, 20, 60].map(s => (
                    <button key={s} onClick={() => setReplaySpeed(s)}
                      style={{ background: replaySpeed === s ? '#1E88D1' : 'rgba(255,255,255,.1)', border: 'none', borderRadius: 5, color: '#fff', cursor: 'pointer', padding: '4px 7px', fontSize: 11, fontWeight: 700 }}>
                      {s}×
                    </button>
                  ))}
                </div>
                <div style={{ flex: 1 }} />
                <button onClick={() => setReplayFollow(f => !f)}
                  style={{ background: replayFollow ? 'rgba(34,197,94,.25)' : 'rgba(255,255,255,.1)', border: replayFollow ? '1px solid rgba(34,197,94,.5)' : '1px solid transparent', borderRadius: 6, color: replayFollow ? '#22c55e' : '#a0aec0', cursor: 'pointer', padding: '4px 9px', fontSize: 11, fontWeight: 600 }}>
                  <Navigation size={11} style={{ display: 'inline', marginRight: 3, verticalAlign: 'middle' }} />
                  Follow
                </button>
              </div>
            </div>
          );
        })()}
      </div>

      {/* ── Device detail panel ──────────────────────────────────────── */}
      {selectedDevice && (
        <div style={isMobile
          ? { ...sheetStyle(SHEET_HEIGHTS[sheetSize]), overflowY: sheetSize === 'peek' ? 'hidden' : 'auto' }
          : { width: 380, minWidth: 380, display: 'flex', flexDirection: 'column', borderLeft: '1px solid var(--border)', background: 'var(--surface-2)', overflowY: 'auto' }}>

          {isMobile && <SheetHandle size={sheetSize} onChange={setSheetSize} />}

          {/* Device header */}
          <div style={{ padding: isMobile ? '6px 14px 14px' : 14, borderBottom: '1px solid var(--border)', background: 'var(--surface)', position: 'sticky', top: isMobile ? 26 : 0, zIndex: 2 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                  <DeviceStatusIcon status={selectedDevice.device_status} size={13} />
                  <span style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedDevice.label || selectedDevice.registration || selectedDevice.imei}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'monospace', marginBottom: 1 }}>{selectedDevice.imei}</div>
                <div style={{ fontSize: 11, color: 'var(--muted)' }}>{selectedDevice.model}{selectedDevice.registration ? ` · ${selectedDevice.registration}` : ''}</div>
                <div style={{ fontSize: 11, marginTop: 4 }}>
                  {selectedDevice.device_status === 'active'
                    ? <span style={{ color: '#22c55e', fontWeight: 600 }}>● Online</span>
                    : selectedDevice.device_status === 'sleeping'
                    ? <span style={{ color: '#6366f1', fontWeight: 600 }}>◐ Sleeping · last seen {selectedDevice.last_seen_at ? fmtSAST(selectedDevice.last_seen_at) : 'never'}</span>
                    : <span style={{ color: 'var(--muted)' }}>Offline · last seen {selectedDevice.last_seen_at ? fmtSAST(selectedDevice.last_seen_at) : 'never'}</span>}
                </div>
              </div>
              {!readOnly && <>
                <button className="btn btn-sm btn-secondary" style={{ padding: '3px 6px', flexShrink: 0 }}
                  title="Alert settings for this device"
                  onClick={() => openAlertSettings(selectedDevice.id)}>
                  <Bell size={12} />
                </button>
                <button className="btn btn-sm btn-secondary" style={{ padding: '3px 6px', flexShrink: 0 }}
                  title="Edit device"
                  onClick={() => {
                    setEditDeviceForm({ model: selectedDevice.model || 'FMB920', label: selectedDevice.label || '', bike_id: selectedDevice.bike_id || null, speed_limit_kmh: selectedDevice.speed_limit_kmh || 120 });
                    setShowEditDevice(true);
                  }}>
                  <Pencil size={12} />
                </button>
              </>}
              <button className="btn btn-sm btn-secondary" style={{ padding: '3px 6px', flexShrink: 0 }}
                onClick={() => { setSelected(null); setTrail([]); setCommands([]); setAddress(null); setTrips([]); setDayPings([]); }} title="Close">
                <X size={12} />
              </button>
            </div>

            {/* Detail tabs */}
            <div style={{ display: 'flex', marginTop: 10, marginBottom: -14, marginLeft: -14, marginRight: -14, borderTop: '1px solid var(--border)', paddingTop: 2 }}>
              {[
                ['activity', 'Activity'],
                ['trips', 'Trips'],
                ['bike', 'Bike'],
                ['driver', 'Driver'],
                ['history', 'History'],
                // Notes are the workshop's channel — a job card in prose.
                ...(tierAllows('workshop') ? [['notes', 'Notes']] : []),
                ...(!readOnly ? [['info', 'Controls']] : []),
              ].map(([tab, label]) => (
                <button
                  key={tab}
                  onClick={() => {
                    setDetailTab(tab);
                    if (tab === 'trips' && selectedDevice.bike_id) loadTrips(selectedDevice.bike_id);
                    if (tab === 'history' && selectedDevice.bike_id) loadBikeAlertHistory(selectedDevice.bike_id);
                    if (tab === 'notes' && selectedDevice.bike_id) loadBikeNotes(selectedDevice.bike_id);
                  }}
                  style={{
                    flex: 1, padding: '6px 8px 8px', fontSize: 11,
                    fontWeight: detailTab === tab ? 700 : 400,
                    color: detailTab === tab ? 'var(--primary)' : 'var(--muted)',
                    background: 'none', border: 'none',
                    borderBottom: detailTab === tab ? '2px solid var(--primary)' : '2px solid transparent',
                    cursor: 'pointer',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* ── Activity tab ─────────────────────────────────────── */}
          {detailTab === 'activity' && (() => {
            const io     = parseIo(selectedMapDevice?.io_data);
            const gsm    = selectedMapDevice?.gsm_signal    ?? io.gsm;
            const battMv = selectedMapDevice?.battery_mv    ?? io.battMv;
            const extMv  = selectedMapDevice?.ext_voltage_mv ?? io.extMv;
            const ts     = selectedMapDevice?.last_location_at;
            // Recent-items list only (capped at 30 total) — totals come from activityStats, not this filter
            const todayTrips = trips.filter(t => todayInSAST() === new Date(t.started_at).toLocaleDateString('en-CA', SAST));
            const todayStr = todayInSAST();
            // "External Battery" is really the live voltage on the bike's electrical
            // line, not a charge level — it reads ~0 the instant the ignition goes
            // off (nothing wrong, just unpowered) and jumps to 100% once the engine's
            // running and the alternator kicks in. A raw percentage while parked reads
            // exactly like "critically low battery" when it means nothing at all, so —
            // matching the >9000mV "has real external power" convention already used
            // elsewhere (DeviceBatteryIcon, the compact power card, tripService's
            // onExternalPower) — only show a percentage when that power is actually
            // present; otherwise show "Off" rather than an alarming false 0%.
            const extPowered = extMv != null && extMv > 9000;
            const telemetryRows = [
              {
                icon: !extPowered
                  ? <Battery size={18} color="var(--muted)" />
                  : extBattPct(extMv) <= 20
                    ? <BatteryLow size={18} color="#ef4444" />
                    : extBattPct(extMv) <= 50
                      ? <BatteryMedium size={18} color="#f97316" />
                      : extBattPct(extMv) <= 80
                        ? <BatteryFull size={18} color="#eab308" />
                        : <BatteryFull size={18} color="#22c55e" />,
                value: extMv == null ? null : (extPowered ? `${extBattPct(extMv)}%` : 'Off'),
                label: 'External Battery',
                show: extMv != null,
              },
              {
                icon: battMv != null && battPct(battMv) <= 20
                  ? <BatteryLow size={18} color="#ef4444" />
                  : battMv != null && battPct(battMv) <= 50
                    ? <BatteryMedium size={18} color="#f97316" />
                    : battMv != null && battPct(battMv) <= 80
                      ? <BatteryFull size={18} color="#eab308" />
                      : <BatteryFull size={18} color="#22c55e" />,
                value: battMv != null ? `${battPct(battMv)}%` : null,
                label: 'Internal Battery',
                show: battMv != null,
              },
              {
                icon: <Satellite size={18} color={(selectedMapDevice?.satellites || 0) >= 6 ? '#22c55e' : '#f97316'} />,
                value: selectedMapDevice?.satellites ?? null,
                label: 'Satellite Count',
                show: selectedMapDevice?.satellites != null,
              },
              {
                icon: <DeviceSignalIcon gsm={gsm} size={18} />,
                value: gsm != null ? `${gsm}` : null,
                label: 'GSM Signal Strength',
                show: gsm != null,
              },
            ].filter(r => r.show);

            return (
              <div>
                {/* Telemetry rows */}
                <div style={{ borderBottom: '1px solid var(--border)' }}>
                  {telemetryRows.length === 0 ? (
                    <div style={{ padding: '16px 14px', fontSize: 12, color: 'var(--muted)' }}>
                      No telemetry data yet — waiting for the device to send a ping.
                    </div>
                  ) : telemetryRows.map((row, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 14px', borderBottom: i < telemetryRows.length - 1 ? '1px solid var(--border)' : 'none' }}>
                      <div style={{ width: 32, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{row.icon}</div>
                      <div style={{ width: 44, fontWeight: 700, fontSize: 15, flexShrink: 0 }}>{row.value}</div>
                      <div style={{ flex: 1, fontSize: 13, fontWeight: 600 }}>{row.label}</div>
                      <div style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>{ts ? fmtSASTtime(ts) : '—'}</div>
                    </div>
                  ))}
                </div>

                {/* Rider + location + odometer */}
                <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 7 }}>
                  {selectedMapDevice?.rider_name && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Activity size={14} style={{ color: 'var(--primary)', flexShrink: 0 }} />
                      <span style={{ fontSize: 13, fontWeight: 600 }}>{selectedMapDevice.rider_name}</span>
                    </div>
                  )}
                  {ts && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Clock size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{fmtSAST(ts)}</span>
                    </div>
                  )}
                  {(address || (selectedMapDevice?.lat && selectedMapDevice?.lng)) && (
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                      <MapPin size={14} style={{ color: 'var(--primary)', flexShrink: 0, marginTop: 2 }} />
                      <div>
                        <div style={{ fontSize: 12, lineHeight: 1.4 }}>{address || 'Resolving address…'}</div>
                        {selectedMapDevice?.lat && (
                          <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'monospace', marginTop: 2 }}>
                            [{selectedMapDevice.lat.toFixed(4)}, {selectedMapDevice.lng.toFixed(4)}]
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                  {selectedMapDevice?.odometer_km != null && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 2 }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600 }}>
                        <Route size={13} style={{ color: 'var(--muted)' }} />{Number(selectedMapDevice.odometer_km).toLocaleString()} km
                      </span>
                    </div>
                  )}
                </div>

                {/* Today's activity */}
                <div style={{ padding: '10px 14px' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                    Today's activity
                    <button className="btn btn-sm" style={{ padding: '1px 5px', marginLeft: 'auto', background: 'transparent' }}
                      onClick={() => selectedDevice.bike_id && loadTrips(selectedDevice.bike_id)}><RefreshCw size={10} /></button>
                  </div>
                  {!selectedDevice.bike_id ? (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>No bike assigned to this device.</div>
                  ) : trips.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>No trips loaded — select this device to load trips.</div>
                  ) : !activityStats || activityStats.today.trips === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>No trips recorded today.</div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, color: '#22c55e' }}>
                          <Route size={12} />{activityStats.today.km.toFixed(1)} km
                        </span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}>
                          <Clock size={12} />{fmtDuration(activityStats.today.sec)}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>
                          {activityStats.today.trips} trip{activityStats.today.trips !== 1 ? 's' : ''}
                        </span>
                      </div>
                      {todayTrips.slice(0, 5).map(t => {
                        const ongoing = !t.ended_at;
                        return (
                          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', borderTop: '1px solid var(--border)', fontSize: 11 }}>
                            <div style={{ width: 8, height: 8, borderRadius: '50%', background: ongoing ? '#22c55e' : 'var(--muted)', flexShrink: 0 }} />
                            <span style={{ color: 'var(--muted)', minWidth: 42 }}>{fmtSASTtime(t.started_at)}</span>
                            <span style={{ flex: 1, color: 'var(--text)', fontWeight: 600 }}>{t.distance_km != null ? `${Number(t.distance_km).toFixed(1)} km` : '—'}</span>
                            <span style={{ color: 'var(--muted)' }}>{fmtDuration(t.duration_sec)}</span>
                            {ongoing && <span style={{ fontSize: 9, fontWeight: 700, color: '#22c55e', background: 'rgba(34,197,94,.12)', padding: '1px 5px', borderRadius: 6 }}>live</span>}
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>

                {/* Weekly summary — from a dedicated SQL aggregate (unaffected by the
                    30-trip cap on the recent-trips list above), Monday-start in SAST */}
                {activityStats && activityStats.week.trips > 0 && (
                  <div style={{ padding: '10px 14px', borderTop: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>This week</div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, color: 'var(--primary)' }}>
                        <Route size={12} />{activityStats.week.km.toFixed(1)} km
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}>
                        <Clock size={12} />{fmtDuration(activityStats.week.sec)}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}>
                        <Gauge size={12} />top {Math.round(activityStats.week.top_speed_kmh)} km/h
                      </span>
                      <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>
                        {activityStats.week.trips} trip{activityStats.week.trips !== 1 ? 's' : ''}
                      </span>
                    </div>
                  </div>
                )}

                {/* Location ping log */}
                <div style={{ padding: '10px 14px', borderTop: '1px solid var(--border)' }}>
                  {/* Header row: label + count + refresh */}
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                    Location pings
                    <span style={{ marginLeft: 2, fontSize: 10, fontWeight: 600, color: 'var(--muted)', background: 'var(--surface2)', padding: '0 5px', borderRadius: 8 }}>
                      {pingDateLoading ? '…' : dayPings.length}
                    </span>
                    <button className="btn btn-sm" style={{ padding: '1px 5px', marginLeft: 'auto', background: 'transparent' }}
                      onClick={() => loadDayPings(selected, pingDate)} title="Refresh pings">
                      <RefreshCw size={10} />
                    </button>
                  </div>
                  {/* Day navigation */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 8 }}>
                    <button className="btn btn-sm btn-secondary" style={{ padding: '2px 7px', fontSize: 11 }}
                      onClick={() => {
                        const d = new Date(pingDate + 'T12:00:00+02:00');
                        d.setDate(d.getDate() - 1);
                        setPingDate(d.toLocaleDateString('en-CA', SAST));
                      }}>‹</button>
                    <span style={{ flex: 1, textAlign: 'center', fontSize: 12, fontWeight: 600 }}>{fmtPingDate(pingDate)}</span>
                    <button className="btn btn-sm btn-secondary" style={{ padding: '2px 7px', fontSize: 11 }}
                      disabled={pingDate >= todayStr}
                      onClick={() => {
                        const d = new Date(pingDate + 'T12:00:00+02:00');
                        d.setDate(d.getDate() + 1);
                        const next = d.toLocaleDateString('en-CA', SAST);
                        setPingDate(next > todayStr ? todayStr : next);
                      }}>›</button>
                    {pingDate !== todayStr && (
                      <button className="btn btn-sm" style={{ padding: '2px 7px', fontSize: 10, background: 'transparent', color: 'var(--primary)', marginLeft: 2 }}
                        onClick={() => setPingDate(todayStr)}>Today</button>
                    )}
                  </div>
                  {pingDateLoading ? (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>Loading…</div>
                  ) : dayPings.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>No pings recorded on this day.</div>
                  ) : (
                    <div style={{ maxHeight: 220, overflowY: 'auto', overflowX: 'hidden' }}>
                      {dayPings.slice(0, 200).map((p, i) => {
                        const ignOn = p.ignition === 1 || p.ignition === true;
                        const spd = p.speed_kmh != null ? Math.round(p.speed_kmh) : null;
                        return (
                          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 0', borderTop: i > 0 ? '1px solid var(--border)' : 'none', fontSize: 11 }}>
                            <div style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: ignOn ? '#22c55e' : 'var(--muted)' }} title={ignOn ? 'Ignition on' : 'Ignition off'} />
                            <span style={{ color: 'var(--muted)', minWidth: 58, flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{fmtSASTtime(p.recorded_at)}</span>
                            <span style={{ flex: 1, fontFamily: 'monospace', fontSize: 10, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {p.lat?.toFixed(5)}, {p.lng?.toFixed(5)}
                            </span>
                            {spd != null && (
                              <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 700, color: spd > 60 ? '#f97316' : spd > 0 ? 'var(--text)' : 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                                {spd} km/h
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {dayPings.length > 200 && (
                        <div style={{ fontSize: 11, color: 'var(--muted)', padding: '4px 0', textAlign: 'center' }}>
                          Showing 200 of {dayPings.length} pings
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* ── Bike tab ─────────────────────────────────────────── */}
          {detailTab === 'bike' && (
            <div style={{ padding: '14px' }}>
              {!selectedDevice.bike_id ? (
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>No bike linked to this device.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                  {[
                    { label: 'Registration', value: selectedDevice.registration },
                    { label: 'Make', value: selectedDevice.make },
                    { label: 'Model', value: selectedDevice.bike_model },
                    { label: 'Year', value: selectedDevice.bike_year },
                    { label: 'Colour', value: selectedDevice.bike_color },
                    { label: 'VIN', value: selectedDevice.bike_vin, mono: true },
                  ].map(({ label, value, mono }) => (
                    <div key={label} style={{ display: 'flex', alignItems: 'baseline', padding: '10px 0', borderBottom: '1px solid var(--border)', gap: 12 }}>
                      <span style={{ fontSize: 11, color: 'var(--muted)', width: 90, flexShrink: 0, textTransform: 'uppercase', letterSpacing: '.4px' }}>{label}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, fontFamily: mono ? 'monospace' : undefined, wordBreak: 'break-all' }}>{value || '—'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ── Driver tab ───────────────────────────────────────── */}
          {detailTab === 'driver' && (
            <div style={{ padding: '14px' }}>
              {!selectedDevice.rider_name ? (
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>No active rider assigned to this bike.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                  {[
                    { label: 'Full name', value: selectedDevice.rider_name },
                    { label: 'Phone', value: selectedDevice.rider_phone },
                    { label: 'Address', value: selectedDevice.rider_address },
                    { label: 'City', value: selectedDevice.rider_city },
                  ].map(({ label, value }) => (
                    <div key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '10px 0', borderBottom: '1px solid var(--border)', gap: 12 }}>
                      <span style={{ fontSize: 11, color: 'var(--muted)', width: 90, flexShrink: 0, textTransform: 'uppercase', letterSpacing: '.4px', paddingTop: 1 }}>{label}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.4, wordBreak: 'break-word' }}>{value || '—'}</span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', alignItems: 'flex-start', padding: '10px 0', gap: 12 }}>
                    <span style={{ fontSize: 11, color: 'var(--muted)', width: 90, flexShrink: 0, textTransform: 'uppercase', letterSpacing: '.4px', paddingTop: 1 }}>Address check</span>
                    {(() => {
                      const status = selectedDevice.rider_address_match_status;
                      const cfg = status === 'match'
                        ? { icon: <CheckCircle size={13} color="#22c55e" />, text: 'Matches overnight parking location', color: '#22c55e' }
                        : status === 'mismatch'
                          ? { icon: <AlertCircle size={13} color="#f97316" />, text: "Bike's overnight location differs from address on file", color: '#f97316' }
                          : { icon: <XCircle size={13} color="var(--muted)" />, text: 'Not enough overnight parking data yet', color: 'var(--muted)' };
                      return (
                        <span style={{ fontSize: 12, fontWeight: 600, lineHeight: 1.4, color: cfg.color, display: 'flex', alignItems: 'flex-start', gap: 5 }}>
                          <span style={{ flexShrink: 0, marginTop: 2 }}>{cfg.icon}</span>
                          {cfg.text}
                        </span>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── History tab (per-bike alert history) ───────────────── */}
          {detailTab === 'history' && (
            <div style={{ padding: '10px 14px' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 10, display: 'flex', alignItems: 'center' }}>
                Alert history
                <button className="btn btn-sm" style={{ padding: '1px 5px', marginLeft: 'auto', background: 'transparent' }}
                  onClick={() => selectedDevice.bike_id && loadBikeAlertHistory(selectedDevice.bike_id)}><RefreshCw size={10} /></button>
              </div>
              {!selectedDevice.bike_id ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>This device has no bike assigned.</div>
              ) : loadingBikeAlertHistory ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>Loading…</div>
              ) : bikeAlertHistory.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>No alerts recorded for this bike yet.</div>
              ) : bikeAlertHistory.map(a => {
                const severity = ALERT_SEVERITY[a.alert_type];
                const isCritical = severity === 'critical';
                const color = ALERT_COLORS[a.alert_type] || '#94a3b8';
                const label = ALERT_LABELS[a.alert_type] || a.alert_type;
                return (
                  <div key={a.id} style={{ marginBottom: 8, padding: '9px 10px', background: 'var(--surface)', borderRadius: 8, border: '1px solid var(--border)', borderLeft: `3px solid ${color}` }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, flex: 1 }}>{label}</span>
                      {isCritical && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: color, padding: '0 4px', borderRadius: 4 }}>CRITICAL</span>}
                      {a.escalated_at && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#b45309', padding: '0 4px', borderRadius: 4 }}>ESCALATED</span>}
                      <EscalationCountdownBadge alert={a} now={nowTick} />
                      {a.resolved_at
                        ? <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)', border: '1px solid var(--border)', padding: '0 5px', borderRadius: 4 }}>CLOSED</span>
                        : <span style={{ fontSize: 9, fontWeight: 700, color: '#f97316', border: '1px solid #f97316', padding: '0 5px', borderRadius: 4 }}>OPEN</span>}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 3 }}>{fmtSAST(a.created_at)}</div>
                    {a.resolution_comment && (
                      <div style={{ fontSize: 11, color: 'var(--text)', marginTop: 5, padding: '6px 8px', background: 'var(--surface-2)', borderRadius: 6 }}>
                        {a.resolved_by_name ? `${a.resolved_by_name}: ` : ''}{a.resolution_comment}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* ── Notes tab ────────────────────────────────────────── */}
          {detailTab === 'notes' && (
            <div style={{ padding: '10px 14px' }}>
              {!selectedDevice.bike_id ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>This device has no bike assigned.</div>
              ) : (<>
                <div style={{ marginBottom: 12 }}>
                  <textarea
                    value={newNoteText}
                    onChange={(e) => setNewNoteText(e.target.value)}
                    placeholder="Add a note about this bike or rider…"
                    rows={3}
                    style={{ width: '100%', fontSize: 12, padding: 8, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', resize: 'vertical' }}
                  />
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 8, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={noteForWorkshop}
                      onChange={(e) => setNoteForWorkshop(e.target.checked)}
                      style={{ marginTop: 2, flexShrink: 0 }}
                    />
                    <span style={{ fontSize: 12, lineHeight: 1.4 }}>
                      Send to the workshop
                      <span style={{ display: 'block', color: 'var(--muted)', fontSize: 11 }}>
                        Shown at the top of every job card for this bike until a technician marks it done.
                      </span>
                    </span>
                  </label>
                  <button
                    className="btn btn-sm btn-primary"
                    style={{ marginTop: 8 }}
                    disabled={savingNote || !newNoteText.trim()}
                    onClick={() => addBikeNote(selectedDevice.bike_id)}
                  >
                    {savingNote ? 'Saving…' : noteForWorkshop ? 'Send to workshop' : 'Add note'}
                  </button>
                </div>
                {bikeNotes.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>No notes yet for this bike.</div>
                ) : bikeNotes.map(n => (
                  <div key={n.id} style={{ marginBottom: 8, padding: '9px 10px', background: 'var(--surface)', borderRadius: 8, border: '1px solid var(--border)', borderLeft: n.for_workshop && !n.resolved_at ? '3px solid var(--warn, #f97316)' : undefined }}>
                    <div style={{ fontSize: 13, lineHeight: 1.4, wordBreak: 'break-word' }}>{n.note}</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 5 }}>
                      {n.author_name || 'Unknown'} · {fmtSAST(n.created_at)}
                    </div>
                    {/* Whether the workshop still owes us this one. Without it
                        the control room cannot tell an outstanding instruction
                        from one that was dealt with last week. */}
                    {n.for_workshop && (
                      <div style={{ fontSize: 11, marginTop: 5, color: n.resolved_at ? 'var(--success, #16a34a)' : 'var(--warn, #f97316)' }}>
                        {n.resolved_at
                          ? `Workshop — done${n.resolved_by_name ? ` by ${n.resolved_by_name}` : ''} · ${fmtSAST(n.resolved_at)}`
                          : 'Workshop — outstanding'}
                      </div>
                    )}
                  </div>
                ))}
              </>)}
            </div>
          )}

          {/* ── Info tab ─────────────────────────────────────────── */}
          {detailTab === 'info' && <>

            {/* Install check — proof the tracker is really installed. The
                operator's fitment workflow, and its endpoints are adminOnly. */}
            {isOperatorConsole && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', flex: 1 }}>Install check</div>
                <button className="btn btn-sm btn-secondary" style={{ fontSize: 11 }} disabled={installBusy}
                  onClick={() => runInstallCheck(selectedDevice.id)}>{installBusy ? 'Checking…' : 'Run check'}</button>
              </div>
              {!installCheck && <div style={{ fontSize: 11, color: 'var(--muted)' }}>Run this at the bike to prove the tracker is powered, fixed on satellites and reporting.</div>}
              {installCheck && (
                <>
                  {installCheck.checks.map(c => (
                    <div key={c.id} style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginBottom: 4 }}>
                      {c.passed
                        ? <CheckCircle size={12} style={{ color: '#22c55e', flexShrink: 0, marginTop: 2 }} />
                        : <XCircle size={12} style={{ color: c.required ? '#ef4444' : 'var(--muted)', flexShrink: 0, marginTop: 2 }} />}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12 }}>{c.label}{!c.required && <span style={{ color: 'var(--muted)' }}> (optional)</span>}</div>
                        <div style={{ fontSize: 10, color: 'var(--muted)' }}>{c.detail}</div>
                      </div>
                    </div>
                  ))}
                  <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
                    {installCheck.commissioning?.commissioned_at
                      ? <span style={{ fontSize: 11, color: '#22c55e' }}>Signed off {fmtSAST(installCheck.commissioning.commissioned_at)}</span>
                      : <span style={{ fontSize: 11, color: 'var(--muted)' }}>Not signed off yet</span>}
                    {!readOnly && (
                      <button className="btn btn-sm btn-primary" style={{ fontSize: 11, marginLeft: 'auto' }} disabled={installBusy}
                        onClick={() => commissionDevice(selectedDevice.id, installCheck.ready)}>
                        {installCheck.commissioning?.commissioned_at ? 'Re-sign off' : 'Sign off install'}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>}

            {/* Location */}
            {selectedMapDevice?.lat && (
              <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 6 }}>Location</div>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                  <MapPin size={12} style={{ color: 'var(--primary)', marginTop: 2, flexShrink: 0 }} />
                  <div>
                    <div style={{ fontSize: 12, lineHeight: 1.4, color: address ? 'var(--text)' : 'var(--muted)' }}>
                      {address || 'Resolving address…'}
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2, fontFamily: 'monospace' }}>
                      {selectedMapDevice.lat.toFixed(6)}, {selectedMapDevice.lng.toFixed(6)}
                    </div>
                    {selectedMapDevice.last_location_at && (
                      <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 1 }}>
                        Updated {fmtSASTtime(selectedMapDevice.last_location_at)}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Live telemetry */}
            {selectedDevice.connected && selectedMapDevice && (
              <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>Live telemetry</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                  {[
                    { icon: <Gauge size={13} />,      label: 'Speed',      value: `${Math.round(selectedMapDevice.speed_kmh || 0)} km/h`, color: speedColor(selectedMapDevice.speed_kmh) },
                    { icon: <Navigation size={13} />,  label: 'Heading',    value: `${selectedMapDevice.heading || 0}°`,                  color: 'var(--text)' },
                    { icon: <Mountain size={13} />,    label: 'Altitude',   value: `${selectedMapDevice.altitude || 0} m`,                color: 'var(--text)' },
                    { icon: <Satellite size={13} />,   label: 'Satellites', value: `${selectedMapDevice.satellites || '?'}`,              color: (selectedMapDevice.satellites || 0) >= 6 ? '#22c55e' : '#f97316' },
                  ].map(({ icon, label, value, color }) => (
                    <div key={label} style={{ background: 'var(--surface)', borderRadius: 8, padding: '8px 10px', border: '1px solid var(--border)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--muted)', marginBottom: 4 }}>
                        {icon}
                        <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '.5px' }}>{label}</span>
                      </div>
                      <div style={{ fontWeight: 700, fontSize: 16, color }}>{value}</div>
                    </div>
                  ))}
                </div>
                {/* Signal / battery row */}
                {(() => {
                  const io = parseIo(selectedMapDevice.io_data);
                  const gsm    = selectedMapDevice.gsm_signal    ?? io.gsm;
                  const battMv = selectedMapDevice.battery_mv    ?? io.battMv;
                  const extMv  = selectedMapDevice.ext_voltage_mv ?? io.extMv;
                  const hasBatt = battMv != null || extMv != null;
                  const hasGsm  = gsm != null;
                  if (!hasBatt && !hasGsm) return null;
                  const battLabel = extMv != null && extMv > 9000
                    ? `External power (${(extMv/1000).toFixed(1)} V, ${extBattPct(extMv)}%)`
                    : battMv != null ? `Battery ${battPct(battMv)}%` : null;
                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: hasGsm && hasBatt ? '1fr 1fr' : '1fr', gap: 8, marginBottom: 8 }}>
                      {hasGsm && (
                        <div style={{ background: 'var(--surface)', borderRadius: 8, padding: '8px 10px', border: '1px solid var(--border)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--muted)', marginBottom: 4 }}>
                            <DeviceSignalIcon gsm={gsm} size={13} />
                            <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '.5px' }}>GSM signal</span>
                          </div>
                          <div style={{ fontWeight: 700, fontSize: 16, color: gsm >= 3 ? '#22c55e' : gsm >= 2 ? '#eab308' : '#ef4444' }}>{gsm} / 5</div>
                        </div>
                      )}
                      {hasBatt && (
                        <div style={{ background: 'var(--surface)', borderRadius: 8, padding: '8px 10px', border: '1px solid var(--border)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--muted)', marginBottom: 4 }}>
                            <DeviceBatteryIcon battMv={battMv} extMv={extMv} size={13} />
                            <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '.5px' }}>Power</span>
                          </div>
                          <div style={{ fontWeight: 700, fontSize: 14, color: extMv != null && extMv > 9000 ? '#22c55e' : battMv != null && battPct(battMv) <= 20 ? '#ef4444' : 'var(--text)' }}>{battLabel}</div>
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  {selectedMapDevice.ignition ? <Zap size={13} color="#22c55e" /> : <ZapOff size={13} color="var(--muted)" />}
                  <span style={{ fontSize: 12, color: selectedMapDevice.ignition ? '#22c55e' : 'var(--muted)' }}>
                    Ignition {selectedMapDevice.ignition ? 'ON' : 'OFF'}
                  </span>
                </div>
              </div>
            )}

            {/* Trail range */}
            <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 6 }}>Trail history</div>
              <div style={{ display: 'flex', gap: 4 }}>
                {TRAIL_RANGES.map(r => (
                  <button key={r.id} className={`btn btn-sm ${trailRange === r.id ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ fontSize: 11, padding: '3px 8px', flex: 1 }}
                    onClick={() => setTrailRange(r.id)}>{r.label}</button>
                ))}
              </div>
              {trail.length > 0 && (
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 5 }}>{trail.length} positions</div>
              )}
            </div>

            {/* Request position */}
            {canSend('get_gps') && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>Position</div>
              {!selectedDevice.connected && (
                <div style={{ fontSize: 11, color: '#6366f1', marginBottom: 8, padding: '5px 8px', background: 'rgba(99,102,241,.08)', borderRadius: 6, border: '1px solid rgba(99,102,241,.18)' }}>
                  Device sleeping — request will queue and deliver when it wakes
                </div>
              )}
              <button className="btn btn-sm btn-primary" style={{ width: '100%', gap: 7, justifyContent: 'center' }}
                disabled={requestingPos.has(selected)} onClick={() => requestPosition(selected)}>
                <MapPin size={13} />
                {requestingPos.has(selected) ? 'Waiting for device…' : 'Request current position'}
              </button>
            </div>}

            {/* Engine control */}
            {canSend('cut_engine') && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>Engine control</div>
              {!selectedDevice.connected && (
                <div style={{ fontSize: 11, color: '#f97316', marginBottom: 8, padding: '6px 8px', background: 'rgba(249,115,22,.1)', borderRadius: 6, border: '1px solid rgba(249,115,22,.2)' }}>
                  Offline — commands will be queued and sent when it reconnects
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                {ENGINE_CMDS.map(({ id, label, desc, icon: Icon, danger }) => (
                  <button key={id} className={`btn btn-sm${danger ? ' btn-danger' : ' btn-secondary'}`}
                    style={{ flexDirection: 'column', alignItems: 'center', gap: 4, padding: '10px 6px', height: 'auto' }}
                    disabled={!!sendingCmd} onClick={() => sendPreset(id)}>
                    <Icon size={16} />
                    <span style={{ fontSize: 11, fontWeight: 600 }}>{sendingCmd === id ? '…' : label}</span>
                    <span style={{ fontSize: 10, opacity: .7, fontWeight: 400 }}>{desc}</span>
                  </button>
                ))}
              </div>
            </div>}

            {/* Diagnostics */}
            {diagCmds.length > 0 && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>Diagnostics</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
                {diagCmds.map(({ id, label, icon: Icon }) => (
                  <button key={id} className="btn btn-sm btn-secondary"
                    style={{ justifyContent: 'center', gap: 5, fontSize: 11 }}
                    disabled={!!sendingCmd} onClick={() => sendPreset(id)}>
                    <Icon size={11} />{sendingCmd === id ? '…' : label}
                  </button>
                ))}
              </div>
            </div>}

            {/* Reset the tracker. Fitting and maintaining the hardware is the
                operator's job on every deployment — a fleet watches its bikes
                and can stop one, it does not reboot trackers — so this is
                gated the same way the install check above it is, and the
                preset does not exist under /api/fleet/tracking either. */}
            {canSend('reset_device') && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8 }}>Device reset</div>
              <button className="btn btn-sm btn-secondary" style={{ width: '100%', gap: 7, justifyContent: 'center' }}
                disabled={!!sendingCmd} onClick={() => sendPreset('reset_device')}>
                <RotateCcw size={13} />
                {sendingCmd === 'reset_device' ? 'Sending…' : 'Reset device'}
              </button>
              <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 6, lineHeight: 1.45 }}>
                Reboots the tracker — settings and stored trips are kept. Try this when a device is connected but reporting nonsense.
                {selectedDevice.engine_cut_active && <span style={{ color: '#f97316', display: 'block', marginTop: 4 }}>
                  This bike is immobilised: the cut is re-applied when the tracker reconnects, not during the reboot.
                </span>}
              </div>

              {/* Deliberately below the reset and styled as the danger it is.
                  A tracker that ran without a server buffers everything and
                  replays it oldest-first on connect; until that drains the
                  bike has no live position and nothing that needs one works.
                  This is the way out, and it throws away what has not been
                  uploaded yet. */}
              <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px dashed var(--border)' }}>
                {/* Said here as well as in the device list, because this is
                    where somebody decides whether to press the button, and
                    the date it has reached is the whole argument for it. */}
                {noFixState(selectedDevice).id === 'catching_up' && (
                  <div style={{ fontSize: 11, color: '#6366f1', marginBottom: 8, padding: '6px 8px', background: 'rgba(99,102,241,.08)', borderRadius: 6, border: '1px solid rgba(99,102,241,.18)' }}>
                    Replaying stored records — up to {fmtBacklogDay(selectedDevice.backlog_until)} so far. No live position until it catches up.
                  </div>
                )}
                <button className="btn btn-sm btn-danger" style={{ width: '100%', gap: 7, justifyContent: 'center' }}
                  disabled={!!sendingCmd} onClick={() => sendPreset('clear_backlog')}>
                  <Trash2 size={13} />
                  {sendingCmd === 'clear_backlog' ? 'Sending…' : 'Clear device backlog'}
                </button>
                <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 6, lineHeight: 1.45 }}>
                  Erases the records still on the tracker so it starts sending its current position instead of replaying old ones.
                  Trips already in the console are kept; anything not yet uploaded is lost.
                </div>
              </div>
            </div>}

            {/* Command history */}
            <div style={{ padding: '10px 14px' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 8, display: 'flex', alignItems: 'center' }}>
                Command history
                <button className="btn btn-sm" style={{ padding: '1px 5px', marginLeft: 'auto', background: 'transparent' }}
                  onClick={refreshCommands} title="Refresh"><RefreshCw size={10} /></button>
              </div>
              {commands.length === 0
                ? <div style={{ fontSize: 12, color: 'var(--muted)' }}>No commands sent yet.</div>
                : commands.map(c => {
                  const parsed = parseCommandResponse(c.command, c.response);
                  return (
                    <div key={c.id} style={{ marginBottom: 12, padding: '8px 10px', background: 'var(--surface)', borderRadius: 8, border: '1px solid var(--border)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 }}>
                        {STATUS_ICON[c.status] || <AlertCircle size={12} />}
                        <span style={{ fontSize: 12, fontWeight: 600, flex: 1 }}>{getCmdLabel(c.command)}</span>
                        <span style={{ fontSize: 10, color: c.status === 'delivered' ? '#22c55e' : c.status === 'failed' ? '#ef4444' : 'var(--muted)', fontWeight: 600, flexShrink: 0 }}>
                          {c.status === 'delivered' ? 'Delivered' : c.status === 'sent' ? 'Sent' : c.status === 'pending' ? 'Queued' : c.status === 'expired' ? 'Expired — not sent' : 'Failed'}
                        </span>
                      </div>
                      {c.response && (
                        parsed ? (
                          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 3 }}>
                            {parsed.map((row, i) => (
                              <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                                <span style={{ fontSize: 10, color: 'var(--muted)', minWidth: 80, flexShrink: 0 }}>{row.label}</span>
                                <span style={{ fontSize: 11, fontWeight: 600, color: row.error ? '#ef4444' : row.warn ? '#f97316' : 'var(--text)' }}>{row.value}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div style={{ marginTop: 4, padding: '3px 6px', background: 'rgba(0,0,0,.04)', borderRadius: 4, fontSize: 10, fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--muted)' }}>
                            {c.response}
                          </div>
                        )
                      )}
                      <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 5 }}>
                        {fmtSAST(c.created_at)}{c.created_by_name ? ` · ${c.created_by_name}` : ''}
                      </div>
                    </div>
                  );
                })}
            </div>
          </>}

          {/* ── Trips tab ────────────────────────────────────────── */}
          {detailTab === 'trips' && (
            <div style={{ padding: '10px 14px' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', marginBottom: 10, display: 'flex', alignItems: 'center' }}>
                Recent trips
                <button className="btn btn-sm" style={{ padding: '1px 5px', marginLeft: 'auto', background: 'transparent' }}
                  onClick={() => selectedDevice.bike_id && loadTrips(selectedDevice.bike_id)}><RefreshCw size={10} /></button>
              </div>
              {!selectedDevice.bike_id ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>This device has no bike assigned. Assign a bike to record trips.</div>
              ) : trips.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>No trips recorded yet. Trips start when the ignition turns on and the bike moves.</div>
              ) : trips.map(t => {
                const dist    = t.distance_km != null ? `${Number(t.distance_km).toFixed(1)} km` : '—';
                const dur     = fmtDuration(t.duration_sec);
                const maxS    = t.max_speed_kmh != null ? `${Math.round(t.max_speed_kmh)} km/h` : '—';
                const ongoing = !t.ended_at;
                const isReplaying  = replayTrip?.id === t.id;
                const isPreviewing = previewTripId === t.id;
                return (
                  <div key={t.id} style={{ marginBottom: 8, padding: '9px 10px', background: isReplaying || isPreviewing ? 'rgba(30,136,209,.08)' : 'var(--surface)', borderRadius: 8, border: `1px solid ${isReplaying || isPreviewing ? 'var(--primary)' : 'var(--border)'}`, borderLeft: `3px solid ${isReplaying ? 'var(--primary)' : ongoing ? '#22c55e' : isPreviewing ? '#1E88D1' : 'var(--border)'}` }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 }}>
                      <span style={{ fontSize: 11, color: 'var(--muted)', flex: 1 }}>{fmtSAST(t.started_at)}</span>
                      {ongoing && <span style={{ fontSize: 10, fontWeight: 700, color: '#22c55e', background: 'rgba(34,197,94,.12)', padding: '1px 6px', borderRadius: 8 }}>active</span>}
                      {!ongoing && (<>
                        <button
                          onClick={() => toggleTripPreview(t)}
                          title={isPreviewing ? 'Hide route' : 'Show route on map'}
                          style={{ display: 'flex', alignItems: 'center', gap: 3, padding: '2px 7px', fontSize: 10, fontWeight: 700, borderRadius: 6, border: 'none', cursor: 'pointer', background: isPreviewing ? 'rgba(30,136,209,.2)' : 'rgba(30,136,209,.08)', color: 'var(--primary)' }}>
                          <MapPin size={9} />{isPreviewing ? 'Hide' : 'Map'}
                        </button>
                        <button
                          onClick={() => isReplaying ? stopReplay() : startReplay(t)}
                          disabled={replayLoading}
                          style={{ display: 'flex', alignItems: 'center', gap: 3, padding: '2px 7px', fontSize: 10, fontWeight: 700, borderRadius: 6, border: 'none', cursor: 'pointer', background: isReplaying ? 'var(--primary)' : 'rgba(30,136,209,.12)', color: isReplaying ? '#fff' : 'var(--primary)' }}>
                          {isReplaying ? <><X size={9} /> Stop</> : replayLoading ? '…' : <><Play size={9} /> Replay</>}
                        </button>
                      </>)}
                    </div>
                    <div style={{ display: 'flex', gap: 10 }}>
                      {[
                        { icon: <Route size={11} />,  val: dist },
                        { icon: <Clock size={11} />,  val: dur },
                        { icon: <Gauge size={11} />,  val: `max ${maxS}` },
                      ].map(({ icon, val }) => (
                        <span key={val} style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--muted)', fontWeight: 600 }}>
                          {icon}{val}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Bulk engine cut/restore confirm ─────────────────────────── */}
      {bulkConfirm && (() => {
        const targets = devices.filter(d => bulkSelectedIds.has(d.id));
        const isCut = bulkConfirm === 'cut_engine';
        return (
          <ConfirmModal
            title={isCut ? `Cut engine on ${targets.length} bike(s)?` : `Restore engine on ${targets.length} bike(s)?`}
            body={
              <>
                <p style={{ marginBottom: 8 }}>
                  {isCut
                    ? 'Each rider below will immediately lose ignition power.'
                    : 'Ignition power will be re-enabled on each bike below.'}
                </p>
                <div style={{ maxHeight: 160, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 10px' }}>
                  {targets.map(d => (
                    <div key={d.id} style={{ fontSize: 12, padding: '2px 0' }}>{d.label || d.registration || d.imei}</div>
                  ))}
                </div>
              </>
            }
            confirmLabel={isCut ? 'Cut engines' : 'Restore engines'}
            danger={isCut}
            busy={bulkBusy}
            onConfirm={runBulkCommand}
            onClose={() => setBulkConfirm(null)}
          />
        );
      })()}

      {/* ── Add device modal ──────────────────────────────────────── */}
      {showAdd && (
        <Modal onClose={() => { setShowAdd(false); setAddForm(EMPTY_FORM); }} title="Register a GPS tracker">
          <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 18, marginTop: -4, lineHeight: 1.5 }}>
            Enter the IMEI printed on the device label. Assign it to a bike so location data is recorded and the tracker appears on the map.
          </p>

          <div className="field">
            <label className="label">IMEI number <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input
              className="input"
              placeholder="15–17 digit number printed on the device"
              value={addForm.imei}
              onChange={e => setAddForm(f => ({ ...f, imei: e.target.value.replace(/\D/g, '') }))}
              maxLength={17}
              autoFocus
            />
            {addForm.imei && !/^\d{15,17}$/.test(addForm.imei) && (
              <div style={{ fontSize: 11, color: '#f97316', marginTop: 4 }}>Must be 15–17 digits</div>
            )}
          </div>

          <div className="field">
            <label className="label">Device model <span style={{ color: 'var(--danger)' }}>*</span></label>
            <select className="input" value={addForm.model} onChange={e => setAddForm(f => ({ ...f, model: e.target.value }))}>
              {MODELS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>Model determines which engine-cut command is used</div>
          </div>

          <div className="field">
            <label className="label">Assign to bike</label>
            <BikeCombobox bikes={bikes} value={addForm.bike_id} onChange={v => setAddForm(f => ({ ...f, bike_id: v }))} />
            {!addForm.bike_id && (
              <div style={{ fontSize: 11, color: '#f97316', marginTop: 4 }}>
                No bike selected — location pings won't be stored until a bike is linked
              </div>
            )}
          </div>

          <div className="field">
            <label className="label">Friendly name <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
            <input className="input" placeholder="e.g. Sipho's Honda" value={addForm.label}
              onChange={e => setAddForm(f => ({ ...f, label: e.target.value }))} />
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 20 }}>
            <button className="btn btn-primary" onClick={addDevice} disabled={adding}>
              {adding ? 'Registering…' : 'Register device'}
            </button>
            <button className="btn btn-secondary" onClick={() => { setShowAdd(false); setAddForm(EMPTY_FORM); }}>Cancel</button>
          </div>
        </Modal>
      )}

      {/* ── Edit device modal ────────────────────────────────────── */}
      {showEditDevice && selected && (() => {
        const dev = devices.find(d => d.id === selected);
        return (
          <Modal onClose={() => setShowEditDevice(false)} title={`Edit device · ${dev?.label || dev?.registration || dev?.imei}`}>
            <div className="field">
              <label className="label">Device model</label>
              <select className="input" value={editDeviceForm.model} onChange={e => setEditDeviceForm(f => ({ ...f, model: e.target.value }))}>
                {MODELS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>Determines which engine-cut command is used</div>
            </div>

            <div className="field">
              <label className="label">Linked bike</label>
              <BikeCombobox
                bikes={bikes}
                value={editDeviceForm.bike_id}
                onChange={v => setEditDeviceForm(f => ({ ...f, bike_id: v }))}
              />
              {editDeviceForm.bike_id && (
                <div style={{ fontSize: 11, color: '#22c55e', marginTop: 4 }}>
                  ✓ Linked — GPS positions will be stored for this bike
                </div>
              )}
              {!editDeviceForm.bike_id && (
                <div style={{ fontSize: 11, color: '#f97316', marginTop: 4 }}>
                  No bike linked — positions will not be stored until you assign one
                </div>
              )}
            </div>

            <div className="field">
              <label className="label">Speed limit <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(km/h)</span></label>
              <input className="input" type="number" min={10} max={300} value={editDeviceForm.speed_limit_kmh || 120}
                onChange={e => setEditDeviceForm(f => ({ ...f, speed_limit_kmh: Number(e.target.value) }))} />
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>Speeding alert fires when bike exceeds this speed</div>
            </div>

            <div className="field">
              <label className="label">Friendly name <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
              <input className="input" placeholder="e.g. Sipho's Honda" value={editDeviceForm.label}
                onChange={e => setEditDeviceForm(f => ({ ...f, label: e.target.value }))} />
            </div>

            <div style={{ display: 'flex', gap: 8, marginTop: 20 }}>
              <button className="btn btn-primary" onClick={saveDeviceEdit} disabled={savingEdit}>
                {savingEdit ? 'Saving…' : 'Save changes'}
              </button>
              <button className="btn btn-secondary" onClick={() => setShowEditDevice(false)}>Cancel</button>
            </div>
          </Modal>
        );
      })()}

      {/* ── Add geofence modal ───────────────────────────────────── */}
      {showGeoForm && (
        <Modal onClose={() => { setShowGeoForm(false); setGeoForm(EMPTY_GEO); }} title="Add geofence">
          <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 16, marginTop: -4, lineHeight: 1.5 }}>
            Define a zone. You will get an alert whenever a bike enters or exits the boundary.
          </p>

          <div className="field">
            <label className="label">Zone name <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input className="input" placeholder="e.g. Depot, School zone, Client site" value={geoForm.name}
              onChange={e => setGeoForm(f => ({ ...f, name: e.target.value }))} autoFocus />
          </div>

          <div className="field">
            <label className="label">Zone type</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {ZONE_TYPES.map(zt => {
                const active = (geoForm.zone_type || 'standard') === zt.value;
                return (
                  <button key={zt.value} type="button"
                    onClick={() => setGeoForm(f => ({ ...f, zone_type: zt.value }))}
                    style={{
                      padding: '4px 10px', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer',
                      border: `2px solid ${zt.color}`,
                      background: active ? zt.color : 'transparent',
                      color: active ? '#fff' : zt.color,
                      transition: 'all .12s',
                    }}>
                    {zt.label}
                  </button>
                );
              })}
            </div>
            {geoForm.zone_type === 'danger' && (
              <div style={{ marginTop: 6, fontSize: 11, color: '#E53935', display: 'flex', alignItems: 'center', gap: 5 }}>
                <span>⚠</span> Engine will be cut automatically when a bike enters this zone
              </div>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div className="field">
              <label className="label">Latitude</label>
              <input className="input" value={geoForm.lat} placeholder="-26.2044"
                onChange={e => setGeoForm(f => ({ ...f, lat: e.target.value }))} />
            </div>
            <div className="field">
              <label className="label">Longitude</label>
              <input className="input" value={geoForm.lng} placeholder="28.0456"
                onChange={e => setGeoForm(f => ({ ...f, lng: e.target.value }))} />
            </div>
          </div>

          <div style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                className="btn btn-sm btn-secondary"
                style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11 }}
                onClick={() => { setShowGeoForm(false); setPickingCenter(true); setSideTab('geofences'); }}
              >
                <MapPin size={11} />Pick center
              </button>
              <button
                className="btn btn-sm btn-secondary"
                style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: '#7c3aed', borderColor: '#7c3aed' }}
                onClick={startPolygonDraw}
              >
                <Pencil size={11} />Draw outline
              </button>
            </div>
            {geoForm.polygon_coords && geoForm.polygon_coords.length >= 3 ? (
              <div style={{ marginTop: 6, padding: '6px 10px', background: 'rgba(124,58,237,.08)', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 11, color: '#7c3aed', flex: 1 }}>✓ Polygon drawn — {geoForm.polygon_coords.length} points</span>
                <button onClick={clearPolygon} style={{ background: 'none', border: 'none', fontSize: 10, color: 'var(--muted)', cursor: 'pointer', padding: 0 }}>Clear</button>
              </div>
            ) : geoForm.lat && geoForm.lng ? (
              <div style={{ fontSize: 10, color: '#22c55e', marginTop: 4 }}>Center set: {Number(geoForm.lat).toFixed(5)}, {Number(geoForm.lng).toFixed(5)}</div>
            ) : null}
          </div>

          {!geoForm.polygon_coords && (
            <div className="field">
              <label className="label">Radius: {geoForm.radius_m >= 1000 ? `${(geoForm.radius_m / 1000).toFixed(1)} km` : `${geoForm.radius_m} m`}</label>
              <input type="range" min={50} max={10000} step={50} value={geoForm.radius_m}
                onChange={e => setGeoForm(f => ({ ...f, radius_m: Number(e.target.value) }))}
                style={{ width: '100%' }} />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>
                <span>50 m</span><span>10 km</span>
              </div>
            </div>
          )}

          <div className="field">
            <label className="label">Scope to bike <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
            <select className="input" value={geoForm.bike_id} onChange={e => setGeoForm(f => ({ ...f, bike_id: e.target.value }))}>
              <option value="">All bikes</option>
              {bikes.map(b => <option key={b.id} value={b.id}>{b.registration} — {b.make} {b.model}</option>)}
            </select>
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
            <button className="btn btn-primary" onClick={saveGeofence} disabled={geoSubmitting}>
              {geoSubmitting ? 'Saving…' : 'Save geofence'}
            </button>
            <button className="btn btn-secondary" onClick={() => { setShowGeoForm(false); setGeoForm(EMPTY_GEO); }}>Cancel</button>
          </div>
        </Modal>
      )}

      {/* ── Alert Settings Modal ─────────────────────────────────────── */}
      {showNightCurfew && (() => {
        const exempt = curfew?.exempt_bikes || [];
        const exemptIds = new Set(exempt.map(b => b.id));
        // Only bikes with a tracker can be cut, so only those are worth listing.
        const candidates = devices
          .filter(d => d.bike_id && d.registration && !exemptIds.has(d.bike_id))
          .sort((a, z) => a.registration.localeCompare(z.registration));

        return (
          <Modal onClose={() => setShowNightCurfew(false)} title="Overnight curfew">
            {!curfew && <div className="text-sm muted">Loading…</div>}
            {curfew && <>
              <div style={{
                display: 'flex', alignItems: 'flex-start', gap: 12, padding: 12, borderRadius: 8,
                border: `1px solid ${curfew.enabled ? 'var(--border)' : '#f9731655'}`,
                background: curfew.enabled ? 'var(--surface-2)' : '#f9731615', marginBottom: 16,
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>
                    {curfew.enabled ? 'On — bikes are cut automatically at night' : 'Off — nothing is cut automatically'}
                  </div>
                  <div className="text-xs muted">
                    A bike moving between <strong>00:00 and 04:00</strong> has its engine cut once it slows
                    to under {curfew.cut_below_kmh} km/h. It is never cut at speed.
                  </div>
                </div>
                <button
                  type="button"
                  aria-pressed={curfew.enabled}
                  onClick={() => setCurfewEnabled(!curfew.enabled)}
                  style={{
                    width: 46, height: 26, borderRadius: 13, border: 'none', padding: 0, flexShrink: 0,
                    background: curfew.enabled ? '#22c55e' : 'var(--border)', cursor: 'pointer',
                    position: 'relative', transition: 'background .18s',
                  }}>
                  <span style={{
                    position: 'absolute', top: 3, left: curfew.enabled ? 23 : 3,
                    width: 20, height: 20, borderRadius: 10, background: '#fff',
                    boxShadow: '0 1px 4px rgba(0,0,0,.25)', transition: 'left .18s',
                  }} />
                </button>
              </div>

              <div className="text-xs muted" style={{ marginBottom: 16, lineHeight: 1.6 }}>
                The cut waits for the bike to slow down, because killing a motorcycle's engine at speed can
                put its rider on the road. A stolen bike still stops at the first robot, and will not restart
                until somebody restores it here.
                <br /><br />
                Bikes that have been <strong>sold, paid off or written off are never cut</strong> — they are not
                ours to immobilise.
              </div>

              <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', marginBottom: 8 }}>
                Allowed to move at night ({exempt.length})
              </div>
              {!exempt.length && (
                <div className="text-xs muted" style={{ marginBottom: 10 }}>
                  No exceptions — every bike with a tracker is covered.
                </div>
              )}
              {exempt.map(b => (
                <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ flex: 1, fontSize: 13 }}>{b.registration}</span>
                  <span className="text-xs muted">{b.status}</span>
                  <button className="btn btn-sm btn-secondary" style={{ fontSize: 11 }}
                    onClick={() => setBikeExempt(b.id, false, b.registration)}>
                    Put back
                  </button>
                </div>
              ))}

              <select
                value=""
                onChange={e => { if (e.target.value) { const d = candidates.find(c => String(c.bike_id) === e.target.value); setBikeExempt(Number(e.target.value), true, d?.registration); } }}
                style={{ width: '100%', marginTop: 12, fontSize: 12, padding: '7px 10px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', cursor: 'pointer' }}
              >
                <option value="">Let a bike out at night…</option>
                {candidates.map(d => <option key={d.bike_id} value={d.bike_id}>{d.registration}</option>)}
              </select>
              <div className="text-xs muted" style={{ marginTop: 6 }}>
                An exempt bike still raises the night-movement alert — it just is not cut. Who exempted it is recorded.
              </div>
            </>}
          </Modal>
        );
      })()}

      {showAlertSettings && (() => {
        // Pill toggle component
        const Toggle = ({ checked, onChange, disabled, title }) => (
          <button type="button" title={title} aria-pressed={checked} onClick={() => !disabled && onChange(!checked)} style={{
            width: 38, height: 22, borderRadius: 11, border: 'none', padding: 0, flexShrink: 0,
            background: checked ? (disabled ? '#86efac' : '#22c55e') : 'var(--border)',
            cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
            position: 'relative', transition: 'background .18s',
          }}>
            <span style={{
              position: 'absolute', top: 3, left: checked ? 19 : 3,
              width: 16, height: 16, borderRadius: 8, background: '#fff',
              boxShadow: '0 1px 4px rgba(0,0,0,.25)', transition: 'left .18s',
            }} />
          </button>
        );

        // User avatar initial
        const Avatar = ({ name }) => (
          <div style={{
            width: 30, height: 30, borderRadius: 15, flexShrink: 0,
            background: 'var(--primary)', display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: '#fff', fontWeight: 700, fontSize: 12,
          }}>{(name || '?')[0].toUpperCase()}</div>
        );

        return (
          <Modal onClose={() => setShowAlertSettings(false)} title="Alert Settings">

            {/* ── Device scope selector ── */}
            <div style={{ marginBottom: 20 }}>
              <label style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', display: 'block', marginBottom: 6 }}>
                Apply settings to
              </label>
              <DevicePicker
                devices={devices}
                value={alertSettingsDeviceId}
                onChange={changeAlertSettingsDevice}
              />
              {alertSettingsDeviceId && alertSettings.some(s => s.device_override) && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                  <span style={{ fontSize: 11, color: '#6366f1' }}>
                    {alertSettings.filter(s => s.device_override).length} custom override{alertSettings.filter(s => s.device_override).length !== 1 ? 's' : ''} for this device
                  </span>
                  <button type="button" onClick={resetDeviceAlertSettings}
                    style={{ fontSize: 11, color: 'var(--muted)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textDecoration: 'underline' }}>
                    Reset to global
                  </button>
                </div>
              )}
            </div>

            {/* ── Recipients ── */}
            <div style={{ marginBottom: 24 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <Mail size={13} style={{ color: 'var(--muted)' }} />
                <span style={{ fontWeight: 700, fontSize: 12 }}>Email notification recipients</span>
              </div>
              <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 10px', lineHeight: 1.5 }}>
                Who receives emails when an alert fires. Empty = only superadmins on critical events.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {notifUsers.map(u => {
                  const isChecked = alertSettings.some(s => s.recipient_user_ids?.includes(u.id));
                  return (
                    <div key={u.id} onClick={() => {
                      setAlertSettings(prev => prev.map(s => ({
                        ...s,
                        recipient_user_ids: !isChecked
                          ? [...new Set([...(s.recipient_user_ids || []), u.id])]
                          : (s.recipient_user_ids || []).filter(id => id !== u.id),
                      })));
                    }} style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px',
                      borderRadius: 8, cursor: 'pointer',
                      background: isChecked ? 'rgba(34,197,94,.08)' : 'transparent',
                      border: `1px solid ${isChecked ? 'rgba(34,197,94,.25)' : 'transparent'}`,
                      transition: 'background .12s',
                    }}>
                      <Avatar name={u.full_name} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.full_name}</div>
                        <div style={{ fontSize: 11, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.email}</div>
                      </div>
                      <Toggle checked={isChecked} onChange={() => {
                        setAlertSettings(prev => prev.map(s => ({
                          ...s,
                          recipient_user_ids: !isChecked
                            ? [...new Set([...(s.recipient_user_ids || []), u.id])]
                            : (s.recipient_user_ids || []).filter(id => id !== u.id),
                        })));
                      }} />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* ── Alert types ── */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', marginBottom: 4 }}>
                <Bell size={13} style={{ color: 'var(--muted)', marginRight: 6 }} />
                <span style={{ fontWeight: 700, fontSize: 12, flex: 1 }}>Alert types</span>
                <span style={{ fontSize: 10, color: 'var(--muted)', width: 54, textAlign: 'center' }}>Active</span>
                <span style={{ fontSize: 10, color: 'var(--muted)', width: 54, textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3 }}><Mail size={10} /> Email</span>
                {!alertSettingsDeviceId && (
                  <span title="What the control room's alert list shows. The alert is still raised and still escalates."
                    style={{ fontSize: 10, color: 'var(--muted)', width: 66, textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3 }}>
                    <Eye size={10} /> Control room
                  </span>
                )}
              </div>
              {!alertSettingsDeviceId && (() => {
                const hidden = alertSettings.filter(x => x.control_room_visible === false);
                return (
                  <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 8px', lineHeight: 1.5 }}>
                    <strong>Control room</strong> decides what their alert list shows. Everything else is unchanged:
                    the alert is still raised, still escalates, and you still see it here.
                    {hidden.length > 0 && (
                      <> Currently hidden from them: {hidden.map(x => ALERT_LABELS[x.alert_type] || x.alert_type).join(', ')}.</>
                    )}
                  </p>
                );
              })()}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 0, maxHeight: 310, overflowY: 'auto', borderRadius: 8, border: '1px solid var(--border)' }}>
                {alertSettings.map((s, idx) => (
                  <div key={s.alert_type} style={{
                    display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px',
                    borderBottom: idx < alertSettings.length - 1 ? '1px solid var(--border)' : 'none',
                    background: !s.enabled ? 'rgba(148,163,184,.04)' : 'transparent',
                  }}>
                    <div style={{ width: 8, height: 8, borderRadius: 4, background: s.enabled ? (ALERT_COLORS[s.alert_type] || '#94a3b8') : '#94a3b8', flexShrink: 0 }} />
                    <span style={{ flex: 1, fontSize: 12, color: s.enabled ? 'var(--text)' : 'var(--muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      {ALERT_LABELS[s.alert_type] || s.alert_type}
                      {!s.enabled && (
                        <span title="This type is switched off, so no alert of this kind is raised at all"
                          style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)', border: '1px solid var(--border)', padding: '1px 5px', borderRadius: 4 }}>OFF</span>
                      )}
                      {alertSettingsDeviceId && s.device_override && (
                        <span style={{ fontSize: 9, fontWeight: 700, color: '#6366f1', background: 'rgba(99,102,241,.12)', padding: '1px 5px', borderRadius: 4 }}>custom</span>
                      )}
                      {alertSettingsDeviceId && !s.device_override && (
                        <span style={{ fontSize: 9, color: 'var(--muted)', padding: '1px 5px' }}>global</span>
                      )}
                    </span>
                    <div style={{ width: 54, display: 'flex', justifyContent: 'center' }}>
                      <Toggle checked={s.enabled} onChange={v => setAlertSettings(prev => prev.map((x, i) => i === idx ? { ...x, enabled: v } : x))} />
                    </div>
                    <div style={{ width: 54, display: 'flex', justifyContent: 'center' }}>
                      <Toggle checked={s.notify_enabled}
                        title={s.enabled ? 'Email the recipients when this alert fires' : 'This type is off, so nothing fires — this takes effect when you switch Active on'}
                        onChange={v => setAlertSettings(prev => prev.map((x, i) => i === idx ? { ...x, notify_enabled: v } : x))} />
                    </div>
                    {!alertSettingsDeviceId && (
                      <div style={{ width: 66, display: 'flex', justifyContent: 'center' }}>
                        <Toggle checked={s.control_room_visible !== false}
                          title={s.enabled ? 'Show this type in the control room\'s alert list' : 'This type is off, so nothing fires — this takes effect when you switch Active on'}
                          onChange={v => setAlertSettings(prev => prev.map((x, i) => i === idx ? { ...x, control_room_visible: v } : x))} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {(alertSettingsDeviceId || !isOperatorConsole) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, padding: '10px 12px', borderRadius: 8, background: 'rgba(99,102,241,.07)', border: '1px solid rgba(99,102,241,.18)' }}>
                <Toggle checked={applySettingsToAll} onChange={setApplySettingsToAll} />
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>Apply to all devices</div>
                  <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {isOperatorConsole
                      ? 'Save as global default and clear all device overrides'
                      : 'Save these settings on every bike in your fleet'}
                  </div>
                </div>
              </div>
            )}
            {/* The platform-wide defaults are one table shared by every
                customer, so a fleet can read them and not write them. With no
                device chosen there is nothing of theirs to save. */}
            {!isOperatorConsole && !alertSettingsDeviceId && !applySettingsToAll && (
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 14 }}>
                These are the defaults your alerts inherit. To change them for a bike, open that
                bike and choose Alert settings there.
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <button className="btn btn-primary" onClick={() => saveAlertSettings(applySettingsToAll)}
                disabled={savingAlertSettings || (!isOperatorConsole && !alertSettingsDeviceId && !applySettingsToAll)}
                style={{ flex: 1 }}>
                {savingAlertSettings ? 'Saving…'
                  : applySettingsToAll ? 'Apply to all devices'
                    : alertSettingsDeviceId ? 'Save for this device'
                      : isOperatorConsole ? 'Save global defaults' : 'Choose a bike to change'}
              </button>
              <button className="btn btn-secondary" onClick={() => setShowAlertSettings(false)}>Cancel</button>
            </div>
          </Modal>
        );
      })()}
    </div>
  );
}
