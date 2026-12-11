import { createContext, useContext, useState, useEffect } from 'react';
import api from './api';
import { trackAnalyticsEvent } from './analytics';
import { clearCache } from './offlineCache';
import { local, session, parseJson } from './safeStorage';

const AuthCtx = createContext();
export const useAuth = () => useContext(AuthCtx);

export function AuthProvider({ children }) {
  // An impersonation record, once present, wins outright — it is not a value
  // to fall back from. Reading it as "use the real user if this one does not
  // parse" would put the operator's own identity on screen under a session
  // that still carries someone else's token.
  const [user, setUser] = useState(() => {
    const impersonated = session.get('of_imp_user');
    if (impersonated) return parseJson(impersonated);
    return parseJson(local.get('of_user'));
  });
  // These two run while the provider renders, and this provider wraps the
  // router. Read straight off localStorage they threw in any browser that
  // refuses site data, which did not sign the person out — it took the whole
  // app down to a white screen before a single route mounted.
  const [loading, setLoading] = useState(
    !!(session.get('of_imp_token') || local.get('of_token'))
  );
  const isImpersonating = !!session.get('of_imp_token');

  useEffect(() => {
    const impToken = session.get('of_imp_token');
    if (impToken && !user) {
      setLoading(true);
      api.get('/auth/me').then(r => {
        setUser(r.data.user);
        session.set('of_imp_user', JSON.stringify(r.data.user));
      }).catch(() => {
        session.remove('of_imp_token');
        session.remove('of_imp_user');
      }).finally(() => setLoading(false));
    } else if (local.get('of_token') && !user) {
      setLoading(true);
      api.get('/auth/me').then(r => {
        setUser(r.data.user);
        local.set('of_user', JSON.stringify(r.data.user));
      }).catch(() => {
        local.remove('of_token');
        local.remove('of_user');
      }).finally(() => setLoading(false));
    } else {
      setLoading(false);
    }
  }, []);

  const login = async (email, password) => {
    try {
      const { data } = await api.post('/auth/login', { email, password });
      localStorage.setItem('of_token', data.token);
      localStorage.setItem('of_user', JSON.stringify(data.user));
      setUser(data.user);
      trackAnalyticsEvent('login_success', {
        login_role: data.user?.role || 'unknown',
        login_method: 'password'
      });
      return data.user;
    } catch (error) {
      trackAnalyticsEvent('login_failed', {
        login_method: 'password',
        error_message: error.response?.data?.error || 'Login failed'
      });
      throw error;
    }
  };

  const signup = async (payload) => {
    try {
      const { data } = await api.post('/auth/signup', payload);
      localStorage.setItem('of_token', data.token);
      localStorage.setItem('of_user', JSON.stringify(data.user));
      setUser(data.user);
      trackAnalyticsEvent('sign_up', {
        signup_type: 'rider_basic',
        user_role: data.user?.role || 'rider'
      });
      return data.user;
    } catch (error) {
      trackAnalyticsEvent('sign_up_failed', {
        signup_type: 'rider_basic',
        error_message: error.response?.data?.error || 'Sign up failed'
      });
      throw error;
    }
  };

  const signupFleet = async (payload) => {
    try {
      const { data } = await api.post('/auth/fleet/signup', payload);
      localStorage.setItem('of_token', data.token);
      localStorage.setItem('of_user', JSON.stringify(data.user));
      setUser(data.user);
      trackAnalyticsEvent('sign_up', {
        signup_type: 'fleet_owner',
        user_role: data.user?.role || 'fleet_owner_admin',
        organization_slug: data.user?.organization_slug || undefined
      });
      return data.user;
    } catch (error) {
      trackAnalyticsEvent('sign_up_failed', {
        signup_type: 'fleet_owner',
        error_message: error.response?.data?.error || 'Fleet signup failed'
      });
      throw error;
    }
  };

  const logout = () => {
    trackAnalyticsEvent('logout', { user_role: user?.role || 'unknown' });
    sessionStorage.removeItem('of_imp_token');
    sessionStorage.removeItem('of_imp_user');
    localStorage.removeItem('of_token');
    localStorage.removeItem('of_user');
    clearCache();
    setUser(null);
  };

  const exitImpersonation = () => {
    sessionStorage.removeItem('of_imp_token');
    sessionStorage.removeItem('of_imp_user');
    window.close();
  };

  return <AuthCtx.Provider value={{ user, login, signup, signupFleet, logout, loading, isImpersonating, exitImpersonation }}>{children}</AuthCtx.Provider>;
}
