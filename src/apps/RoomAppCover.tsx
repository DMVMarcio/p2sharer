import type { ReactNode } from 'react';
import type { RoomAppInstance } from './types';
import { getRoomApp } from './registry';
import { RoomAppArt } from './RoomAppArt';
import { RoomAppIcon } from './RoomAppIcon';
import { BoardGameLobbyModel } from './games/board_game_model';
import { BoardGamePreview } from './games/BoardGamePreview';
import type { RoomAppModel } from './models';
import { ActivityParticipants, type ActivityParticipant } from '../components/common/ActivityParticipants';

interface Props {
  instance: RoomAppInstance;
  model?: RoomAppModel;
  label: string;
  text: string;
  people: ActivityParticipant[];
  /** Join or restore control, when the app is not open here. */
  action?: ReactNode;
}

/** The decorated face of an app that is not open in focus: its colours, art and what is going on inside. */
export function RoomAppCover({ instance, model, label, text, people, action }: Props) {
  const definition = getRoomApp(instance.kind);
  return (
    <div
      className={`room-app-cover room-app-backdrop ${definition?.bannerClass ?? ''} ${definition?.bannerImage ? 'has-image' : ''}`}
      style={definition?.bannerImage ? { backgroundImage: `url("${definition.bannerImage}")` } : undefined}
    >
      {!definition?.bannerImage && <RoomAppArt kind={instance.kind} />}
      {model instanceof BoardGameLobbyModel && (
        <div className="room-app-cover-preview" aria-hidden="true">
          <BoardGamePreview model={model} />
        </div>
      )}
      <div className="room-app-cover-info">
        <span className="room-app-cover-icon">
          <RoomAppIcon kind={instance.kind} size={22} strokeWidth={1.8} />
        </span>
        <strong>{label}</strong>
        <span className="room-app-cover-text">{text}</span>
      </div>
      <div className="room-app-cover-footer">
        {action}
        <ActivityParticipants people={people} />
      </div>
    </div>
  );
}
