const STEP = 5;
/** Wheel travel, in pixels, that counts as one step: one mouse notch, or a short trackpad swipe. */
const STEP_TRAVEL = 40;

/**
 * Ref callback that lets the mouse wheel move the volume slider inside `element` (or `element`
 * itself). It drives the slider's own change event, so each control keeps its mute and save rules,
 * and stops the wheel from also zooming or scrolling what lies behind.
 */
export function volumeWheelRef(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return;
  let travel = 0;
  const onWheel = (event: WheelEvent) => {
    const slider = element.matches('input[type="range"]')
      ? (element as HTMLInputElement)
      : element.querySelector<HTMLInputElement>('input[type="range"]');
    if (!slider || slider.disabled || !event.deltaY) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaMode === 0 ? event.deltaY : Math.sign(event.deltaY) * STEP_TRAVEL;
    travel = Math.sign(travel) === Math.sign(delta) ? travel + delta : delta;
    if (Math.abs(travel) < STEP_TRAVEL) return;
    const direction = travel < 0 ? 1 : -1;
    travel = 0;
    const next = Math.max(Number(slider.min), Math.min(Number(slider.max), Number(slider.value) + direction * STEP));
    if (next === Number(slider.value)) return;
    // React ignores a value written through the instance, so write it through the prototype.
    const prototype = slider.ownerDocument.defaultView!.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(slider, String(next));
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  };
  element.addEventListener('wheel', onWheel, { passive: false });
  return () => element.removeEventListener('wheel', onWheel);
}
