import { useState, useSyncExternalStore, type HTMLAttributes, type Ref } from 'react';
import { profileImages } from '../../../core/profile/profile_image';
import { contrastingTextColor } from '../../../core/appearance/accent_color';

/**
 * Circular profile image or initial. Small repeated avatars show the first frame of an
 * animated image and animate on hover; `animated` keeps focal avatars always moving.
 */
export function ProfileAvatar({
  peerId = 'local',
  name,
  isLocal = false,
  color,
  imageUrl,
  animated = false,
  className = '',
  onPointerEnter,
  onPointerLeave,
  ...props
}: {
  peerId?: string;
  name: string;
  isLocal?: boolean;
  color?: string;
  imageUrl?: string;
  animated?: boolean;
  className?: string;
} & HTMLAttributes<HTMLSpanElement> & { ref?: Ref<HTMLSpanElement> }) {
  useSyncExternalStore(profileImages.subscribe, profileImages.snapshot);
  const [hovered, setHovered] = useState(false);
  const source = imageUrl ?? profileImages.url(peerId, isLocal);
  const url = animated || hovered ? source : profileImages.still(source);
  const background = profileImages.color(peerId, isLocal) ?? color ?? '#06b6d4';
  return (
    <span
      {...props}
      className={`profile-avatar ${className}`}
      style={{ backgroundColor: background, color: contrastingTextColor(background) }}
      aria-label={name}
      onPointerEnter={(event) => {
        setHovered(true);
        onPointerEnter?.(event);
      }}
      onPointerLeave={(event) => {
        setHovered(false);
        onPointerLeave?.(event);
      }}
    >
      {url ? <img src={url} alt="" draggable={false} /> : name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}
