import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import { autoUpdate, computePosition, flip, offset, shift, type Placement } from '@floating-ui/dom';

const VIEWPORT_PADDING = 8;

/** Keeps a fixed popover attached to its anchor and inside the window; hidden until first placed. */
export function useAnchoredPosition(options: {
  anchor: Element | null;
  floatingRef: RefObject<HTMLElement | null>;
  placement: Placement;
  gap?: number;
}): CSSProperties {
  const { anchor, floatingRef, placement, gap = 8 } = options;
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [positioned, setPositioned] = useState(false);

  useLayoutEffect(() => {
    const floating = floatingRef.current;
    if (!anchor || !floating) return;
    let disposed = false;
    setPositioned(false);
    const update = async () => {
      const next = await computePosition(anchor, floating, {
        strategy: 'fixed',
        placement,
        middleware: [offset(gap), flip({ padding: VIEWPORT_PADDING }), shift({ padding: VIEWPORT_PADDING })],
      });
      if (disposed) return;
      setPosition({ left: next.x, top: next.y });
      setPositioned(true);
    };
    const cleanup = autoUpdate(anchor, floating, () => void update());
    return () => {
      disposed = true;
      cleanup();
    };
  }, [anchor, floatingRef, placement, gap]);

  return { ...position, visibility: positioned ? 'visible' : 'hidden' };
}
