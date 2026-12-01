import React from 'react';
import { Cpu } from 'lucide-react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import type { CodecInfo } from '../../../core/media/codec_info';

export interface StreamCodecs {
  encoder?: CodecInfo | null;
  decoder?: CodecInfo | null;
}

function codecText(info: CodecInfo): string {
  const parts = [info.implementation ?? t('stream.codec.unreported'), info.codec];
  if (info.hardware !== null) parts.push(t(info.hardware ? 'stream.codec.hardware' : 'stream.codec.software'));
  return parts.join(' · ');
}

/**
 * The streamer's encoder and, for viewers, this client's decoder. Used in the stream stats
 * tooltip and in the remote control panel; reuses the bitrate tooltip row recipe.
 */
export const StreamCodecDetails: React.FC<{ codecs: StreamCodecs; isLocal: boolean; showHeader?: boolean }> = ({
  codecs,
  isLocal,
  showHeader = true,
}) => {
  useLocale();
  const rows: Array<{ label: string; info: CodecInfo | null | undefined }> = isLocal
    ? [{ label: t('stream.codec.encoderLocal'), info: codecs.encoder }]
    : [
        { label: t('stream.codec.encoder'), info: codecs.encoder },
        { label: t('stream.codec.decoder'), info: codecs.decoder },
      ];
  const known = rows.some((row) => row.info);
  return (
    <div className="stream-codec-details">
      {showHeader && (
        <div className="bitrate-tooltip-header">
          <Cpu size={11} aria-hidden="true" />
          <span>{t('stream.codec.title')}</span>
        </div>
      )}
      <div className="bitrate-tooltip-content">
        {known ? (
          rows.map((row) => (
            <div className="bitrate-tooltip-row" key={row.label}>
              <span className="bitrate-tooltip-label">{row.label}</span>
              <span className="bitrate-tooltip-value">{row.info ? codecText(row.info) : '—'}</span>
            </div>
          ))
        ) : (
          <div className="bitrate-tooltip-hint">{t('stream.codec.waiting')}</div>
        )}
      </div>
    </div>
  );
};
