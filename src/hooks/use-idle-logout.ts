import { useEffect, useRef } from "react";

const IDLE_LIMIT_MS = 30 * 60 * 1000;
const WARNING_BEFORE_MS = 60 * 1000;
const ACTIVITY_EVENTS = ["mousedown", "keydown", "scroll", "touchstart"] as const;

// Contador compartido para pausar el cierre por inactividad durante tareas
// largas que corren sin interacción del usuario (por ejemplo, la descarga
// masiva de respaldos al disco duro).
let activeLocks = 0;
const lockListeners = new Set<() => void>();

export function acquireIdleLogoutLock(): () => void {
  activeLocks += 1;
  lockListeners.forEach((listener) => listener());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLocks = Math.max(0, activeLocks - 1);
    lockListeners.forEach((listener) => listener());
  };
}

// Sesión abierta indefinidamente en una PC compartida (institucional, no
// personal) es un riesgo real de seguridad — nadie la cerraba a menos que
// el usuario se acuerde. Cierra sola tras 30 min sin actividad, avisando
// 1 min antes para que alguien activo no pierda trabajo sin aviso.
export function useIdleLogout(onIdle: () => void, onWarning: () => void) {
  const idleTimer = useRef<number | undefined>(undefined);
  const warningTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const clearTimers = () => {
      window.clearTimeout(idleTimer.current);
      window.clearTimeout(warningTimer.current);
    };
    const reset = () => {
      clearTimers();
      if (activeLocks > 0) return;
      warningTimer.current = window.setTimeout(onWarning, IDLE_LIMIT_MS - WARNING_BEFORE_MS);
      idleTimer.current = window.setTimeout(onIdle, IDLE_LIMIT_MS);
    };
    reset();
    ACTIVITY_EVENTS.forEach((event) => window.addEventListener(event, reset, { passive: true }));
    lockListeners.add(reset);
    return () => {
      clearTimers();
      ACTIVITY_EVENTS.forEach((event) => window.removeEventListener(event, reset));
      lockListeners.delete(reset);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
