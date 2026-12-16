import { useMemo, useRef } from 'react';
import type { Placement } from '@floating-ui/dom';
import type { EmojiPack } from '../../../core/emoji/emoji_preferences';
import { AnchoredPopover } from '../overlays/AnchoredPopover';
import { EmojiPicker } from './EmojiPicker';

const PICKER_WIDTH = 340;

type Props = {
  anchor: HTMLElement | null;
  pack: EmojiPack;
  onSelect: (emoji: string) => void;
  closing?: boolean;
};

/** Opens beside the chat panel, keeping messages readable; falls back to the button when there is no room. */
export function EmojiPickerPopover({ anchor, pack, onSelect, closing }: Props) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const target = useMemo((): { element: Element | null; placement: Placement } => {
    const panel = anchor?.closest('.room-sidebar');
    return panel && panel.getBoundingClientRect().left >= PICKER_WIDTH + 16
      ? { element: panel, placement: 'left-end' }
      : { element: anchor, placement: 'top-start' };
  }, [anchor]);

  return (
    <AnchoredPopover
      anchor={target.element}
      placement={target.placement}
      popoverRef={popoverRef}
      className="emoji-picker-popover"
    >
      <EmojiPicker pack={pack} onSelect={onSelect} closing={closing} />
    </AnchoredPopover>
  );
}
