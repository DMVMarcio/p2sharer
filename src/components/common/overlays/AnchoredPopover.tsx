import React, { type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Placement } from '@floating-ui/dom';
import { useAnchoredPosition } from '../../../hooks/ui/useAnchoredPosition';

interface Props {
  anchor: Element | null;
  placement: Placement;
  popoverRef: RefObject<HTMLDivElement | null>;
  className?: string;
  children: React.ReactNode;
}

/** Renders a popover outside its panel, so a panel that clips its content cannot cut it. */
export const AnchoredPopover: React.FC<Props> = ({ anchor, placement, popoverRef, className = '', children }) => {
  const style = useAnchoredPosition({ anchor, floatingRef: popoverRef, placement });
  return createPortal(
    <div ref={popoverRef} className={`anchored-popover ${className}`.trim()} style={style}>
      {children}
    </div>,
    document.fullscreenElement ?? document.body,
  );
};
