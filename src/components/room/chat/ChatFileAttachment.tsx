import { createPortal } from 'react-dom';
import { useModalDialogBehavior } from '../../common/overlays/useModalDialogBehavior';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { Copy, Download, File, FolderInput, FolderSearch, Image as ImageIcon, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { ChatMessage } from '../../../core/types';
import type { FileProgress } from '../../../p2p/chat_file_transfer_types';
import { selfId } from '@trystero-p2p/core';
import { formatFileSize } from '../../../core/file_size';
import { ChatUnverifiedFileDialog } from './ChatUnverifiedFileDialog';
import { FileProgressRing } from './FileProgressRing';
import { MAX_IMAGE_PREVIEW_BYTES } from '../../../core/chat/chat_file_limits';
import { Tooltip } from '../../common/overlays/Tooltip';
import { showToast } from '../../../hooks/useToast';
import { formatTransferSpeed, type TransferSpeedUnit } from '../../../core/network/transfer_speed';
import { calculateFocalZoom, clampZoom } from '../stream/zoom_utils';
import { useContextMenu, type ContextMenuAction } from '../../common/overlays/ContextMenu';
import { copyImageToClipboard } from '../../../core/ui/image_clipboard';

/** Lets the message menu start the same download, with its unverified file warning. */
export interface ChatFileAttachmentHandle {
  download: (saveAs: boolean) => void;
}

interface Props {
  ref?: Ref<ChatFileAttachmentHandle>;
  message: ChatMessage;
  transfers: FileProgress[];
  preview?: string;
  savedRequestId?: string;
  speedUnit: TransferSpeedUnit;
  onRequest: (saveAs: boolean) => void;
  onPreview: () => void;
  onCancel: (id: string) => void;
  onReveal: (id: string) => void;
}

export function ChatFileAttachment({
  ref,
  message,
  transfers,
  preview,
  savedRequestId,
  speedUnit,
  onRequest,
  onPreview,
  onCancel,
  onReveal,
}: Props) {
  useLocale();
  const openContextMenu = useContextMenu();
  const [unverifiedSaveAs, setUnverifiedSaveAs] = useState<boolean | null>(null);
  const [viewer, setViewer] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const file = message.file!;
  const receiving = transfers.find(
    (transfer) =>
      transfer.direction === 'receive' &&
      !transfer.previewOnly &&
      (transfer.status === 'pending' || transfer.status === 'active'),
  );
  const previewTransfer = transfers.find(
    (transfer) =>
      transfer.direction === 'receive' &&
      transfer.previewOnly &&
      (transfer.status === 'pending' || transfer.status === 'active'),
  );
  const sending = transfers.filter((transfer) => transfer.direction === 'send' && transfer.status === 'active');
  const completed = transfers.find(
    (transfer) => transfer.direction === 'receive' && transfer.status === 'complete' && Boolean(transfer.preview),
  );
  const image = preview ?? completed?.preview;
  const own = message.authorId === selfId;
  const stageRef = useRef<HTMLDivElement>(null);
  const download = (saveAs: boolean) => {
    if (!file.sha256 && !own) setUnverifiedSaveAs(saveAs);
    else onRequest(saveAs);
  };
  useImperativeHandle(ref, () => ({ download }));
  // Messages contain their own painting, so an inline popup would be clipped by the row.
  const openDownloadMenu = (event: React.MouseEvent) =>
    openContextMenu(
      event,
      [
        {
          id: 'save',
          get label() {
            return t('message.aef7cd5b2081');
          },
          icon: <Download size={15} />,
          onSelect: () => download(false),
        },
        {
          id: 'save-as',
          get label() {
            return t('message.38d8e7eee23d');
          },
          icon: <FolderInput size={15} />,
          onSelect: () => download(true),
        },
      ],
      { toggle: true },
    );
  const setImageZoom = (next: number, pointer?: { x: number; y: number }) => {
    const bounded = clampZoom(next);
    if (bounded !== 1 && pointer && stageRef.current) {
      const rect = stageRef.current.getBoundingClientRect();
      const result = calculateFocalZoom({
        currentZoom: zoom,
        nextZoom: bounded,
        cursorX: pointer.x - rect.left,
        cursorY: pointer.y - rect.top,
        containerWidth: rect.width,
        containerHeight: rect.height,
        currentPan: pan,
      });
      setPan(result.pan);
    }
    setZoom(bounded);
    if (bounded === 1) {
      setPan({ x: 0, y: 0 });
      drag.current = null;
    }
  };
  const handleViewerContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!image) return;
    const actions: ContextMenuAction[] = [
      {
        id: 'copy-image',
        get label() {
          return t('message.copyImage');
        },
        icon: <Copy size={15} />,
        onSelect: () => {
          void copyImageToClipboard(image);
        },
      },
    ];
    if (zoom !== 1) {
      actions.push({
        id: 'reset-zoom',
        get label() {
          return t('message.2a1c7eafd8bb');
        },
        icon: <ZoomOut size={15} />,
        onSelect: () => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
          drag.current = null;
        },
      });
    }
    openContextMenu(event, actions);
  };
  const copyHash = () => {
    void navigator.clipboard
      .writeText(file.sha256)
      .then(() => showToast(t('message.e5d6c96e9104'), 3500, 'success'))
      .catch(() => showToast(t('message.e50839e7a83c'), 3500, 'error'));
  };
  const viewerRef = useModalDialogBehavior(() => setViewer(false), false, false, viewer);
  useEffect(() => {
    if (!viewer || !stageRef.current) return;
    const stage = stageRef.current;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      setImageZoom(zoom + (event.deltaY < 0 ? 0.25 : -0.25), { x: event.clientX, y: event.clientY });
    };
    stage.addEventListener('wheel', wheel, { passive: false });
    return () => stage.removeEventListener('wheel', wheel);
  }, [viewer, zoom, pan]);
  const downloadControls = (
    <div className={`chat-file-download-wrap ${receiving ? 'is-busy' : ''}`}>
      {isTauri() && savedRequestId && (
        <Tooltip content={t('message.effbe5e6d9fb')}>
          <button
            type="button"
            className="chat-file-reveal-button"
            aria-label={t('message.9392dee15ee6')}
            onClick={() => onReveal(savedRequestId)}
          >
            <FolderSearch size={16} />
          </button>
        </Tooltip>
      )}
      {receiving ? (
        <FileProgressRing
          pending={receiving.status === 'pending'}
          progress={receiving.total ? receiving.bytes / receiving.total : 0}
          label={t('message.cdd64d8d4333')}
          onCancel={() => onCancel(receiving.requestId)}
        />
      ) : (
        <button
          type="button"
          className="chat-file-download-button"
          aria-label={t('common.download')}
          aria-haspopup="menu"
          onClick={openDownloadMenu}
        >
          <Download size={17} />
        </button>
      )}
    </div>
  );
  const transferStatus = (
    <>
      {receiving && (
        <small>
          {receiving.status === 'pending'
            ? t('message.a6c8547e96c9')
            : t('message.913cec09c978', {
                v0: Math.round(receiving.total ? (receiving.bytes / receiving.total) * 100 : 100),
                v1: formatFileSize(receiving.bytes),
                v2: formatFileSize(receiving.total),
                v3: formatTransferSpeed(receiving.bytesPerSecond ?? 0, speedUnit),
              })}
        </small>
      )}
      {sending.map((transfer) => (
        <small key={transfer.requestId}>
          {t('message.237b14cbb480')} {transfer.peerName ?? t('common.participant')} · {formatFileSize(transfer.bytes)}{' '}
          {t('message.959a45d44e6f')} {formatFileSize(transfer.total)} ·{' '}
          {formatTransferSpeed(transfer.bytesPerSecond ?? 0, speedUnit)}
        </small>
      ))}
      {!receiving && savedRequestId && <small>{t('message.0d0123be2282')}</small>}
    </>
  );
  return (
    <div className="chat-file-card">
      {image && file.isImage ? (
        <>
          <div className="chat-file-image">
            <button
              className="chat-file-image-button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
                setViewer(true);
              }}
              aria-label={t('message.2582c6fedfcd', { v0: file.name })}
            >
              <img src={image} alt={file.name} />
            </button>
            {downloadControls}
          </div>
          {(receiving || sending.length > 0) && <div className="chat-file-image-status">{transferStatus}</div>}
        </>
      ) : (
        <>
          {file.isImage && (
            <div className="chat-file-preview-placeholder">
              {previewTransfer ? (
                <FileProgressRing
                  pending={previewTransfer.status === 'pending'}
                  progress={previewTransfer.total ? previewTransfer.bytes / previewTransfer.total : 0}
                  label={t('message.edace2c64f82')}
                  onCancel={() => onCancel(previewTransfer.requestId)}
                />
              ) : !own && file.size <= MAX_IMAGE_PREVIEW_BYTES ? (
                <button
                  type="button"
                  className="chat-file-preview-request"
                  aria-label={t('message.17131e2f53da', { v0: file.name })}
                  onClick={onPreview}
                >
                  <Download size={20} />
                </button>
              ) : (
                <ImageIcon size={22} aria-hidden="true" />
              )}
              <span>
                {previewTransfer?.status === 'pending'
                  ? t('message.a6c8547e96c9')
                  : previewTransfer?.status === 'active'
                    ? t('message.98f989e0af58', {
                        v0: formatTransferSpeed(previewTransfer.bytesPerSecond ?? 0, speedUnit),
                      })
                    : file.size > MAX_IMAGE_PREVIEW_BYTES
                      ? t('message.03d8e08e0311')
                      : t('message.bff0b2e21dd8')}
              </span>
            </div>
          )}
          <div className="chat-file-card-row">
            {file.isImage ? <ImageIcon size={19} /> : <File size={19} />}
            <div className="chat-file-card-info">
              <strong>{file.name}</strong>
              <span className="chat-file-meta">
                {formatFileSize(file.size)} ·{' '}
                {file.sha256 ? (
                  <>
                    <span className="chat-file-hash">{file.sha256.slice(0, 16)}…</span>
                    <Tooltip content={file.sha256} compact={false} tooltipClassName="chat-file-hash-tooltip">
                      <button
                        type="button"
                        className="chat-file-copy-hash"
                        aria-label={t('message.255207d17041')}
                        onClick={copyHash}
                      >
                        <Copy size={12} />
                      </button>
                    </Tooltip>
                  </>
                ) : (
                  t('chat.fileUnverified')
                )}
              </span>
              {transferStatus}
            </div>
            {(!own || file.isImage) && downloadControls}
          </div>
        </>
      )}
      {unverifiedSaveAs !== null && (
        <ChatUnverifiedFileDialog
          sender={message.sender}
          fileName={file.name}
          onDecision={(accepted) => {
            setUnverifiedSaveAs(null);
            if (accepted) onRequest(unverifiedSaveAs);
          }}
        />
      )}
      {viewer &&
        image &&
        createPortal(
          <div
            ref={viewerRef}
            className="chat-image-viewer"
            role="dialog"
            aria-modal="true"
            aria-label={file.name}
            onContextMenu={handleViewerContextMenu}
            onClick={(event) => {
              if (event.target === event.currentTarget) setViewer(false);
            }}
          >
            <div className="chat-image-viewer-toolbar">
              <span>{file.name}</span>
              <button
                className="btn-stream-fullscreen"
                aria-label={t('message.efdda80d56c0')}
                onClick={() => setImageZoom(zoom - 0.25)}
              >
                <ZoomOut size={16} />
              </button>
              <span>{Math.round(zoom * 100)}%</span>
              <button
                className="btn-stream-fullscreen"
                aria-label={t('message.ee87d9f0a8bc')}
                onClick={() => setImageZoom(zoom + 0.25)}
              >
                <ZoomIn size={16} />
              </button>
              <button
                className="btn-stream-fullscreen"
                aria-label={t('message.0f2bd88ef0ac')}
                onClick={() => setViewer(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div
              className="chat-image-viewer-stage"
              ref={stageRef}
              onClick={(event) => {
                if (event.target === event.currentTarget) setViewer(false);
              }}
            >
              <img
                src={image}
                alt={file.name}
                draggable={false}
                className={zoom > 1 ? 'is-zoomed' : ''}
                style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
                onPointerDown={(event) => {
                  if (zoom <= 1) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
                }}
                onPointerMove={(event) => {
                  if (!drag.current) return;
                  setPan({
                    x: drag.current.panX + event.clientX - drag.current.x,
                    y: drag.current.panY + event.clientY - drag.current.y,
                  });
                }}
                onPointerUp={() => {
                  drag.current = null;
                }}
                onPointerCancel={() => {
                  drag.current = null;
                }}
              />
            </div>
          </div>,
          document.fullscreenElement ?? document.body,
        )}
    </div>
  );
}
