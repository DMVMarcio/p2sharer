import React, { type RefObject } from 'react';
import { isReducedMotion } from '../../../core/appearance/appearance_preferences';

const DURATION_MS = 420;
const EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const APPEAR_MS = 220;
/** Invisible rulers for the persistent cards: transforming one would corrupt the place measured from it. */
const SLOT_SELECTOR = '.room-app-slot, .room-video-slot';
const MOVING_CLASS = 'is-layout-moving';

interface Props {
  /** Changes when the stage switches between grid and focus, or focuses another card. */
  layout: string;
  rootRef: RefObject<HTMLDivElement | null>;
}

type CardRects = Map<string, DOMRect>;

function visibleCards(root: HTMLElement): Array<[string, HTMLElement]> {
  return [...root.querySelectorAll<HTMLElement>('[data-peer-id]')]
    .filter(
      (card) =>
        !card.matches(SLOT_SELECTOR) &&
        !card.classList.contains('selected-featured') &&
        card.style.visibility !== 'hidden' &&
        !card.parentElement?.closest('[data-peer-id]'),
    )
    .map((card) => [card.dataset.peerId!, card]);
}

/**
 * Moves every card from its previous place to the new one when the stage layout changes.
 * A class component because only getSnapshotBeforeUpdate can read positions before React moves the cards.
 */
export class RoomLayoutMotion extends React.Component<Props> {
  private run = 0;
  private animations: Animation[] = [];

  getSnapshotBeforeUpdate(previous: Props): CardRects | null {
    const root = this.props.rootRef.current;
    if (previous.layout === this.props.layout || !root || isReducedMotion()) return null;
    return new Map(visibleCards(root).map(([id, card]) => [id, card.getBoundingClientRect()]));
  }

  componentDidUpdate(_props: Props, _state: unknown, before: CardRects | null): void {
    if (!before?.size) return;
    const run = ++this.run;
    // Persistent cards receive their measured placement in a second synchronous pass. Starting right
    // after it, instead of on the next frame, never paints the cards at their destination first.
    queueMicrotask(() => {
      if (run === this.run) this.play(before);
    });
  }

  componentWillUnmount(): void {
    this.run++;
    this.animations.forEach((animation) => animation.cancel());
  }

  private play(before: CardRects): void {
    const root = this.props.rootRef.current;
    if (!root) return;
    const tray = root.querySelector<HTMLElement>('.spotlight-tray-strip');
    if (!tray || tray.scrollWidth <= tray.clientWidth) root.classList.add(MOVING_CLASS);

    const visible = visibleCards(root).filter(([, card]) => typeof card.animate === 'function');
    for (const [id, card] of visible)
      if (!before.has(id)) card.animate({ opacity: [0, 1] }, { duration: APPEAR_MS, easing: 'ease-out' });
    const cards = visible.filter(([id]) => before.has(id));
    for (const [, card] of cards) card.getAnimations().forEach((animation) => animation.cancel());
    const moves = cards.map(([id, card]) => ({ card, from: before.get(id)!, to: card.getBoundingClientRect() }));

    const animations = moves
      .filter(({ from, to }) => from.width && from.height && to.width && to.height)
      .map(({ card, from, to }) =>
        card.animate(
          [
            {
              transformOrigin: '0 0',
              transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`,
            },
            { transformOrigin: '0 0', transform: 'none' },
          ],
          { duration: DURATION_MS, easing: EASING },
        ),
      );
    this.animations = animations;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (this.animations === animations) root.classList.remove(MOVING_CLASS);
    });
  }

  render(): null {
    return null;
  }
}
