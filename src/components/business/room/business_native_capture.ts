import { isTauri } from '@tauri-apps/api/core';
import { AudioBridge } from '../../../audio/audio_bridge';
import { stateStore } from '../../../core/state_store';
import type { CustomScreenPickerPayload } from '../../../hooks/media/useScreenPicker';
import type { BusinessMediaTransport } from '../../../services/business_media_transport';
import { NativeVideoBridge } from '../../../video/native_video_bridge';

interface PreparedCaptureLike {
  stream?: MediaStream;
  bridge?: NativeVideoBridge;
  stop?: () => void;
}

function isAudioMutedInStore(): boolean {
  return (
    !stateStore.isAudioFilterFullAudio &&
    stateStore.selectedFilterMode === 'include' &&
    stateStore.includeProcessNames.size === 0 &&
    stateStore.includePids.size === 0 &&
    stateStore.includeSubProcessKeys.size === 0
  );
}

/** Publishes native xcap GPU screen/window + WASAPI filtered audio (or chosen camera) into LiveKit. */
export async function startBusinessNativeCapture(
  transport: BusinessMediaTransport,
  payload: CustomScreenPickerPayload,
): Promise<void> {
  const { sourceId, fps, resolution, showCursor, quality, bitrate, prepared } = payload;
  const preparedObj = (prepared && typeof prepared === 'object' ? prepared : null) as PreparedCaptureLike | null;

  if (sourceId.startsWith('camera:')) {
    const deviceId = sourceId.slice('camera:'.length);
    let stream: MediaStream;
    if (preparedObj?.stream) {
      stream = preparedObj.stream;
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          width: { ideal: resolution.width },
          height: { ideal: resolution.height },
          frameRate: { ideal: fps },
        },
        audio: false,
      });
    }
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('No camera video track available');
    await transport.publishCustomCameraTrack(videoTrack, bitrate, fps, () => {
      stream.getTracks().forEach((tr) => tr.stop());
      preparedObj?.stop?.();
    });
    return;
  }

  // Screen or window capture via official P2Sharer NativeVideoBridge (xcap GPU)
  let videoBridge: NativeVideoBridge | null = preparedObj?.bridge ?? null;
  let videoStream: MediaStream | null = preparedObj?.stream ?? null;

  if (!videoStream) {
    videoBridge = new NativeVideoBridge();
    videoStream = await videoBridge.startCapture(sourceId, fps, resolution, showCursor, quality);
  }

  const videoTrack = videoStream.getVideoTracks()[0];
  if (!videoTrack) {
    videoBridge?.stop();
    throw new Error('No screen video track available');
  }

  // Native Windows WASAPI loopback audio obeying AudioFilterModal preferences
  let audioBridge: AudioBridge | null = null;
  let audioTrack: MediaStreamTrack | null = null;
  if (isTauri() && !isAudioMutedInStore()) {
    try {
      audioBridge = new AudioBridge();
      const mode = stateStore.isAudioFilterFullAudio ? 'full' : stateStore.selectedFilterMode;
      const targetPids =
        mode === 'exclude'
          ? Array.from(stateStore.excludePids)
          : mode === 'include'
            ? Array.from(stateStore.includePids)
            : [];
      const targetNames =
        mode === 'exclude'
          ? Array.from(stateStore.excludeProcessNames)
          : mode === 'include'
            ? Array.from(stateStore.includeProcessNames)
            : [];
      const targetSubKeys =
        mode === 'exclude'
          ? Array.from(stateStore.excludeSubProcessKeys)
          : mode === 'include'
            ? Array.from(stateStore.includeSubProcessKeys)
            : [];
      audioTrack = await audioBridge.startCapture(mode, targetPids, targetNames, targetSubKeys);
    } catch (err) {
      console.warn('[BusinessNativeCapture] WASAPI audio capture unavailable, continuing video-only:', err);
      audioBridge?.stop();
      audioBridge = null;
      audioTrack = null;
    }
  }

  await transport.publishCustomScreenTrack(videoTrack, audioTrack, bitrate, fps, () => {
    audioBridge?.stop();
    videoBridge?.stop();
    videoStream?.getTracks().forEach((tr) => tr.stop());
    preparedObj?.stop?.();
  });
}
