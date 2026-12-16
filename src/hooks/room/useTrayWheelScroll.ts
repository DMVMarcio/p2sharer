import { useEffect, type RefObject } from 'react';
import { isReducedMotion } from '../../core/appearance/appearance_preferences';

/** Time constant of the glide: about 95% of a wheel step is covered after three of these. */
const GLIDE_MS = 90;

/**
 * Glides the focus tray sideways with the mouse wheel. It listens on the room container because
 * live videos and apps are drawn in a layer above the tray, so their wheel events never reach it.
 */
export function useTrayWheelScroll(
  rootRef: RefObject<HTMLElement | null>,
  trayRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !enabled) return;
    let frame = 0;
    let previousTime = 0;
    let position = 0;
    let target = 0;

    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const step = (now: number) => {
      const tray = trayRef.current;
      // Something else, such as a card drag, moved the tray and takes over.
      if (!tray || Math.abs(tray.scrollLeft - position) > 2) return stop();
      position += (target - position) * (1 - Math.exp(-Math.max(1, now - previousTime) / GLIDE_MS));
      previousTime = now;
      if (Math.abs(target - position) < 0.5) position = target;
      tray.scrollLeft = position;
      frame = position === target ? 0 : requestAnimationFrame(step);
    };
    const onWheel = (event: WheelEvent) => {
      const tray = trayRef.current;
      if (!tray || event.ctrlKey || tray.inert) return;
      const bounds = tray.getBoundingClientRect();
      const inside =
        event.clientX >= bounds.left &&
        event.clientX <= bounds.right &&
        event.clientY >= bounds.top &&
        event.clientY <= bounds.bottom;
      const limit = tray.scrollWidth - tray.clientWidth;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!inside || limit <= 0 || !delta) return;
      event.preventDefault();
      event.stopPropagation();
      if (!frame) position = target = tray.scrollLeft;
      const pixels = delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tray.clientWidth : 1);
      target = Math.max(0, Math.min(limit, target + pixels));
      if (isReducedMotion()) {
        stop();
        tray.scrollLeft = target;
      } else if (!frame && target !== position) {
        previousTime = performance.now();
        frame = requestAnimationFrame(step);
      }
    };
    root.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => {
      stop();
      root.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [rootRef, trayRef, enabled]);
}
