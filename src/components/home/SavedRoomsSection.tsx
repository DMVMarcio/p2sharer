import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowRight, GripVertical, LockKeyhole, Pencil, Trash2 } from 'lucide-react';
import { AppIcon } from '../common/AppIcon';
import { savedRooms, type SavedRoom } from '../../core/room/saved_rooms';
import { roomBanners } from '../../core/room/room_banners';
import { roomBannerHue } from '../../core/room/room_banner_image';
import { modalManager, useModal } from '../../hooks/useModal';
import { useRoom } from '../../hooks/useRoom';
import { useStore } from '../../hooks/useStore';
import { showToast } from '../../hooks/useToast';
import { homeRoomPresence } from '../../services/home_room_presence';
import { roomService } from '../../services/room_service';
import { ActivityParticipants } from '../common/ActivityParticipants';
import { useContextMenu } from '../common/overlays/ContextMenu';
import { EditSavedRoomDialog } from '../modals/room/EditSavedRoomDialog';
import { orderSavedRooms, settleSavedRoomOrder } from '../../core/room/saved_room_order';
import { useSortableGrid } from '../../hooks/ui/useSortableGrid';
import { ModalDialog } from '../common/overlays/ModalDialog';
import { TooltipButton } from '../common/overlays/TooltipButton';
import { SavedRoomsSearch } from './SavedRoomsSearch';
import { SavedRoomsSkeleton } from './SavedRoomsSkeleton';

/** Long enough for the last staggered card to settle. */
const CARD_ENTRANCE_MS = 900;

let bannersPruned = false;

/** Forgets banners of deleted rooms, once per run and away from the first paint. */
function pruneBannersOnce(records: SavedRoom[]): void {
  if (bannersPruned || records.length === 0) return;
  bannersPruned = true;
  const ids = records.map((room) => room.roomId);
  void roomBanners.prune(ids).catch((error) => console.warn('[Rooms] Could not prune room banners:', error));
}

export const SavedRoomsSection: React.FC = () => {
  useLocale();
  const openContextMenu = useContextMenu();
  const [rooms, setRooms] = useState<SavedRoom[]>([]);
  const [loading, setLoading] = useState(true);
  const [entering, setEntering] = useState(true);
  const [editingRoom, setEditingRoom] = useState<SavedRoom | null>(null);
  const [removingRoom, setRemovingRoom] = useState<SavedRoom | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const { openModal } = useModal();
  const { username } = useRoom();
  const homeRoomPresencePolling = useStore((s) => s.homeRoomPresencePolling);
  useSyncExternalStore(homeRoomPresence.subscribe, homeRoomPresence.snapshot);
  useSyncExternalStore(roomBanners.subscribe, roomBanners.snapshot);

  useEffect(() => {
    if (!homeRoomPresencePolling) {
      homeRoomPresence.clear();
      return;
    }
    return homeRoomPresence.start();
  }, [homeRoomPresencePolling]);

  const sortable = useSortableGrid(
    rooms.map((room) => room.roomId),
    (ids) => {
      try {
        savedRooms.reorder(ids);
        setRooms((records) => orderSavedRooms(records, ids));
        return true;
      } catch {
        showToast(t('message.128c78d2ee24'), 3500, 'error');
        return false;
      }
    },
  );

  const orderedRooms = useMemo(() => {
    const list = sortable.order
      .map((id) => rooms.find((room) => room.roomId === id))
      .filter((room): room is SavedRoom => !!room);
    // Include newly loaded records before the hook reconciles its draft in the layout effect.
    list.push(...rooms.filter((room) => !sortable.order.includes(room.roomId)));
    return list;
  }, [rooms, sortable.order]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = normalizedQuery.length > 0;
  const visibleRooms = useMemo(() => {
    if (!isFiltering) return orderedRooms;
    return orderedRooms.filter((room) => {
      const title = (room.customName ?? room.name).toLowerCase();
      return title.includes(normalizedQuery) || room.roomId.toLowerCase().includes(normalizedQuery);
    });
  }, [isFiltering, normalizedQuery, orderedRooms]);

  useEffect(() => {
    let generation = 0;
    let disposed = false;
    const reload = () => {
      const current = ++generation;
      void savedRooms
        .list()
        .then((records) => {
          if (disposed || current !== generation) return;
          const saved = settleSavedRoomOrder(records.filter((room) => room.saved));
          for (const room of saved) void roomBanners.ready(room.roomId);
          pruneBannersOnce(records);
          setRooms(saved);
        })
        .catch((error) => console.warn('[Rooms] Could not load saved rooms:', error))
        .finally(() => {
          if (!disposed && current === generation) setLoading(false);
        });
    };
    reload();
    const unsubscribe = savedRooms.subscribe(reload);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  // Only the first appearance is staggered; filtering and sorting must stay immediate.
  useEffect(() => {
    if (loading) return;
    const timer = window.setTimeout(() => setEntering(false), CARD_ENTRANCE_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const openSaved = (room: SavedRoom) => {
    if (!username) {
      openModal('username');
      return;
    }
    roomService.pendingJoinInvite = room.invite;
    roomService.pendingJoinAsOwner = room.owned;
    roomService.pendingJoinPassword = room.password ?? '';
    roomService.pendingJoinError = '';
    openModal('joinRoom');
  };

  const removeSaved = async (room: SavedRoom) => {
    try {
      await savedRooms.put({ ...room, saved: false, password: undefined });
      showToast(t('message.8f1e60abcf3e'), 3500, 'success');
    } catch {
      showToast(t('message.bef29a92c3b0'), 3500, 'error');
    }
  };

  return (
    <section className="saved-rooms-section" aria-labelledby="saved-rooms-title">
      <div className="saved-rooms-heading">
        <div className="saved-rooms-title-group">
          <h2 id="saved-rooms-title">{t('home.myRooms')}</h2>
          <SavedRoomsSearch query={searchQuery} onQueryChange={setSearchQuery} />
        </div>
      </div>

      {loading ? (
        <SavedRoomsSkeleton />
      ) : rooms.length === 0 ? (
        <div className="saved-rooms-empty is-entering">
          <strong>{t('message.aa2f2b18a6b1')}</strong>
          <p>{t('home.description')}</p>
          <p>{t('home.inviteHint')}</p>
        </div>
      ) : visibleRooms.length === 0 ? (
        <p className="saved-rooms-empty">{t('home.noSearchResults')}</p>
      ) : (
        <div
          className={`saved-rooms-grid ${sortable.draggingId ? 'is-sorting' : ''} ${entering && !sortable.draggingId ? 'is-entering' : ''}`}
          ref={sortable.gridRef}
        >
          {visibleRooms.map((room, index) => {
            const hue = roomBannerHue(room.roomId);
            const bannerUrl = roomBanners.view(room.roomId).url;
            const onlinePeople = homeRoomPresencePolling ? homeRoomPresence.getParticipants(room.roomId) : [];
            const isLoadingPresence = homeRoomPresencePolling
              ? (homeRoomPresence.isLoading?.(room.roomId) ?? false)
              : false;

            return (
              <article
                className={`saved-room-card ${room.owned ? 'is-owned' : ''} ${sortable.draggingId === room.roomId ? 'is-dragging' : ''}`}
                data-sortable-id={room.roomId}
                key={room.roomId}
                ref={sortable.cardRef(room.roomId)}
                style={{ '--room-banner-hue': String(hue), '--enter-index': Math.min(index, 8) } as React.CSSProperties}
                onContextMenu={(event) =>
                  openContextMenu(event, [
                    {
                      id: 'enter',
                      get label() {
                        return t('message.f1388bfdc0f9');
                      },
                      icon: <ArrowRight size={15} />,
                      onSelect: () => openSaved(room),
                    },
                    {
                      id: 'edit',
                      get label() {
                        return t('message.4c6b05644363');
                      },
                      icon: <Pencil size={15} />,
                      onSelect: () => setEditingRoom(room),
                    },
                    {
                      id: 'remove',
                      get label() {
                        return t('message.10cc035e54a6');
                      },
                      icon: <Trash2 size={15} />,
                      danger: true,
                      onSelect: () => setRemovingRoom(room),
                    },
                  ])
                }
              >
                <div className="saved-room-banner room-banner-art">
                  {bannerUrl && (
                    <img
                      key={bannerUrl}
                      className="saved-room-banner-image"
                      src={bannerUrl}
                      alt=""
                      draggable={false}
                      decoding="async"
                    />
                  )}
                  <div className="saved-room-banner-overlay" aria-hidden="true" />
                  <div className="saved-room-banner-controls">
                    <button
                      type="button"
                      className="btn saved-room-drag-handle"
                      aria-label={t('message.3427432bc05d', { v0: room.customName ?? room.name })}
                      disabled={rooms.length < 2 || isFiltering}
                      {...sortable.handleProps(room.roomId)}
                    >
                      <GripVertical size={15} />
                    </button>
                    <TooltipButton
                      className="btn saved-room-remove"
                      onClick={() => setRemovingRoom(room)}
                      tooltip={t('message.4814bd50cf7c', { v0: room.name })}
                      aria-label={t('message.4814bd50cf7c', { v0: room.name })}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </TooltipButton>
                  </div>
                  {onlinePeople.length > 0 ? (
                    <ActivityParticipants
                      className="saved-room-participants"
                      maxVisible={4}
                      ariaLabel={t('savedRooms.onlineMembers', { count: onlinePeople.length })}
                      people={onlinePeople.map((person) => ({
                        id: person.id,
                        name: person.name,
                        color: person.color,
                        imageUrl: person.avatar,
                      }))}
                      onSelectParticipant={(person) =>
                        modalManager.openProfile({
                          peerId: person.id,
                          name: person.name,
                          color: person.color,
                          imageUrl: person.imageUrl,
                          hideStats: true,
                        })
                      }
                    />
                  ) : isLoadingPresence ? (
                    <span
                      className="saved-room-participants saved-room-participants-loading"
                      role="status"
                      aria-label={t('savedRooms.loadingPresence')}
                    >
                      <span className="loading-spinner" aria-hidden="true" />
                    </span>
                  ) : null}
                </div>

                <div className="saved-room-body">
                  <div className="saved-room-details">
                    <strong>{room.customName ?? room.name}</strong>
                    <span className="saved-room-role">
                      {room.owned ? t('message.66abaa8c669e') : t('message.1e97ddf60a0f')}
                    </span>
                    <div className="saved-room-code-row">
                      <span className="saved-room-id">{`#${room.roomId.slice(0, 8)}`}</span>
                      {Boolean(room.password) && <LockKeyhole size={11} aria-label={t('message.3ef5534f852c')} />}
                    </div>
                  </div>

                  <div className="saved-room-actions">
                    <button type="button" className="btn btn-outline saved-room-enter" onClick={() => openSaved(room)}>
                      <AppIcon name="sign-in" size={15} />
                      <span>{t('message.4105811890ae')}</span>
                    </button>
                    <TooltipButton
                      className="btn saved-room-icon-button"
                      onClick={() => setEditingRoom(room)}
                      tooltip={t('message.c0a6f99cb765', { v0: room.name })}
                      aria-label={t('message.c0a6f99cb765', { v0: room.name })}
                    >
                      <AppIcon name="pencil" size={15} />
                    </TooltipButton>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {sortable.draggingId
          ? t('message.1ab84eb11262', { v0: sortable.order.indexOf(sortable.draggingId) + 1, v1: rooms.length })
          : ''}
      </span>
      {editingRoom && <EditSavedRoomDialog room={editingRoom} onClose={() => setEditingRoom(null)} />}
      {removingRoom && (
        <ModalDialog
          title={t('message.f9f10a452737')}
          icon={<Trash2 size={20} />}
          onClose={() => setRemovingRoom(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" data-autofocus onClick={close}>
                {t('message.bb9dbb406dcb')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  void removeSaved(removingRoom);
                  close();
                }}
              >
                {t('message.a3037dc71a43')}
              </button>
            </>
          )}
        >
          <p>
            {t('message.d7d47d0a09e0')}
            <strong>{removingRoom.customName ?? removingRoom.name}</strong>
            {t('message.6d8b842e23ea')}
          </p>
        </ModalDialog>
      )}
    </section>
  );
};
