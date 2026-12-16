import { t, localizeError } from '../i18n';
import { showToast } from '../hooks/useToast';
import { useLocale } from '../hooks/useLocale';
import React, { Suspense, lazy, useEffect, useState } from 'react';
import type { RoomAppInstance } from './types';
import { getRoomApp, type RoomAppViewProps } from './registry';
import { roomAppsService } from './room_apps_service';
import { useRoom } from '../hooks/useRoom';
import { ArrowLeft, MoreHorizontal, SquareX, Focus, Play, ExternalLink } from 'lucide-react';
import { useAppWindow } from './useAppWindow';
import { isContextMenuEditor, useContextMenu, type ContextMenuAction } from '../components/common/overlays/ContextMenu';
import type { RoomAppModel } from './models';
import { RoomAppCover } from './RoomAppCover';
import { RoomAppIcon } from './RoomAppIcon';
import { summarizeRoomApp } from './room_app_summary';
import { ActivityParticipants } from '../components/common/ActivityParticipants';
import { Tooltip } from '../components/common/overlays/Tooltip';
import { useRoomCardLayoutActions } from '../components/room/video/RoomCardLayoutContext';

const views = new Map<string, React.LazyExoticComponent<React.ComponentType<RoomAppViewProps>>>();
function viewFor(kind: string) {
  let view = views.get(kind);
  const definition = getRoomApp(kind);
  if (!view && definition) {
    view = lazy(definition.loadView);
    views.set(kind, view);
  }
  return view;
}

interface Props {
  instance: RoomAppInstance;
  isFeatured?: boolean;
  compact?: boolean;
  style?: React.CSSProperties;
  layoutDraggable?: boolean;
  /** Unmounts the joined view while no slot shows the card; the room model keeps its state. */
  hibernated?: boolean;
}

export const RoomAppCard: React.FC<Props> = ({
  instance,
  isFeatured = false,
  compact = false,
  style,
  layoutDraggable = false,
  hibernated = false,
}) => {
  useLocale();
  const { focusCard, togglePin, peers, roomSlots, username, returnToGrid } = useRoom();
  const openContextMenu = useContextMenu();
  const layoutActions = useRoomCardLayoutActions();
  const { detached, detach, restore } = useAppWindow(instance);
  const [, setPresenceTick] = useState(0);
  useEffect(() => roomAppsService.subscribe(() => setPresenceTick((tick) => tick + 1)), []);
  const joined = roomAppsService.isJoined(instance.id);
  const people = roomAppsService.getParticipants(instance.id).map((id) => {
    const local = id === roomAppsService.getLocalActor();
    const peer = peers.find((entry) => entry.id === id);
    const name = local ? username || t('message.b21e91730d18') : peer?.username || t('message.1e97ddf60a0f');
    const slot = roomSlots.find((entry) => (local ? entry.isLocal : entry.peerId === id));
    return { id, name, color: slot?.color || 'var(--accent-color)' };
  });
  const enter = () => {
    void roomAppsService
      .join(instance.id)
      .then(() => {
        if (roomAppsService.isJoined(instance.id)) focusCard(`app:${instance.id}`);
      })
      .catch((error) => showToast(localizeError(error), 4000, 'error'));
  };
  const leave = () => {
    roomAppsService.leave(instance.id);
    if (isFeatured) backToGrid();
  };
  const backToGrid = () => {
    if (isFeatured) returnToGrid();
  };
  const definition = getRoomApp(instance.kind);
  const label = definition?.label || instance.kind;
  const View = viewFor(instance.kind);
  const model = roomAppsService.getModel<RoomAppModel>(instance.id);
  const summary = summarizeRoomApp(instance, model, joined);
  // Apps with nothing to show in miniature keep their view mounted under the cover.
  const covered = detached || !joined || (compact && (!summary.live || hibernated));
  const actions: ContextMenuAction[] = [];
  if (!joined)
    actions.push({
      id: 'join',
      get label() {
        return t('message.2d903fc4b914');
      },
      icon: <Play size={15} />,
      onSelect: enter,
    });
  if (!isFeatured)
    actions.push({
      id: 'feature',
      get label() {
        return t('message.76178e9a949c');
      },
      icon: <Focus size={15} />,
      onSelect: () => togglePin(`app:${instance.id}`),
    });
  if (joined && !instance.personal)
    actions.push({
      id: 'leave',
      get label() {
        return t('message.2703fc8c0c31');
      },
      icon: <ArrowLeft size={15} />,
      onSelect: leave,
    });
  if (roomAppsService.canStop(instance.id))
    actions.push({
      id: 'stop',
      get label() {
        return instance.personal ? t('message.be00cfb71be4') : t('message.8021e45fdba2');
      },
      icon: <SquareX size={15} />,
      danger: true,
      separator: true,
      onSelect: () => roomAppsService.stop(instance.id),
    });
  return (
    <div
      onContextMenu={(event) => {
        if (!isContextMenuEditor(event.target)) openContextMenu(event, [...actions, ...layoutActions]);
      }}
      className={`room-app-card room-app-kind-${instance.kind} ${isFeatured ? 'featured' : ''} ${compact ? 'compact' : ''}`}
      style={style}
      data-peer-id={`app:${instance.id}`}
      data-room-layout-id={layoutDraggable ? `app:${instance.id}` : undefined}
    >
      <div className="room-app-card-header">
        <span className="room-app-card-title">
          <RoomAppIcon kind={instance.kind} size={20} />
          {label}
          <span className="room-app-shared-label">
            {instance.personal ? t('apps.personal') : t('message.916b7359e7e0')}
          </span>
        </span>
        <div className="room-app-toolbar-actions">
          <ActivityParticipants people={people} />
          {isFeatured && (
            <button className="room-app-leave-button" onClick={backToGrid}>
              <ArrowLeft size={14} /> {t('message.eaa0deef79c1')}
            </button>
          )}
          {isFeatured && joined && !detached && definition?.detachable !== false && (
            <Tooltip content={t('message.8b605bc96459')}>
              <button
                className="room-app-context-trigger"
                aria-label={t('message.8b605bc96459')}
                onClick={() => void detach()}
              >
                <ExternalLink size={18} />
              </button>
            </Tooltip>
          )}
          <Tooltip content={t('message.0d94fd043bfd')}>
            <button
              className="room-app-context-trigger"
              aria-label={t('message.6238054439d0', { v0: label })}
              aria-haspopup="menu"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                openContextMenu(
                  {
                    clientX: rect.right,
                    clientY: rect.bottom,
                    currentTarget: event.currentTarget,
                    preventDefault: () => event.preventDefault(),
                    stopPropagation: () => event.stopPropagation(),
                  },
                  actions,
                );
              }}
            >
              <MoreHorizontal size={18} />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="room-app-card-body">
        {joined && !detached && (
          <Suspense fallback={<div className="room-app-player-placeholder">{t('message.e9be847e98aa')}</div>}>
            {View && !hibernated && <View instanceId={instance.id} compact={compact} />}
          </Suspense>
        )}
        {covered && (
          <RoomAppCover
            instance={instance}
            model={model}
            label={label}
            text={detached ? `${label} ${t('message.1e4eac46615d')}` : summary.text}
            people={people}
            action={
              detached ? (
                <button className="room-app-cover-action" onClick={() => void restore().catch(console.warn)}>
                  {t('message.690a35fa4990')}
                </button>
              ) : (
                !joined && (
                  <button className="room-app-cover-action" onClick={enter}>
                    {t('message.2d903fc4b914')}
                  </button>
                )
              )
            }
          />
        )}
        {compact && !covered && (
          <span className={`room-app-live-tag room-app-backdrop ${definition?.bannerClass ?? ''}`}>
            <RoomAppIcon kind={instance.kind} size={14} strokeWidth={2} />
            <span>{label}</span>
          </span>
        )}
        {compact && joined && (
          <button
            className="room-app-focus-overlay"
            aria-label={t('message.fa259f78cbd9', { v0: label })}
            onClick={() => togglePin(`app:${instance.id}`)}
          />
        )}
      </div>
    </div>
  );
};
