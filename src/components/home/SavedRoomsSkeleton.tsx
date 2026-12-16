import { t } from '../../i18n';
import { readSavedRoomOrder } from '../../core/room/saved_room_order';

/** Placeholder cards in the shape of the rooms about to appear. */
export function SavedRoomsSkeleton() {
  const count = Math.min(8, Math.max(3, readSavedRoomOrder().length));
  return (
    <div className="saved-rooms-grid saved-rooms-skeleton" role="status" aria-label={t('home.loadingRooms')}>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="saved-room-card saved-room-skeleton-card"
          style={{ '--enter-index': index } as React.CSSProperties}
          aria-hidden="true"
        >
          <span className="saved-room-skeleton-banner skeleton-shimmer" />
          <span className="saved-room-skeleton-line skeleton-shimmer" />
          <span className="saved-room-skeleton-line is-short skeleton-shimmer" />
          <span className="saved-room-skeleton-button skeleton-shimmer" />
        </div>
      ))}
    </div>
  );
}
