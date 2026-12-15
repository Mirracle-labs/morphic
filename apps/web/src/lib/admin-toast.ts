export type AdminToastType = 'success' | 'error';

export interface AdminToast {
  id: number;
  type: AdminToastType;
  text: string;
}

export const ADMIN_TOAST_MAX = 3;
export const ADMIN_TOAST_SUCCESS_MS = 8_000;

type Listener = () => void;

export interface AdminToastStore {
  publish: (toast: { type: AdminToastType; text: string }) => number;
  dismiss: (id: number) => void;
  clearTimers: () => void;
  clear: () => void;
  subscribe: (listener: Listener) => () => void;
  getSnapshot: () => readonly AdminToast[];
}

export function createAdminToastStore(): AdminToastStore {
  let nextId = 0;
  let toasts: AdminToast[] = [];
  const listeners = new Set<Listener>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const cancelTimer = (id: number) => {
    const handle = timers.get(id);
    if (handle !== undefined) {
      clearTimeout(handle);
      timers.delete(id);
    }
  };

  const dismiss = (id: number) => {
    cancelTimer(id);
    const next = toasts.filter((t) => t.id !== id);
    if (next.length === toasts.length) return;
    toasts = next;
    notify();
  };

  const publish = (input: { type: AdminToastType; text: string }): number => {
    const id = ++nextId;
    const item: AdminToast = { id, type: input.type, text: input.text };
    const combined = [...toasts, item];

    if (combined.length > ADMIN_TOAST_MAX) {
      const evicted = combined.slice(0, combined.length - ADMIN_TOAST_MAX);
      for (const old of evicted) {
        cancelTimer(old.id);
      }
      toasts = combined.slice(combined.length - ADMIN_TOAST_MAX);
    } else {
      toasts = combined;
    }

    if (item.type === 'success') {
      const handle = setTimeout(() => {
        dismiss(id);
      }, ADMIN_TOAST_SUCCESS_MS);
      timers.set(id, handle);
    }

    notify();
    return id;
  };

  const clearTimers = () => {
    for (const handle of timers.values()) {
      clearTimeout(handle);
    }
    timers.clear();
  };

  const clear = () => {
    clearTimers();
    if (toasts.length === 0) return;
    toasts = [];
    notify();
  };

  const subscribe = (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = (): readonly AdminToast[] => toasts;

  return { publish, dismiss, clearTimers, clear, subscribe, getSnapshot };
}

const defaultStore = createAdminToastStore();

export const publishAdminToast = defaultStore.publish;
export const dismissAdminToast = defaultStore.dismiss;
export const clearAdminToastTimers = defaultStore.clearTimers;
export const subscribeAdminToasts = defaultStore.subscribe;
export const getAdminToastsSnapshot = defaultStore.getSnapshot;
