import { useEffect, useState, useMemo } from 'react';
import { RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api';
import { Loading, fmtDate } from '../../components/ui';

export default function AdminApiKeys() {
  const [loading, setLoading] = useState(true);
  const [apiKeys, setApiKeys] = useState([]);
  const [orgs, setOrgs] = useState([]);
  const [orgFilter, setOrgFilter] = useState('');
  const [showRevoked, setShowRevoked] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [keysRes, orgsRes] = await Promise.all([
        api.get('/admin/api-keys'),
        api.get('/admin/organizations'),
      ]);
      setApiKeys(keysRes.data.api_keys || []);
      setOrgs(orgsRes.data || []);
    } catch {
      toast.error('Could not load API keys');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const revoke = async (keyItem) => {
    if (!window.confirm(`Revoke API key "${keyItem.name}" for ${keyItem.org_name}? The fleet owner's integration will stop working immediately.`)) return;
    try {
      await api.delete(`/admin/api-keys/${keyItem.id}`);
      toast.success('API key revoked');
      setApiKeys(prev => prev.map(k => k.id === keyItem.id ? { ...k, revoked_at: new Date().toISOString() } : k));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not revoke key');
    }
  };

  const filtered = useMemo(() => apiKeys.filter(k => {
    if (orgFilter && String(k.organization_id) !== orgFilter) return false;
    if (!showRevoked && k.revoked_at) return false;
    return true;
  }), [apiKeys, orgFilter, showRevoked]);

  const active = filtered.filter(k => !k.revoked_at).length;

  if (loading) return <Loading />;

  return (
    <>
      <div className="row mb-4" style={{ justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title">API Keys</h1>
          <p className="page-sub">{active} active key{active !== 1 ? 's' : ''} across all fleet owners</p>
        </div>
        <button className="btn btn-sm btn-secondary" onClick={load}><RefreshCw size={13} /> Refresh</button>
      </div>

      <div className="row mb-3" style={{ gap: 8, flexWrap: 'wrap' }}>
        <select
          value={orgFilter}
          onChange={e => setOrgFilter(e.target.value)}
          className="btn btn-sm btn-secondary"
          style={{ fontFamily: 'inherit', cursor: 'pointer' }}
        >
          <option value="">All organisations</option>
          {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <button
          className={`btn btn-sm ${showRevoked ? 'btn-danger' : 'btn-secondary'}`}
          onClick={() => setShowRevoked(v => !v)}
        >{showRevoked ? 'Hiding revoked' : 'Show revoked'}</button>
      </div>

      <div className="card" style={{ padding: 0 }}>
        {!filtered.length ? (
          <div style={{ padding: '40px 20px', textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
            No API keys{orgFilter ? ' for this organisation' : ''}{!showRevoked ? ' (active only)' : ''}.
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Organisation</th>
                <th>Key name</th>
                <th>Prefix</th>
                <th>Created by</th>
                <th>Created</th>
                <th>Last used</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(k => (
                <tr key={k.id}>
                  <td style={{ fontWeight: 500 }}>{k.org_name || <span className="muted">—</span>}</td>
                  <td>{k.name}</td>
                  <td><code style={{ fontSize: 12 }}>{k.key_prefix}…</code></td>
                  <td className="muted text-sm">{k.created_by_name || '—'}</td>
                  <td>{fmtDate(k.created_at)}</td>
                  <td>{k.last_used_at ? fmtDate(k.last_used_at) : <span className="muted text-xs">Never</span>}</td>
                  <td>
                    {k.revoked_at
                      ? <span style={{ color: 'var(--danger)', fontSize: 12 }}>Revoked {fmtDate(k.revoked_at)}</span>
                      : <span style={{ color: 'var(--success)', fontSize: 12 }}>Active</span>}
                  </td>
                  <td>
                    {!k.revoked_at && (
                      <button className="btn btn-sm btn-danger" onClick={() => revoke(k)}>Revoke</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
