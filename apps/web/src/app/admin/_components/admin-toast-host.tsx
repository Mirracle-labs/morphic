'use client';

import { useEffect, useSyncExternalStore } from 'react';
import {
  clearAdminToastTimers,
  dismissAdminToast,
  getAdminToastsSnapshot,
  subscribeAdminToasts,
  type AdminToast,
} from '@/lib/admin-toast';
import { ToastBanner } from '../models/models-forms';

const EMPTY_TOASTS: readonly AdminToast[] = [];
const getServerSnapshot = (): readonly AdminToast[] => EMPTY_TOASTS;

/**
 * Mounted once in AdminLayout so action feedback survives row unmounts and
 * page revalidations after destructive or list-filtering server actions.
 */
export function AdminToastHost() {
  const toasts = useSyncExternalStore(
    subscribeAdminToasts,
    getAdminToastsSnapshot,
    getServerSnapshot,
  );

  useEffect(() => {
    return () => {
      clearAdminToastTimers();
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed top-5 right-5 z-50 w-[calc(100vw-2rem)] max-w-md space-y-2 pointer-events-none"
    >
      {toasts.map((toast) => (
        <div key={toast.id} className="pointer-events-auto shadow-xl rounded-2xl [&>div]:mb-0">
          <ToastBanner
            toast={{ type: toast.type, text: toast.text }}
            onClose={() => dismissAdminToast(toast.id)}
          />
        </div>
      ))}
    </div>
  );
}
