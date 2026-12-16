import React, { type RefObject } from 'react';
import { isReducedMotion } from '../../../core/appearance/appearance_preferences';

const DURATION_MS = 420;
const EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const APPEAR_MS = 220;
/** Invisible rulers for the persistent cards: transforming one would corrupt the place measured from it. */
const SLOT_SELECTOR = '.room-app-slot, .room-video-slot';
const MOVING_CLASS = 'is-layout-moving';
/** Lets cards leave the tray. A scrolled tray would jump to its start, so it keeps clipping. */
const OPEN_TRAY_CLASS = 'is-tray-open-for-motion';
const TRAY_SELECTOR = '.spotlight-tray-strip';
/** Above the tray and the live previews resting in it. */
const FOCUSED_LAYER = 36;

interface Props {
  /** Changes when the stage switches between grid and focus, or focuses another card. */
  layout: string;
  rootRef: RefObject<HTMLDivElement | null>;
}

/** Hidden part of each edge, as a share of the card size so it survives scaling. */
type Insets = [top: number, right: number, bottom: number, left: number];

interface CardPlace {
  rect: DOMRect;
  hidden: Insets;
}

interface Snapshot {
  places: Map<string, CardPlace>;
  /** The focused card when it is not a live surface; React removes it once another takes the focus. */
  leaving: HTMLElement | null;
}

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

function hiddenInsets(card: HTMLElement, rect: DOMRect): Insets {
  const tray = card.closest(TRAY_SELECTOR)?.getBoundingClientRect();
  let pixels: number[] = [0, 0, 0, 0];
  if (tray) pixels = [tray.top - rect.top, rect.right - tray.right, rect.bottom - tray.bottom, tray.left - rect.left];
  else {
    const values = /^inset\(([^)]+)\)/.exec(card.style.clipPath)?.[1].split(/\s+/).map(parseFloat);
    if (values) {
      const [top, right = top, bottom = top, left = right] = values;
      pixels = [top, right, bottom, left];
    }
  }
  const share = (value: number, size: number) => (size ? Math.min(1, Math.max(0, value / size)) : 0);
  return [
    share(pixels[0], rect.height),
    share(pixels[1], rect.width),
    share(pixels[2], rect.height),
    share(pixels[3], rect.width),
  ];
}

const insetPath = (hidden: Insets): string => `inset(${hidden.map((share) => `${share * 100}%`).join(' ')})`;

function place(card: HTMLElement): CardPlace {
  const rect = card.getBoundingClientRect();
  return { rect, hidden: hiddenInsets(card, rect) };
}

/**
 * Moves every card from its previous place to the new one when the stage layout changes.
 * A class component because only getSnapshotBeforeUpdate can read positions before React moves the cards.
 */
export class RoomLayoutMotion extends React.Component<Props> {
  private run = 0;
  private animations: Animation[] = [];

  getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    const root = this.props.rootRef.current;
    if (previous.layout === this.props.layout || !root || isReducedMotion()) return null;
    return {
      places: new Map(visibleCards(root).map(([id, card]) => [id, place(card)])),
      leaving: root.querySelector<HTMLElement>('.spotlight-featured-area > .participant-card'),
    };
  }

  componentDidUpdate(previous: Props, _state: unknown, before: Snapshot | null): void {
    if (!before?.places.size) return;
    const run = ++this.run;
    const swap = previous.layout !== 'grid' && this.props.layout !== 'grid';
    // Persistent cards receive their measured placement in a second synchronous pass. Starting right
    // after it, instead of on the next frame, never paints the cards at their destination first.
    queueMicrotask(() => {
      if (run === this.run) this.play(before, swap);
    });
  }

  componentWillUnmount(): void {
    this.run++;
    this.animations.forEach((animation) => animation.cancel());
  }

  private play(before: Snapshot, swap: boolean): void {
    const root = this.props.rootRef.current;
    if (!root) return;
    const tray = root.querySelector<HTMLElement>(TRAY_SELECTOR);
    const scrolls = Boolean(tray && tray.scrollWidth > tray.clientWidth);
    root.classList.add(MOVING_CLASS);
    root.classList.toggle(OPEN_TRAY_CLASS, !scrolls);

    const moving: Array<[CardPlace, HTMLElement]> = [];
    for (const [id, card] of visibleCards(root)) {
      if (typeof card.animate !== 'function') continue;
      const from = before.places.get(id);
      const resting = card.closest(TRAY_SELECTOR) !== null;
      // Only live surfaces travel back: any other focused card never left its place in the tray.
      if (from && resting && swap) continue;
      if (!from || (resting && scrolls)) card.animate({ opacity: [0, 1] }, { duration: APPEAR_MS, easing: 'ease-out' });
      else moving.push([from, card]);
    }
    for (const [, card] of moving) card.getAnimations().forEach((animation) => animation.cancel());
    if (swap) this.fadeLeaving(root, before.leaving);

    const animations = moving
      .map(([from, card]) => ({ card, from, to: place(card) }))
      .filter(({ from, to }) => from.rect.width && from.rect.height && to.rect.width && to.rect.height)
      .map(({ card, from, to }) => {
        const start: Keyframe = {
          transformOrigin: '0 0',
          transform: `translate(${from.rect.left - to.rect.left}px, ${from.rect.top - to.rect.top}px) scale(${from.rect.width / to.rect.width}, ${from.rect.height / to.rect.height})`,
        };
        const end: Keyframe = { transformOrigin: '0 0', transform: 'none' };
        if ([...from.hidden, ...to.hidden].some((share) => share > 0)) {
          start.clipPath = insetPath(from.hidden);
          end.clipPath = insetPath(to.hidden);
        }
        // While two cards trade places, the one taking the focus passes in front.
        if (swap && from.rect.width !== to.rect.width)
          start.zIndex = end.zIndex = to.rect.width > from.rect.width ? FOCUSED_LAYER : FOCUSED_LAYER - 1;
        return card.animate([start, end], { duration: DURATION_MS, easing: EASING });
      });
    this.animations = animations;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (this.animations === animations) root.classList.remove(MOVING_CLASS, OPEN_TRAY_CLASS);
    });
  }

  /** Dissolves a copy of the previous card under the one that rises to replace it. */
  private fadeLeaving(root: HTMLElement, leaving: HTMLElement | null): void {
    const stage = root.querySelector('.spotlight-featured-area');
    if (!stage || !leaving || leaving.isConnected || typeof leaving.animate !== 'function') return;
    const ghost = leaving.cloneNode(true) as HTMLElement;
    ghost.removeAttribute('data-peer-id');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.inert = true;
    Object.assign(ghost.style, { position: 'absolute', inset: '0', animation: 'none', pointerEvents: 'none' });
    stage.prepend(ghost);
    const remove = () => ghost.remove();
    ghost.animate({ opacity: [1, 0] }, { duration: APPEAR_MS, easing: 'ease-out' }).finished.then(remove, remove);
  }

  render(): null {
    return null;
  }
}
