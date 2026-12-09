import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import api from '../utils/api';
import { getTodayDateString } from '../utils/dateValidation';
import { useAuth } from './AuthContext';

const DELETED_BOOKINGS_STORAGE_KEY = 'ryvon-deleted-booking-ids';

const getDeletedBookingIds = () => {
  try {
    const raw = localStorage.getItem(DELETED_BOOKINGS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

const BookingContext = createContext(null);

const normalizeBookingStatuses = (list) => {
  if (!Array.isArray(list)) return [];
  const today = getTodayDateString();
  return list.map((item) => {
    if (
      item.status === 'Cancelled' ||
      item.bookingStatus === 'Cancelled' ||
      item.operationalStatus === 'CANCELLED' ||
      item.operationalStatus === 'HOLD_EXPIRED' ||
      item.operationalStatus === 'REJECTED'
    ) {
      const label =
        item.operationalStatus === 'REJECTED'
          ? 'Rejected'
          : item.operationalStatus === 'HOLD_EXPIRED'
            ? 'Expired'
            : 'Cancelled';
      return {
        ...item,
        status: label,
        bookingStatus: label,
      };
    }

    let computedStatus = item.status || item.bookingStatus || 'Upcoming';
    const sDate = item.startDate || item.pickupDate;
    const eDate = item.endDate || item.returnDate;
    if (sDate && eDate) {
      if (sDate > today) {
        computedStatus = 'Upcoming';
      } else if (sDate <= today && eDate >= today) {
        computedStatus = 'Active';
      } else if (eDate < today) {
        computedStatus = 'Completed';
      }
    }

    return {
      ...item,
      status: computedStatus,
      bookingStatus: computedStatus,
    };
  });
};

export function BookingProvider({ children }) {
  const { user, isAuthenticated } = useAuth();
  const userEmail = (user?.email || '').toLowerCase().trim();
  const storageKey = userEmail ? `rideos-bookings-${userEmail}` : 'rideos-bookings-guest';

  const loadCachedBookings = useCallback((currentUser) => {
    if (!currentUser || !currentUser.email) return [];
    const key = `rideos-bookings-${currentUser.email.toLowerCase().trim()}`;
    const deletedIds = getDeletedBookingIds();
    try {
      const stored = localStorage.getItem(key);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          return normalizeBookingStatuses(parsed.filter((b) => !deletedIds.includes(b.id)));
        }
      }
      return [];
    } catch {
      return [];
    }
  }, []);

  const [bookings, setBookings] = useState(() => loadCachedBookings(user));
  const [bookingsLoading, setBookingsLoading] = useState(false);

  const reloadBookings = useCallback(async () => {
    if (!isAuthenticated || !user?.email) {
      setBookings([]);
      return [];
    }
    setBookingsLoading(true);
    try {
      const serverBookings = await api.get('/bookings');
      const normalized = normalizeBookingStatuses(Array.isArray(serverBookings) ? serverBookings : []);
      setBookings(normalized);
      try {
        localStorage.setItem(storageKey, JSON.stringify(normalized));
      } catch {
        // ignore cache failure
      }
      return normalized;
    } catch {
      // Keep previously loaded/cached state if network fails temporarily without inventing fake bookings
      const fallback = loadCachedBookings(user);
      setBookings(fallback);
      return fallback;
    } finally {
      setBookingsLoading(false);
    }
  }, [isAuthenticated, user, storageKey, loadCachedBookings]);

  useEffect(() => {
    reloadBookings();
  }, [userEmail, isAuthenticated]);

  const addBooking = useCallback(
    (newBooking) => {
      if (!newBooking) return null;
      setBookings((prev) => {
        const updated = normalizeBookingStatuses([newBooking, ...prev.filter((b) => b.id !== newBooking.id)]);
        try {
          localStorage.setItem(storageKey, JSON.stringify(updated));
        } catch {
          // ignore
        }
        return updated;
      });
      return newBooking;
    },
    [storageKey]
  );

  const cancelBooking = useCallback(
    async (bookingId) => {
      const cleanId = String(bookingId).replace(/^#/, '').trim();
      try {
        const res = await api.patch(`/bookings/${encodeURIComponent(cleanId)}/cancel`, {});
        const updatedServer = res?.booking || res;
        setBookings((prev) => {
          const updated = normalizeBookingStatuses(
            prev.map((b) =>
              b.id === cleanId || b.id === bookingId || b.bookingId === cleanId
                ? {
                    ...b,
                    ...(updatedServer && typeof updatedServer === 'object' ? updatedServer : {}),
                    status: 'Cancelled',
                    bookingStatus: 'Cancelled',
                    operationalStatus: 'CANCELLED',
                    cancelledAt: updatedServer?.cancelledAt || new Date().toISOString(),
                  }
                : b
            )
          );
          try {
            localStorage.setItem(storageKey, JSON.stringify(updated));
          } catch {}
          return updated;
        });
        return true;
      } catch {
        return false;
      }
    },
    [storageKey]
  );

  const deleteBooking = useCallback(
    (bookingId) => {
      const cleanId = String(bookingId).replace(/^#/, '').trim();
      try {
        const deletedIds = getDeletedBookingIds();
        if (!deletedIds.includes(cleanId)) {
          deletedIds.push(cleanId);
          localStorage.setItem(DELETED_BOOKINGS_STORAGE_KEY, JSON.stringify(deletedIds));
        }
      } catch {}

      let deletedSuccess = false;
      setBookings((prev) => {
        const target = prev.find((b) => b.id === cleanId || b.id === bookingId || b.bookingId === cleanId);
        if (!target) return prev;
        deletedSuccess = true;
        const updated = normalizeBookingStatuses(
          prev.filter((b) => b.id !== cleanId && b.id !== bookingId && b.bookingId !== cleanId)
        );
        try {
          localStorage.setItem(storageKey, JSON.stringify(updated));
        } catch {}
        return updated;
      });
      return deletedSuccess;
    },
    [storageKey]
  );

  const updateBooking = useCallback(
    (bookingId, updatedFields) => {
      let updatedBooking = null;
      setBookings((prev) => {
        const cleanId = String(bookingId).replace(/^#/, '').trim();
        const updated = normalizeBookingStatuses(
          prev.map((b) => {
            if (b.id === cleanId || b.id === bookingId || b.bookingId === cleanId) {
              updatedBooking = { ...b, ...updatedFields };
              return updatedBooking;
            }
            return b;
          })
        );
        try {
          localStorage.setItem(storageKey, JSON.stringify(updated));
        } catch {}
        return updated;
      });
      return updatedBooking;
    },
    [storageKey]
  );

  const extendBooking = useCallback(
    (bookingId, extraDays = 1) => {
      // Extensions require backend availability & operator approval; update local reference only if caller updates it.
      const target = bookings.find((b) => b.id === String(bookingId).replace(/^#/, '').trim());
      if (!target) return null;
      return { ...target, extensionRequestedDays: extraDays };
    },
    [bookings]
  );

  const getBooking = useCallback(
    (bookingId) => {
      if (!bookingId) return null;
      const cleanId = String(bookingId).replace(/^#/, '').trim();
      return bookings.find((b) => b.id === cleanId || b.id === bookingId || b.bookingId === cleanId) || null;
    },
    [bookings]
  );

  const stats = useMemo(() => {
    const total = bookings.length;
    const active = bookings.filter((b) => b.status === 'Active').length;
    const upcoming = bookings.filter((b) => b.status === 'Upcoming').length;
    const completed = bookings.filter((b) => b.status === 'Completed').length;
    const cancelled = bookings.filter((b) => b.status === 'Cancelled' || b.status === 'Rejected' || b.status === 'Expired').length;

    const distance = bookings
      .filter((b) => b.status !== 'Cancelled' && b.status !== 'Rejected' && b.status !== 'Expired')
      .reduce((sum, b) => sum + (Number(b.duration) || 1) * 260, 0);

    return { total, active, upcoming, completed, cancelled, distance };
  }, [bookings]);

  const value = useMemo(
    () => ({
      bookings,
      bookingsLoading,
      stats,
      addBooking,
      cancelBooking,
      deleteBooking,
      updateBooking,
      extendBooking,
      getBooking,
      reloadBookings,
    }),
    [bookings, bookingsLoading, stats, addBooking, cancelBooking, deleteBooking, updateBooking, extendBooking, getBooking, reloadBookings]
  );

  return <BookingContext.Provider value={value}>{children}</BookingContext.Provider>;
}

export function useBookings() {
  const context = useContext(BookingContext);
  if (!context) {
    throw new Error('useBookings must be used within a BookingProvider');
  }
  return context;
}
