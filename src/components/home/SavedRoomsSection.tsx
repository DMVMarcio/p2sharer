import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, GripVertical, LockKeyhole, Pencil, Trash2, X } from 'lucide-react';
import { AppIcon } from '../common/AppIcon';
import { savedRooms, type SavedRoom } from '../../core/room/saved_rooms';
import { modalManager, useModal } from '../../hooks/useModal';
import { useRoom } from '../../hooks/useRoom';
import { useStore } from '../../hooks/useStore';
import { showToast } from '../../hooks/useToast';
import { homeRoomPresence } from '../../services/home_room_presence';
import { roomService } from '../../services/room_service';
import { ActivityParticipants } from '../common/ActivityParticipants';
import { useContextMenu } from '../common/overlays/ContextMenu';
import { EditSavedRoomDialog } from '../modals/room/EditSavedRoomDialog';
import { orderSavedRooms } from '../../core/room/saved_room_order';
import { useSortableGrid } from '../../hooks/ui/useSortableGrid';
import { ModalDialog } from '../common/overlays/ModalDialog';
import { TooltipButton } from '../common/overlays/TooltipButton';

function roomBannerHue(roomId: string): number {
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1) {
    hash = (hash * 31 + roomId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 360;
}

export const SavedRoomsSection: React.FC = () => {
  useLocale();
  const openContextMenu = useContextMenu();
  const [rooms, setRooms] = useState<SavedRoom[]>([]);
  const [editingRoom, setEditingRoom] = useState<SavedRoom | null>(null);
  const [removingRoom, setRemovingRoom] = useState<SavedRoom | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const { openModal } = useModal();
  const { username } = useRoom();
  const homeRoomPresencePolling = useStore((s) => s.homeRoomPresencePolling);
  useSyncExternalStore(homeRoomPresence.subscribe, homeRoomPresence.snapshot);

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
          if (!disposed && current === generation) setRooms(orderSavedRooms(records.filter((room) => room.saved)));
        })
        .catch((error) => console.warn('[Rooms] Could not load saved rooms:', error));
    };
    reload();
    const unsubscribe = savedRooms.subscribe(reload);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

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

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchQuery('');
      setSearchOpen(false);
    } else {
      setSearchOpen(true);
    }
  };

  return (
    <section className="saved-rooms-section" aria-labelledby="saved-rooms-title">
      <div className="saved-rooms-heading">
        <div className="saved-rooms-title-group">
          <h2 id="saved-rooms-title">{t('home.myRooms')}</h2>
          <TooltipButton
            tooltip={t('home.searchRooms')}
            aria-label={t('home.searchRooms')}
            aria-expanded={searchOpen}
            className={`home-circle-icon-btn saved-rooms-search-toggle ${searchOpen ? 'is-active' : ''}`}
            onClick={toggleSearch}
          >
            <AppIcon name="search" size={14} />
          </TooltipButton>
        </div>
        {searchOpen && (
          <div className="saved-rooms-search-box">
            <input
              ref={searchInputRef}
              type="text"
              autoComplete="off"
              className="text-input text-input-sm saved-rooms-search-input"
              placeholder={t('home.searchRooms')}
              aria-label={t('home.searchRooms')}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setSearchQuery('');
                  setSearchOpen(false);
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="saved-rooms-search-clear"
                aria-label={t('message.0f2bd88ef0ac')}
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>

      {rooms.length === 0 ? (
        <div className="saved-rooms-empty">
          <strong>{t('message.aa2f2b18a6b1')}</strong>
          <p>{t('home.description')}</p>
          <p>{t('home.inviteHint')}</p>
        </div>
      ) : visibleRooms.length === 0 ? (
        <p className="saved-rooms-empty">{t('home.noSearchResults')}</p>
      ) : (
        <div className={`saved-rooms-grid ${sortable.draggingId ? 'is-sorting' : ''}`} ref={sortable.gridRef}>
          {visibleRooms.map((room) => {
            const hue = roomBannerHue(room.roomId);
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
                style={{ '--room-banner-hue': String(hue) } as React.CSSProperties}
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
                <div className="saved-room-banner">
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
