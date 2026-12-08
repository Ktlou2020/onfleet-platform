'use strict';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, BellOff, CheckCircle2, Eye, Wifi, WifiOff, X, User, Phone } from 'lucide-react';
import api from '../api';
import toast from 'react-hot-toast';
import { ALERT_OUTCOMES, outcomeLabel, OUTCOME_COLORS } from '../lib/alertOutcomes';
import { Modal } from '../components/ui';
import { ALERT_LABELS, ALERT_COLORS, ALERT_SEVERITY, ALERT_FILTER_GROUPS, CRITICAL_ALERT_TYPES } from '../lib/alertMeta';

// Same cue as admin/Tracking.jsx — this screen is the control_room role's
// entire job, so a new critical alert needs a sound, not just a silent list
// update they might not be looking at.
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

const SAST = { timeZone: 'Africa/Johannesburg' };
const fmtSASTtime = (d) => d
  ? new Date(d).toLocaleString('en-ZA', { ...SAST, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  : '—';

const STATUS_TABS = [
  { id: 'open',     label: 'Open' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'all',      label: 'All' },
];

// Must match the first round in backend/src/constants/alertEscalation.js.
// After this, escalation repeats at 15, 30 and 60 minutes until someone
// acknowledges — the countdown shown is to the first one.
const ESCALATION_DELAY_MS = 5 * 60_000;

// null = not escalation-eligible (not critical, already ack'd/resolved/escalated).
// Otherwise ms remaining until escalation (negative once the cron is due to fire).
function escalationCountdownMs(a, isCritical, now) {
  if (!isCritical || a.acknowledged_at || a.resolved_at || a.escalated_at) return null;
  return new Date(a.created_at).getTime() + ESCALATION_DELAY_MS - now;
}

function alertMeta(a) {
  let payload = {};
  try { payload = JSON.parse(a.payload || '{}'); } catch { /* skip */ }
  const isDangerZone = payload.zone_type === 'danger';
  const severity = ALERT_SEVERITY[a.alert_type];
  const isCritical = a.alert_type === 'theft_risk' ? payload.level === 'critical' : severity === 'critical';
  const label = isDangerZone && a.alert_type === 'geofence_enter' ? 'Entered no-go zone'
    : isDangerZone && a.alert_type === 'geofence_exit' ? 'Left no-go zone'
    : ALERT_LABELS[a.alert_type] || a.alert_type;
  const color = isDangerZone && (a.alert_type === 'geofence_enter' || a.alert_type === 'geofence_exit')
    ? '#E53935' : ALERT_COLORS[a.alert_type] || '#94a3b8';
  return { payload, isDangerZone, isCritical, label, color };
}

export default function ControlRoomAlerts() {
  const [statusTab, setStatusTab] = useState('open');
  const [typeFilter, setTypeFilter] = useState('');
  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState(null); // alert being resolved
  const [acking, setAcking] = useState(() => new Set());
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sseOnline, setSseOnline] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkResolving, setBulkResolving] = useState(false);
  const [bulkComment, setBulkComment] = useState('');
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const mountedRef = useRef(true);
  const statusTabRef = useRef(statusTab);
  statusTabRef.current = statusTab;
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const loadAlerts = useCallback(async (status) => {
    setLoading(true);
    try {
      const q = status && status !== 'all' ? `&status=${status}` : '';
      const { data } = await api.get(`/tracking/alerts?limit=200${q}`);
      if (mountedRef.current) setAlerts(data);
    } catch { toast.error('Failed to load alerts'); }
    finally { if (mountedRef.current) setLoading(false); }
  }, []);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    if (!('Notification' in window)) return; // absent in Safari on an iPhone outside an installed app
    if (Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  }, []);
  useEffect(() => { setSelected(new Set()); loadAlerts(statusTab); }, [statusTab, loadAlerts]);
  useEffect(() => { setSelected(new Set()); }, [typeFilter]);

  // ── Live updates over the shared tracking SSE channel ──────────────
  useEffect(() => {
    let abort = new AbortController();
    let retryTimer;

    async function connect() {
      try {
        const token = localStorage.getItem('of_token');
        const res = await fetch('/api/tracking/live', {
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

              if (evtType === 'alert') {
                if (statusTabRef.current !== 'resolved') {
                  setAlerts(prev => [p, ...prev].slice(0, 200));
                }
                const riskLevel = p.alert_type === 'theft_risk' ? (() => { try { return JSON.parse(p.payload)?.level; } catch { return null; } })() : null;
                if (CRITICAL_ALERT_TYPES.has(p.alert_type) && (p.alert_type !== 'theft_risk' || riskLevel === 'critical')) {
                  playAlertBeep();
                  const label = ALERT_LABELS[p.alert_type] || p.alert_type;
                  const reg   = p.bike_registration || `Bike #${p.bike_id}`;
                  if ('Notification' in window && Notification.permission === 'granted') {
                    new Notification(`🚨 ${label}`, { body: reg, tag: `gps-${p.alert_type}`, silent: true });
                  }
                }
              } else if (evtType === 'alert_resolved') {
                setSelected(prev => { if (!prev.has(p.id)) return prev; const next = new Set(prev); next.delete(p.id); return next; });
                setAlerts(prev => {
                  if (statusTabRef.current === 'open') return prev.filter(a => a.id !== p.id);
                  const idx = prev.findIndex(a => a.id === p.id);
                  if (idx === -1) return statusTabRef.current === 'resolved' ? [p, ...prev].slice(0, 200) : prev;
                  const next = [...prev];
                  next[idx] = p;
                  return next;
                });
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
  }, []);

  // Lightweight "seen it, handling it" — distinct from Close, which requires
  // a resolution comment. Also stops the escalation countdown (both key off
  // acknowledged_at), so this is the quick way to silence re-notification
  // during a burst of alerts without writing up a resolution for each yet.
  const acknowledgeAlert = useCallback(async (id) => {
    setAcking(prev => new Set(prev).add(id));
    try {
      await api.put(`/tracking/alerts/${id}/acknowledge`);
      setAlerts(prev => prev.map(a => a.id === id ? { ...a, acknowledged_at: new Date().toISOString() } : a));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to acknowledge alert');
    } finally {
      setAcking(prev => { const next = new Set(prev); next.delete(id); return next; });
    }
  }, []);

  const openResolve = (alert) => { setResolving(alert); setComment(''); };
  const closeResolve = () => { if (!submitting) { setResolving(null); setComment(''); } };

  // One tap on an outcome closes the alert. The note is optional — requiring
  // typed text is why the queue was never cleared.
  const submitResolve = useCallback(async (outcome) => {
    if (!resolving || (!outcome && !comment.trim())) return;
    setSubmitting(true);
    try {
      const { data } = await api.put(`/tracking/alerts/${resolving.id}/resolve`, { outcome, comment: comment.trim() });
      setAlerts(prev => statusTab === 'open' ? prev.filter(a => a.id !== data.id) : prev.map(a => a.id === data.id ? data : a));
      setSelected(prev => { if (!prev.has(data.id)) return prev; const next = new Set(prev); next.delete(data.id); return next; });
      toast.success('Alert closed');
      setResolving(null);
      setComment('');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to close alert');
    } finally {
      setSubmitting(false);
    }
  }, [resolving, comment, statusTab]);

  const group = ALERT_FILTER_GROUPS.find(g => g.id === typeFilter);
  const visible = group?.types ? alerts.filter(a => group.types.includes(a.alert_type)) : alerts;
  const openVisible = visible.filter(a => !a.resolved_at);
  const allOpenVisibleSelected = openVisible.length > 0 && openVisible.every(a => selected.has(a.id));

  const toggleSelect = (id) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const toggleSelectAllVisible = () => setSelected(
    allOpenVisibleSelected ? new Set() : new Set(openVisible.map((a) => a.id)));

  const openBulkResolve = () => { if (selected.size) { setBulkComment(''); setBulkResolving(true); } };
  const closeBulkResolve = () => { if (!bulkSubmitting) { setBulkResolving(false); setBulkComment(''); } };

  const submitBulkResolve = useCallback(async (outcome) => {
    if (!selected.size || (!outcome && !bulkComment.trim())) return;
    setBulkSubmitting(true);
    try {
      const ids = [...selected];
      const { data } = await api.post('/tracking/alerts/resolve-bulk', { ids, outcome, comment: bulkComment.trim() });
      const resolvedIds = new Set((data.resolved || []).map(a => a.id));
      const resolvedMap = new Map((data.resolved || []).map(a => [a.id, a]));
      setAlerts(prev => statusTab === 'open'
        ? prev.filter(a => !resolvedIds.has(a.id))
        : prev.map(a => resolvedMap.has(a.id) ? resolvedMap.get(a.id) : a));
      setSelected(new Set());
      toast.success(`Closed ${data.resolved_count} alert${data.resolved_count !== 1 ? 's' : ''}${data.skipped_count ? ` (${data.skipped_count} already closed)` : ''}`);
      setBulkResolving(false);
      setBulkComment('');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to close alerts');
    } finally {
      setBulkSubmitting(false);
    }
  }, [selected, bulkComment, statusTab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', position: 'relative' }}>
      <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', background: 'var(--surface-2)', display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ display: 'flex', gap: 4 }}>
          {STATUS_TABS.map(t => (
            <button
              key={t.id}
              onClick={() => setStatusTab(t.id)}
              style={{
                fontSize: 12, padding: '4px 12px', borderRadius: 6, border: '1px solid var(--border)',
                fontWeight: statusTab === t.id ? 700 : 400,
                background: statusTab === t.id ? 'var(--primary)' : 'transparent',
                color: statusTab === t.id ? '#fff' : 'var(--muted)',
                cursor: 'pointer',
              }}
            >{t.label}</button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: sseOnline ? '#22c55e' : 'var(--muted)' }}>
          {sseOnline ? <Wifi size={12} /> : <WifiOff size={12} />} {sseOnline ? 'Live' : 'Reconnecting…'}
        </span>
        <button className="btn btn-sm btn-secondary" onClick={() => loadAlerts(statusTab)}><RefreshCw size={11} /></button>
      </div>

      <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--border)', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        {ALERT_FILTER_GROUPS.map(g => (
          <button
            key={g.id}
            onClick={() => setTypeFilter(g.id)}
            style={{
              fontSize: 10, padding: '2px 8px', borderRadius: 12, border: '1px solid var(--border)',
              fontWeight: typeFilter === g.id ? 700 : 400,
              background: typeFilter === g.id ? 'var(--primary)' : 'transparent',
              color: typeFilter === g.id ? '#fff' : 'var(--muted)',
              cursor: 'pointer',
            }}
          >{g.label}</button>
        ))}
      </div>

      {openVisible.length > 0 && (
        <div style={{ padding: '6px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--muted)', cursor: 'pointer' }}>
            <input type="checkbox" checked={allOpenVisibleSelected} onChange={toggleSelectAllVisible} />
            Select all open ({openVisible.length})
          </label>
          {selected.size > 0 && (
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>· {selected.size} selected</span>
          )}
        </div>
      )}

      <div style={{ flex: 1, overflowY: 'auto', paddingBottom: selected.size > 0 ? 56 : 0 }}>
        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>Loading…</div>
        ) : visible.length === 0 ? (
          <div style={{ padding: '60px 20px', textAlign: 'center' }}>
            <BellOff size={32} style={{ color: 'var(--muted)', marginBottom: 10 }} />
            <div style={{ fontSize: 13, color: 'var(--muted)' }}>
              {statusTab === 'open' ? 'No open alerts' : statusTab === 'resolved' ? 'No closed alerts yet' : 'No alerts yet'}
            </div>
          </div>
        ) : (
          <div style={{ maxWidth: 820, margin: '0 auto', padding: '10px 16px' }}>
            {visible.map(a => {
              const { payload, isDangerZone, isCritical, label, color } = alertMeta(a);
              const isResolved = !!a.resolved_at;
              return (
                <div key={a.id} className="card" style={{ marginBottom: 8, padding: '12px 14px', borderLeft: `3px solid ${color}`, background: selected.has(a.id) ? 'var(--surface-2)' : undefined }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    {!isResolved && (
                      <input
                        type="checkbox"
                        checked={selected.has(a.id)}
                        onChange={() => toggleSelect(a.id)}
                        style={{ marginTop: 3, flexShrink: 0 }}
                      />
                    )}
                    <div style={{ width: 9, height: 9, borderRadius: '50%', background: color, flexShrink: 0, marginTop: 4 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 13, fontWeight: 700 }}>{label}</span>
                        {isCritical && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: color, padding: '0 5px', borderRadius: 4 }}>CRITICAL</span>}
                        {isDangerZone && a.alert_type === 'geofence_enter' && <span style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#E53935', padding: '0 5px', borderRadius: 4 }}>NO-GO</span>}
                        {a.escalated_at && <span title={`Escalated ${fmtSASTtime(a.escalated_at)} — still unacknowledged`} style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#b45309', padding: '0 5px', borderRadius: 4 }}>ESCALATED</span>}
                        {(() => {
                          const msLeft = escalationCountdownMs(a, isCritical, nowTick);
                          if (msLeft == null) return null;
                          return msLeft > 0
                            ? <span title="Re-notifies the assigned recipients if still unacknowledged" style={{ fontSize: 9, fontWeight: 700, color: '#b45309', border: '1px solid #b45309', padding: '0 5px', borderRadius: 4 }}>Escalates in {Math.max(1, Math.ceil(msLeft / 60_000))}m</span>
                            : <span title="Past the escalation threshold — re-notification is due" style={{ fontSize: 9, fontWeight: 700, color: '#fff', background: '#b45309', padding: '0 5px', borderRadius: 4, opacity: .75 }}>Escalating…</span>;
                        })()}
                        {!isResolved && a.acknowledged_at && <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)', border: '1px solid var(--border)', padding: '0 5px', borderRadius: 4, display: 'flex', alignItems: 'center', gap: 3 }}><Eye size={10} /> ACKNOWLEDGED</span>}
                        {isResolved && <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)', border: '1px solid var(--border)', padding: '0 5px', borderRadius: 4, display: 'flex', alignItems: 'center', gap: 3 }}><CheckCircle2 size={10} /> CLOSED</span>}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                        {a.bike_registration || `Bike #${a.bike_id}`} · {fmtSASTtime(a.created_at)}
                      </div>
                      {a.rider_name && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, color: 'var(--text)', marginTop: 3 }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 3 }}><User size={11} />{a.rider_name}</span>
                          {a.rider_phone && (
                            <a
                              href={`tel:${a.rider_phone}`}
                              onClick={(e) => e.stopPropagation()}
                              style={{ display: 'flex', alignItems: 'center', gap: 3, color: 'var(--primary)', textDecoration: 'none' }}
                            ><Phone size={11} />{a.rider_phone}</a>
                          )}
                        </div>
                      )}
                      {payload.speed_kmh && <div style={{ fontSize: 11, color, marginTop: 2 }}>{Math.round(payload.speed_kmh)} km/h{payload.limit_kmh ? ` (limit ${payload.limit_kmh})` : ''}</div>}
                      {payload.geofence_name && a.alert_type !== 'engine_cut_auto' && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>Zone: {payload.geofence_name}</div>}
                      {a.alert_type === 'engine_cut_auto' && <div style={{ fontSize: 11, color: '#7c3aed', marginTop: 2 }}>{payload.queued ? 'Queued — will send on reconnect' : 'Command sent'}{payload.geofence_name ? ` · triggered by: ${payload.geofence_name}` : ''}</div>}
                      {payload.idle_sec && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>Idle: {Math.round(payload.idle_sec / 60)} min</div>}
                      {payload.battery_mv && <div style={{ fontSize: 11, color: '#f97316', marginTop: 2 }}>{Math.round((payload.battery_mv - 3200) / 10)}% battery ({payload.battery_mv} mV)</div>}
                      {a.alert_type === 'theft_risk' && (
                        <>
                          <div style={{ fontSize: 11, color, marginTop: 2, fontWeight: 700 }}>Risk score: {payload.score}/100</div>
                          {Array.isArray(payload.reasons) && payload.reasons.length > 0 && (
                            <ul style={{ margin: '3px 0 0', paddingLeft: 16, fontSize: 11, color: 'var(--muted)' }}>
                              {payload.reasons.map((r, i) => <li key={i}>{r}</li>)}
                            </ul>
                          )}
                        </>
                      )}
                      {!isResolved && a.acknowledged_at && (
                        <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 6 }}>
                          Acknowledged by <strong>{a.acknowledged_by_name || 'Unknown'}</strong> · {fmtSASTtime(a.acknowledged_at)}
                        </div>
                      )}
                      {isResolved && (
                        <div style={{ marginTop: 8, padding: '8px 10px', background: 'var(--surface-2)', borderRadius: 6 }}>
                          <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                            Closed by <strong>{a.resolved_by_name || 'Unknown'}</strong> · {fmtSASTtime(a.resolved_at)}
                            {a.acknowledged_by_name && a.acknowledged_by_name !== a.resolved_by_name && <> · acknowledged by {a.acknowledged_by_name}</>}
                          </div>
                          {a.resolution_outcome && (
                            <div style={{ marginTop: 4 }}>
                              <span style={{ display: 'inline-block', padding: '1px 8px', borderRadius: 9, fontSize: 10, fontWeight: 700, color: '#fff', background: OUTCOME_COLORS[a.resolution_outcome] || '#6b7280' }}>
                                {outcomeLabel(a.resolution_outcome)}
                              </span>
                            </div>
                          )}
                          {a.resolution_comment && <div style={{ fontSize: 11, marginTop: 3 }}>{a.resolution_comment}</div>}
                        </div>
                      )}
                    </div>
                    {!isResolved && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
                        <button className="btn btn-sm btn-primary" style={{ fontSize: 11 }} onClick={() => openResolve(a)}>Close alert</button>
                        {!a.acknowledged_at && (
                          <button
                            className="btn btn-sm btn-secondary"
                            style={{ fontSize: 11 }}
                            disabled={acking.has(a.id)}
                            onClick={() => acknowledgeAlert(a.id)}
                          >{acking.has(a.id) ? 'Ack…' : 'Ack'}</button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {selected.size > 0 && (
        <div style={{
          position: 'absolute', left: '50%', bottom: 18, transform: 'translateX(-50%)',
          display: 'flex', alignItems: 'center', gap: 12, padding: '8px 10px 8px 16px',
          background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 10,
          boxShadow: '0 6px 20px rgba(0,0,0,.35)', zIndex: 20,
        }}>
          <span style={{ fontSize: 12, fontWeight: 700 }}>{selected.size} alert{selected.size !== 1 ? 's' : ''} selected</span>
          <button className="btn btn-sm btn-primary" onClick={openBulkResolve}>Close {selected.size} alert{selected.size !== 1 ? 's' : ''}</button>
          <button
            onClick={() => setSelected(new Set())}
            title="Clear selection"
            style={{ background: 'transparent', border: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'flex', padding: 4 }}
          ><X size={14} /></button>
        </div>
      )}

      <Modal isOpen={!!resolving} onClose={closeResolve} title="Close alert">
        {resolving && (
          <div style={{ minWidth: 360 }}>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
              {alertMeta(resolving).label} · {resolving.bike_registration || `Bike #${resolving.bike_id}`} · {fmtSASTtime(resolving.created_at)}
            </div>
            <label className="label" style={{ fontSize: 12 }}>What happened?</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
              {ALERT_OUTCOMES.map(o => (
                <button key={o.id} className="btn btn-sm btn-secondary" title={o.hint} disabled={submitting}
                  onClick={() => submitResolve(o.id)}
                  style={{ justifyContent: 'flex-start', gap: 8, borderLeft: `3px solid ${OUTCOME_COLORS[o.id]}` }}>
                  {o.label}
                </button>
              ))}
            </div>
            <label className="label" style={{ fontSize: 12 }}>Note (optional)</label>
            <textarea
              rows={3}
              value={comment}
              onChange={e => setComment(e.target.value)}
              placeholder="Anything worth knowing later"
              style={{ width: '100%', resize: 'vertical' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="btn btn-sm btn-secondary" onClick={closeResolve} disabled={submitting}>Cancel</button>
              <button className="btn btn-sm btn-primary" onClick={() => submitResolve(null)} disabled={submitting || !comment.trim()}>
                {submitting ? 'Closing…' : 'Close with note only'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal isOpen={bulkResolving} onClose={closeBulkResolve} title={`Close ${selected.size} alert${selected.size !== 1 ? 's' : ''}`}>
        <div style={{ minWidth: 360 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
            This comment will be recorded on all {selected.size} selected alert{selected.size !== 1 ? 's' : ''} for audit purposes.
          </div>
          <label className="label" style={{ fontSize: 12 }}>What happened?</label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
            {ALERT_OUTCOMES.map(o => (
              <button key={o.id} className="btn btn-sm btn-secondary" title={o.hint} disabled={bulkSubmitting}
                onClick={() => submitBulkResolve(o.id)}
                style={{ justifyContent: 'flex-start', gap: 8, borderLeft: `3px solid ${OUTCOME_COLORS[o.id]}` }}>
                {o.label}
              </button>
            ))}
          </div>
          <label className="label" style={{ fontSize: 12 }}>Note (optional)</label>
          <textarea
            rows={3}
            value={bulkComment}
            onChange={e => setBulkComment(e.target.value)}
            placeholder="Anything worth knowing later"
            style={{ width: '100%', resize: 'vertical' }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <button className="btn btn-sm btn-secondary" onClick={closeBulkResolve} disabled={bulkSubmitting}>Cancel</button>
            <button className="btn btn-sm btn-primary" onClick={() => submitBulkResolve(null)} disabled={bulkSubmitting || !bulkComment.trim()}>
              {bulkSubmitting ? 'Closing…' : `Close ${selected.size} with note only`}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
