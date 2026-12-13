import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { api, AUTH_USER_KEY, clearAuthStorage, setCsrfToken } from '../utils/api';

const AuthContext = createContext();

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    try {
      const userStr = sessionStorage.getItem(AUTH_USER_KEY) || localStorage.getItem(AUTH_USER_KEY);
      return JSON.parse(userStr || 'null');
    } catch {
      return null;
    }
  });

  const [authLoading, setAuthLoading] = useState(true);

  const [riderPersona, setRiderPersonaState] = useState(() => {
    return localStorage.getItem('ryvon-rider-persona') || 'Alpine Tourer';
  });

  const setRiderPersona = (persona) => {
    setRiderPersonaState(persona);
    localStorage.setItem('ryvon-rider-persona', persona);
  };

  const saveAuthUser = useCallback((u, rememberMe = true) => {
    setUser(u);
    if (!u) {
      clearAuthStorage();
      return;
    }
    // Never persist raw driving licence numbers or tokens in browser local/session storage
    const safeSnapshot = JSON.stringify({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role || 'RIDER',
      emailVerified: Boolean(u.emailVerified),
      phoneVerified: Boolean(u.phoneVerified),
      mfaEnabled: Boolean(u.mfaEnabled),
    });
    try {
      if (rememberMe) {
        localStorage.setItem(AUTH_USER_KEY, safeSnapshot);
        sessionStorage.removeItem(AUTH_USER_KEY);
      } else {
        sessionStorage.setItem(AUTH_USER_KEY, safeSnapshot);
        localStorage.removeItem(AUTH_USER_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const refreshMe = useCallback(async () => {
    try {
      const res = await api.get('/auth/me');
      const userData = res?.user || (res?.email ? res : null);
      if (res?.csrfToken) setCsrfToken(res.csrfToken);
      if (userData && userData.email) {
        saveAuthUser(userData, !sessionStorage.getItem(AUTH_USER_KEY));
        return userData;
      }
      return null;
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        clearAuthStorage();
        setUser(null);
      }
      return null;
    } finally {
      setAuthLoading(false);
    }
  }, [saveAuthUser]);

  // Verify HttpOnly session cookie on mount
  useEffect(() => {
    let active = true;
    (async () => {
      if (!active) return;
      await refreshMe();
    })();
    return () => { active = false; };
  }, [refreshMe]);

  const migrateGuestData = useCallback((currentUser) => {
    if (!currentUser || !currentUser.email) return;
    try {
      const email = currentUser.email.toLowerCase();
      const guestWishes = JSON.parse(localStorage.getItem('rideos-wishlist') || '[]');
      if (guestWishes.length > 0) {
        const userWishesKey = `rideos-wishlist-${email}`;
        const userWishes = JSON.parse(localStorage.getItem(userWishesKey) || '[]');
        if (userWishes.length === 0) {
          localStorage.setItem(userWishesKey, JSON.stringify(guestWishes));
        }
      }
      const guestComps = JSON.parse(localStorage.getItem('rideos-comparisons') || '[]');
      if (guestComps.length > 0) {
        const userCompsKey = `rideos-comparisons-${email}`;
        const userComps = JSON.parse(localStorage.getItem(userCompsKey) || '[]');
        if (userComps.length === 0) {
          localStorage.setItem(userCompsKey, JSON.stringify(guestComps));
        }
      }
    } catch (e) {
      console.error('Migration error:', e);
    }
  }, []);

  const handleAuthError = (err, fallbackMessage) => {
    if (err.status === 401 || err.code === 'UNAUTHORIZED') {
      return err.message || 'Invalid email or password.';
    }
    if (err.status === 429) {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    if (err.code === 'BACKEND_NOT_CONFIGURED' || err.code === 'BACKEND_INIT_FAILED') {
      return err.message || 'Backend configuration is incomplete on this deployment.';
    }
    if (err.code === 'DATABASE_UNAVAILABLE' || err.code === 'DB_DOWN') {
      return 'Database service is temporarily unavailable. Please try again shortly.';
    }
    if (err.isNetworkError || err.code === 'BACKEND_OFFLINE') {
      return err.message || 'Unable to connect to the server. Please verify the backend service is running.';
    }
    if (err.status === 503) {
      return err.message || 'Service is temporarily unavailable. Please try again shortly.';
    }
    return err.message || fallbackMessage;
  };

  const login = async (email, password, rememberMe = true) => {
    if (!email || !password) {
      return { success: false, error: 'Email and password are required.' };
    }
    const cleanEmail = email.trim().toLowerCase();
    try {
      const authData = await api.post('/auth/login', { email: cleanEmail, password, rememberMe: Boolean(rememberMe) });
      if (authData?.mfaRequired) {
        return {
          success: false,
          mfaRequired: true,
          challengeToken: authData.challengeToken,
          rememberMe,
        };
      }
      if (authData?.user) {
        if (authData.csrfToken) setCsrfToken(authData.csrfToken);
        saveAuthUser(authData.user, rememberMe);
        migrateGuestData(authData.user);
        return { success: true, user: authData.user };
      }
      return { success: false, error: 'Invalid email or password.' };
    } catch (err) {
      return { success: false, error: handleAuthError(err, 'Invalid email or password.') };
    }
  };

  const completeMfaLogin = async (challengeToken, code, rememberMe = true) => {
    try {
      const authData = await api.post('/auth/login/mfa', { challengeToken, code });
      if (authData?.user) {
        if (authData.csrfToken) setCsrfToken(authData.csrfToken);
        saveAuthUser(authData.user, rememberMe);
        migrateGuestData(authData.user);
        return { success: true, user: authData.user };
      }
      return { success: false, error: 'Invalid authenticator code.' };
    } catch (err) {
      return { success: false, error: handleAuthError(err, 'Invalid authenticator code.') };
    }
  };

  const register = async (userDataOrName, emailParam, passwordParam, rememberMe = true) => {
    let userData = {};
    let rem = rememberMe;

    if (typeof userDataOrName === 'object' && userDataOrName !== null) {
      userData = { ...userDataOrName };
      if (typeof emailParam === 'boolean') rem = emailParam;
    } else {
      userData = { name: userDataOrName, email: emailParam, password: passwordParam };
    }

    if (!userData.email || !userData.password || !userData.name) {
      return { success: false, error: 'Name, email, and password are required.' };
    }

    userData.email = userData.email.trim().toLowerCase();
    userData.name = userData.name.trim();

    try {
      const authData = await api.post('/auth/register', userData);
      if (authData?.user) {
        if (authData.csrfToken) setCsrfToken(authData.csrfToken);
        saveAuthUser(authData.user, rem);
        migrateGuestData(authData.user);
        return {
          success: true,
          user: authData.user,
          verificationDeliveryStatus: authData.verificationDeliveryStatus,
          devVerificationToken: authData.devVerificationToken,
        };
      }
      return { success: false, error: 'Registration failed.' };
    } catch (err) {
      if (err.status === 409 || err.code === 'EMAIL_TAKEN') {
        return { success: false, error: 'An account with this email already exists. Please sign in.' };
      }
      if (err.status === 400) {
        const detailMsg = err.details && Array.isArray(err.details) ? err.details.map((d) => d.message).join('. ') : err.message;
        return { success: false, error: detailMsg || 'Please provide valid registration details.' };
      }
      return { success: false, error: handleAuthError(err, 'Registration failed. Please check your details.') };
    }
  };

  // OAuth must never fabricate synthetic sessions. Fails closed until real provider OAuth is configured.
  const loginOAuth = async () => {
    try {
      const status = await api.get('/auth/oauth/status');
      return {
        success: false,
        error: status?.message || 'OAuth sign-in is disabled until real provider credentials are configured.',
      };
    } catch {
      return {
        success: false,
        error: 'OAuth sign-in is disabled until real provider credentials and callback URLs are configured.',
      };
    }
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout', {});
    } catch {
      // always clear local session state
    }
    setUser(null);
    clearAuthStorage();
  };

  const logoutAll = async () => {
    try {
      await api.post('/auth/logout-all', {});
    } catch {
      // clear local state regardless
    }
    setUser(null);
    clearAuthStorage();
  };

  const updateUser = async (updates) => {
    const res = await api.patch('/users/me', updates);
    const updatedUser = res?.user || { ...user, ...updates };
    saveAuthUser(updatedUser, !sessionStorage.getItem(AUTH_USER_KEY));
    return updatedUser;
  };

  const changePassword = async (currentPassword, newPassword) => {
    try {
      const res = await api.post('/auth/change-password', { currentPassword, newPassword });
      return { success: true, message: res.message || 'Password updated successfully' };
    } catch (err) {
      return { success: false, error: err.message || 'Failed to update password' };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token: null,
        authLoading,
        isAuthenticated: Boolean(user),
        isStaff: Boolean(user && (user.role === 'STAFF' || user.role === 'ADMIN')),
        riderPersona,
        setRiderPersona,
        login,
        completeMfaLogin,
        register,
        loginOAuth,
        logout,
        logoutAll,
        refreshMe,
        updateUser,
        changePassword,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    return {
      user: null,
      token: null,
      authLoading: false,
      isAuthenticated: false,
      isStaff: false,
      riderPersona: 'Alpine Tourer',
      setRiderPersona: () => {},
      login: async () => ({ success: false, error: 'Auth context missing' }),
      completeMfaLogin: async () => ({ success: false, error: 'Auth context missing' }),
      register: async () => ({ success: false, error: 'Auth context missing' }),
      loginOAuth: async () => ({ success: false, error: 'Auth context missing' }),
      logout: async () => {},
      logoutAll: async () => {},
      refreshMe: async () => null,
      updateUser: async () => {},
    };
  }
  return context;
}
