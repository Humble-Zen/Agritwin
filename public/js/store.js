// Tiny global store + pub/sub.
export const state = {
  user: null,         // { id, email, name } when signed in
  farms: [],          // all farms (live)
  farmsLoaded: false,
  alerts: [],         // all alerts (live, newest first)
};

const listeners = new Set();

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setState(patch) {
  Object.assign(state, patch);
  listeners.forEach((fn) => {
    try {
      fn(state);
    } catch (e) {
      console.error(e);
    }
  });
}

export const openAlerts = () => state.alerts.filter((a) => !a.resolved);
