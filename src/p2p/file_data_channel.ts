import { attachIceDiagnostics, type IceConnectionMode } from './ice_config.ts';
import { isTunneledIceCandidate, withoutTunneledCandidates } from '../core/network/ice_address_diagnostics.ts';

const FILE_CHANNEL_LOW_WATER_BYTES = 1024 * 1024;

export interface FileOptimizedConnection extends RTCPeerConnection {
  roomDataChannel: RTCDataChannel | null;
}

export function ensureFileDataChannelWindow(connection: FileOptimizedConnection | null | undefined): boolean {
  const channel = connection?.roomDataChannel;
  if (!channel || channel.readyState !== 'open') return false;
  channel.bufferedAmountLowThreshold = FILE_CHANNEL_LOW_WATER_BYTES;
  return channel.bufferedAmountLowThreshold === FILE_CHANNEL_LOW_WATER_BYTES;
}

/** Keep enough data queued to fill a typical direct WAN path. */
export function createFileOptimizedPeerConnection(
  mode: IceConnectionMode = 'internet',
): (new (configuration?: RTCConfiguration) => FileOptimizedConnection) | undefined {
  if (typeof RTCPeerConnection === 'undefined') return undefined;
  return class FileOptimizedPeerConnection extends RTCPeerConnection {
    public roomDataChannel: RTCDataChannel | null = null;

    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      // Registered first so tunneled candidates never reach diagnostics or signaling.
      this.addEventListener('icecandidate', (event) => {
        if (isTunneledIceCandidate(event.candidate?.candidate)) event.stopImmediatePropagation();
      });
      attachIceDiagnostics(this, mode);
      this.addEventListener('datachannel', ({ channel }) => {
        this.tuneChannel(channel);
      });
    }

    override get localDescription(): RTCSessionDescription | null {
      const description = super.localDescription;
      if (!description?.sdp) return description;
      return {
        type: description.type,
        sdp: withoutTunneledCandidates(description.sdp),
        toJSON: () => ({ type: description.type, sdp: withoutTunneledCandidates(description.sdp) }),
      } as RTCSessionDescription;
    }

    override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
      return super.setRemoteDescription(
        description.sdp ? { ...description, sdp: withoutTunneledCandidates(description.sdp) } : description,
      );
    }

    override addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
      if (isTunneledIceCandidate(candidate?.candidate)) return Promise.resolve();
      return super.addIceCandidate(candidate ?? undefined);
    }

    override createDataChannel(label: string, options?: RTCDataChannelInit): RTCDataChannel {
      const channel = super.createDataChannel(label, options);
      this.tuneChannel(channel);
      return channel;
    }

    private tuneChannel(channel: RTCDataChannel): void {
      if (channel.label !== 'data') return;
      this.roomDataChannel = channel;
      // The inbound event may run this listener before Trystero sets its default.
      const apply = () => {
        if (channel.readyState !== 'closed') {
          channel.bufferedAmountLowThreshold = FILE_CHANNEL_LOW_WATER_BYTES;
        }
      };
      channel.addEventListener('open', apply);
      setTimeout(apply, 0);
    }
  };
}
