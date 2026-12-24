import { contrastingTextColor } from '../appearance/accent_color.ts';

const SIZE = 128;
const LOAD_TIMEOUT_MS = 1500;

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const timer = setTimeout(() => resolve(null), LOAD_TIMEOUT_MS);
    const finish = (result: HTMLImageElement | null) => {
      clearTimeout(timer);
      resolve(result);
    };
    image.onload = () => finish(image);
    image.onerror = () => finish(null);
    image.src = url;
  });
}

/** Base64 PNG of an avatar as `ProfileAvatar` draws it: the photo, or the initial over the color. */
export async function renderAvatarPng(name: string, color: string, url?: string): Promise<string | null> {
  const image = url ? await loadImage(url) : null;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = color;
  context.fillRect(0, 0, SIZE, SIZE);
  if (image?.naturalWidth && image.naturalHeight) {
    const scale = Math.max(SIZE / image.naturalWidth, SIZE / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (SIZE - width) / 2, (SIZE - height) / 2, width, height);
  } else {
    context.fillStyle = contrastingTextColor(color);
    context.font = `700 ${SIZE / 2}px "Segoe UI", sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText([...name.trim()][0]?.toUpperCase() ?? '?', SIZE / 2, SIZE / 2 + 4);
  }
  return canvas.toDataURL('image/png').split(',')[1] ?? null;
}
