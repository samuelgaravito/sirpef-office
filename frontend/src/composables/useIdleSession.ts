import { onMounted, onUnmounted, watch, type Ref } from 'vue';

import { api } from '@/api/client';

interface IdleSessionOptions {
  enabled: Ref<boolean>;
  idleMinutes: Ref<number>;
  onIdle: () => void;
}

const ACTIVITY_EVENTS = [
  'mousemove',
  'mousedown',
  'keydown',
  'touchstart',
  'scroll',
  'wheel',
] as const;

/**
 * Cierra la sesión tras un periodo sin actividad real.
 *
 * El latido a /auth/activity es lo que mantiene viva la sesión en el servidor:
 * el sondeo de la bandeja y el WebSocket no cuentan como actividad. Así una
 * pestaña abierta toda la tarde sin uso no impide el cierre por seguridad.
 */
export function useIdleSession(options: IdleSessionOptions): void {
  const STORAGE_KEY = 'sirpefoffice:last-activity';
  let timer: number | undefined;
  let lastHeartbeat = 0;
  let lastActivityWrite = 0;
  let memoryLastActivity = 0;

  const readLastActivity = (): number => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      const value = raw ? Number(raw) : NaN;
      return Number.isFinite(value) ? value : memoryLastActivity || Date.now();
    } catch {
      return memoryLastActivity || Date.now();
    }
  };

  const writeLastActivity = (): void => {
    const now = Date.now();
    memoryLastActivity = now;
    if (now - lastActivityWrite < 5_000) return;
    lastActivityWrite = now;
    try {
      window.localStorage.setItem(STORAGE_KEY, String(now));
    } catch {
      // Almacenamiento bloqueado: cada pestaña lleva su propio temporizador.
    }
  };

  const clearTimer = (): void => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };

  const sendHeartbeat = (): void => {
    if (!options.enabled.value) return;
    const now = Date.now();
    if (now - lastHeartbeat < 60_000) return;
    lastHeartbeat = now;
    void api.post('/auth/activity').catch(() => {
      // Si la sesión ya no vale, api/client emite sirpef:session-ended.
    });
  };

  const schedule = (): void => {
    clearTimer();
    const minutes = options.idleMinutes.value;
    if (!options.enabled.value || minutes <= 0) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      const lastActivity = readLastActivity();
      const remaining =
        minutes * 60_000 - (Date.now() - lastActivity);
      if (remaining > 1_000) {
        // Otra pestaña estuvo activa: se reprograma en vez de cerrar todo.
        timer = window.setTimeout(() => {
          timer = undefined;
          if (Date.now() - readLastActivity() >= minutes * 60_000) {
            options.onIdle();
          } else {
            schedule();
          }
        }, remaining);
        return;
      }
      options.onIdle();
    }, minutes * 60_000);
  };

  const onActivity = (): void => {
    if (!options.enabled.value) return;
    writeLastActivity();
    schedule();
    sendHeartbeat();
  };

  const onVisibilityChange = (): void => {
    if (options.enabled.value && document.visibilityState === 'visible') {
      onActivity();
    }
  };

  const attach = (): void => {
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, onActivity, { passive: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
  };

  const detach = (): void => {
    for (const event of ACTIVITY_EVENTS) {
      window.removeEventListener(event, onActivity);
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };

  watch(
    [options.enabled, options.idleMinutes],
    ([enabled]) => {
      if (enabled) {
        lastHeartbeat = 0;
        lastActivityWrite = 0;
        writeLastActivity();
        schedule();
        sendHeartbeat();
      } else {
        clearTimer();
      }
    },
  );

  onMounted(() => {
    attach();
    if (options.enabled.value) {
      lastActivityWrite = 0;
      writeLastActivity();
      schedule();
      sendHeartbeat();
    }
  });

  onUnmounted(() => {
    detach();
    clearTimer();
  });
}
