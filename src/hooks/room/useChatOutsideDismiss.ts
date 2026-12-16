import { useEffect } from 'react';

const STAGE = '#room-layout-container, .app-header';
/** Using the room controls, or the chat itself, keeps the chat open. */
const KEEPS_OPEN = '#room-sidebar, #btn-sidebar-edge-toggle, .room-dock-shell';

/** Minimizes the floating chat on a click in the room around it; portaled menus and dialogs do not count. */
export function useChatOutsideDismiss(active: boolean, dismiss: () => void): void {
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (event.button !== 0 || !target?.closest(STAGE) || target.closest(KEEPS_OPEN)) return;
      dismiss();
      if (!target.closest('.stream-card, .participant-card') || target.closest('button, input, a')) return;
      // The same click must not also focus the card under it.
      const swallow = (click: MouseEvent) => click.stopPropagation();
      document.addEventListener('click', swallow, true);
      const release = () => setTimeout(() => document.removeEventListener('click', swallow, true), 0);
      window.addEventListener('pointerup', release, { once: true });
      window.addEventListener('pointercancel', release, { once: true });
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [active, dismiss]);
}
