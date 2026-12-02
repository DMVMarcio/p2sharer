/** Whether an event target is the watched video itself rather than an overlay, banner or dialog over it. */
export function isVideoInteractionTarget(target: EventTarget | null, container: HTMLElement | null): boolean {
  if (!(target instanceof Element) || !container) return false;
  if (!container.contains(target)) return false;
  return !target.closest(
    '.remote-control-floating-overlay, .remote-control-elevation-banner, .modal-backdrop, .modal-overlay, .chat-file-toasts',
  );
}

export function isLocalDialogOpen(): boolean {
  return typeof document !== 'undefined' && Boolean(document.querySelector('.modal-overlay, [aria-modal="true"]'));
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], .remote-control-floating-overlay, .remote-control-elevation-banner',
    ),
  );
}

export function isTextInputElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select, [contenteditable="true"]',
    ),
  );
}
