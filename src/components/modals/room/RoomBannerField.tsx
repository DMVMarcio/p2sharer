import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ImagePlus, RotateCcw, Trash2 } from 'lucide-react';
import { invoke } from '../../../platform/commands';
import { t } from '../../../i18n';
import type { ProfileDraft } from '../../../core/profile/profile_image';
import {
  encodeRoomBanner,
  roomBannerHue,
  ROOM_BANNER_ASPECT,
  type RoomBannerImage,
} from '../../../core/room/room_banner_image';
import { roomBanners } from '../../../core/room/room_banners';
import { showToast } from '../../../hooks/useToast';
import { ProfileCropDialog } from '../../common/profile/ProfileCropDialog';

/** A pending banner choice; `undefined` leaves the current banner as it is. */
export type RoomBannerChoice = RoomBannerImage | 'none' | 'room' | undefined;

interface RoomBannerFieldProps {
  /** Omitted while the room is still being created. */
  roomId?: string;
  value: RoomBannerChoice;
  onChange: (value: RoomBannerChoice) => void;
  hint?: string;
  disabled?: boolean;
  /** Lets a member drop their own choice and follow the room's banner again. */
  canFollowRoom?: boolean;
}

/** Picks, crops and previews a room banner. The dialog that owns it applies the choice on save. */
export function RoomBannerField({ roomId, value, onChange, hint, disabled, canFollowRoom }: RoomBannerFieldProps) {
  useSyncExternalStore(roomBanners.subscribe, roomBanners.snapshot);
  const [selection, setSelection] = useState<ProfileDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [draftUrl, setDraftUrl] = useState<string>();
  const mounted = useRef(true);
  const sourceToken = useRef<string | null>(null);

  const discardSource = () => {
    if (sourceToken.current) void invoke('discard_profile_image', { token: sourceToken.current }).catch(() => {});
    sourceToken.current = null;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      discardSource();
    };
  }, []);

  useEffect(() => {
    if (roomId) void roomBanners.ready(roomId);
  }, [roomId]);

  useEffect(() => {
    if (!value || typeof value === 'string') {
      setDraftUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(new Blob([value.bytes as BlobPart], { type: 'image/jpeg' }));
    setDraftUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [value]);

  const saved = roomId ? roomBanners.view(roomId) : { overridden: false, url: undefined, sharedUrl: undefined };
  const url =
    value === undefined ? saved.url : value === 'none' ? undefined : value === 'room' ? saved.sharedUrl : draftUrl;
  const followsRoom = value === 'room' || (value === undefined && !saved.overridden);

  const choose = async () => {
    setBusy(true);
    try {
      const picked = await invoke<Omit<ProfileDraft, 'crop'> | null>('pick_profile_image');
      if (!picked) return;
      sourceToken.current = picked.token;
      if (!mounted.current) discardSource();
      else setSelection({ ...picked, crop: { x: 0.5, y: 0.5, size: 1 } });
    } catch {
      showToast(t('profile.invalid'), 3500, 'error');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const apply = async (draft: ProfileDraft) => {
    setBusy(true);
    try {
      const image = await encodeRoomBanner(draft);
      if (mounted.current) onChange(image);
    } catch (error) {
      console.warn('[Rooms] Could not prepare the room banner:', error);
      showToast(t('profile.invalid'), 3500, 'error');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="form-group room-banner-field">
      <span className="form-label">{t('roomBanner.label')}</span>
      <div className="room-banner-row">
        <span
          className="room-banner-preview room-banner-art"
          style={{ '--room-banner-hue': String(roomBannerHue(roomId ?? '')) } as React.CSSProperties}
        >
          {url && <img src={url} alt="" draggable={false} />}
          {busy && <span className="loading-spinner" aria-hidden="true" />}
        </span>
        <div className="room-banner-actions">
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            disabled={disabled || busy}
            aria-busy={busy}
            onClick={() => void choose()}
          >
            <ImagePlus size={14} aria-hidden="true" />
            <span>{t(busy ? 'profile.loading' : 'profile.chooseBanner')}</span>
          </button>
          {url && (
            <button
              type="button"
              className="btn btn-sm btn-outline"
              disabled={disabled || busy}
              onClick={() => onChange('none')}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>{t('profile.removeBanner')}</span>
            </button>
          )}
          {canFollowRoom && !followsRoom && (
            <button
              type="button"
              className="btn btn-sm btn-outline"
              disabled={disabled || busy}
              onClick={() => onChange('room')}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{t('roomBanner.followRoom')}</span>
            </button>
          )}
        </div>
      </div>
      {hint && <p className="field-info-text">{hint}</p>}
      {selection && (
        <ProfileCropDialog
          draft={selection}
          aspect={ROOM_BANNER_ASPECT}
          label={t('profile.cropBanner')}
          onApply={(draft) => void apply(draft)}
          onClose={() => {
            discardSource();
            setSelection(null);
          }}
        />
      )}
    </div>
  );
}
