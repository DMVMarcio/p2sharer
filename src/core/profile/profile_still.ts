/**
 * First-frame copies of profile images. Animated avatars repeat across participant
 * lists, chat messages and tooltips; showing a still frame there avoids decoding and
 * repainting every animation frame in each copy while the original keeps animating
 * where the profile is the focus.
 */
export class ProfileStillFrames {
  // Source URL -> still URL; an empty string marks a conversion in progress.
  private stills = new Map<string, string>();
  private onReady: () => void;

  constructor(onReady: () => void) {
    this.onReady = onReady;
  }

  /** Returns the still frame for `url`, or `url` itself until the copy is ready. */
  get(url: string | undefined): string | undefined {
    if (!url) return url;
    const still = this.stills.get(url);
    if (still) return still;
    if (still === undefined && typeof document !== 'undefined' && typeof Image === 'function') {
      this.stills.set(url, '');
      void this.create(url);
    }
    return url;
  }

  /** Releases the still copy of a source URL that is being revoked or replaced. */
  release(url: string | undefined): void {
    if (!url) return;
    const still = this.stills.get(url);
    this.stills.delete(url);
    if (still && still !== url && still.startsWith('blob:')) URL.revokeObjectURL(still);
  }

  private async create(url: string): Promise<void> {
    let result = url;
    try {
      const image = new Image();
      image.decoding = 'async';
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (context && canvas.width > 0 && canvas.height > 0) {
        // A freshly decoded image draws its first animation frame.
        context.drawImage(image, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (blob) result = URL.createObjectURL(blob);
      }
      canvas.width = 0;
      canvas.height = 0;
    } catch {
      // Keep the original image when the still copy cannot be produced.
    }
    if (this.stills.get(url) !== '') {
      // Released while converting.
      if (result !== url) URL.revokeObjectURL(result);
      return;
    }
    this.stills.set(url, result);
    if (result !== url) this.onReady();
  }
}
