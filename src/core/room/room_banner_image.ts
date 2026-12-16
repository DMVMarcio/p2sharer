import type { ProfileDraft } from '../profile/profile_image.ts';
import { cropDimensions } from '../profile/profile_crop.ts';

/** Matches the banner area of the room cards on the home page. */
export const ROOM_BANNER_WIDTH = 640;
export const ROOM_BANNER_HEIGHT = 280;
export const ROOM_BANNER_ASPECT = ROOM_BANNER_WIDTH / ROOM_BANNER_HEIGHT;
export const ROOM_BANNER_MAX_BYTES = 96 * 1024;
const QUALITIES = [0.84, 0.74, 0.62, 0.5, 0.35];

export interface RoomBannerImage {
  hash: string;
  bytes: Uint8Array;
}

/** Stable gradient hue for rooms without a banner image. */
export function roomBannerHue(roomId: string): number {
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1) hash = (hash * 31 + roomId.charCodeAt(i)) | 0;
  return Math.abs(hash) % 360;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Reads the frame size from a JPEG header without decoding any pixels. */
export function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    if (marker === 0xda) return null;
    offset += 2 + length;
  }
  return null;
}

/**
 * Accepts only what `encodeRoomBanner` produces. Size and dimensions are checked before
 * the image reaches a decoder, so a received file cannot expand into a huge bitmap.
 */
export async function validRoomBanner(bytes: Uint8Array, hash: string): Promise<boolean> {
  if (bytes.length === 0 || bytes.length > ROOM_BANNER_MAX_BYTES) return false;
  const size = jpegDimensions(bytes);
  return size?.width === ROOM_BANNER_WIDTH && size.height === ROOM_BANNER_HEIGHT && (await sha256(bytes)) === hash;
}

/**
 * Crops a picked image to the card shape and re-encodes it as a small still JPEG. This also
 * drops metadata, and animations keep only their first frame so the home page stays light.
 */
export async function encodeRoomBanner(draft: ProfileDraft): Promise<RoomBannerImage> {
  const image = new Image();
  image.src = draft.preview;
  await image.decode();
  const { width, height } = cropDimensions(image.naturalWidth, image.naturalHeight, draft.crop, ROOM_BANNER_ASPECT);
  const canvas = document.createElement('canvas');
  canvas.width = ROOM_BANNER_WIDTH;
  canvas.height = ROOM_BANNER_HEIGHT;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Canvas unavailable');
  context.imageSmoothingQuality = 'high';
  context.drawImage(
    image,
    draft.crop.x * (image.naturalWidth - width),
    draft.crop.y * (image.naturalHeight - height),
    width,
    height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  for (const quality of QUALITIES) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size > ROOM_BANNER_MAX_BYTES) continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { hash: await sha256(bytes), bytes };
  }
  throw new Error('Room banner could not be compressed');
}
