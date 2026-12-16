import { t } from '../i18n/index.ts';
import type { RoomAppInstance } from './types.ts';
import { getRoomApp } from './registry.ts';
import type { RoomAppModel } from './models.ts';
import { BoardGameLobbyModel } from './games/board_game_model.ts';
import { BrowserModel } from './browser/browser_model.ts';
import { NotepadModel } from './notepad/notepad_model.ts';
import { TunnelModel } from './tunnels/tunnel_model.ts';
import { TwitchModel } from './twitch/twitch_model.ts';
import { WhiteboardModel } from './whiteboard/whiteboard_model.ts';
import { YouTubeModel } from './youtube/youtube_model.ts';

export interface RoomAppSummary {
  /** One line about what is happening in the app right now. */
  text: string;
  /** The joined view has content of its own to show while out of focus. */
  live: boolean;
}

/** Describes an app for its card while it is out of focus or not joined. */
export function summarizeRoomApp(
  instance: RoomAppInstance,
  model: RoomAppModel | undefined,
  joined: boolean,
): RoomAppSummary {
  const idle: RoomAppSummary = { text: getRoomApp(instance.kind)?.description ?? '', live: false };
  if (model instanceof YouTubeModel) {
    const current = model.state.queue[model.state.index];
    return current ? { text: current.title || idle.text, live: true } : idle;
  }
  if (model instanceof TwitchModel) return model.state.channel ? { text: model.state.channel, live: true } : idle;
  if (model instanceof BrowserModel) {
    const tab = model.state.tabs.find((entry) => entry.id === model.state.active);
    // Page titles stay between the people who joined.
    return { text: (joined && tab?.title) || idle.text, live: model.running || model.state.tabs.length > 0 };
  }
  if (model instanceof WhiteboardModel) return { ...idle, live: model.shapes.length > 0 };
  if (model instanceof NotepadModel) {
    const { richContent } = model;
    return { ...idle, live: richContent.length > 1 || (richContent.length === 1 && hasContent(richContent.get(0))) };
  }
  if (model instanceof TunnelModel) {
    const remote = [...model.remote.values()].flat().filter((rule) => rule.enabled).length;
    const count = model.active.size + remote;
    return count ? { text: t('tunnels.previewActive', { count }), live: false } : idle;
  }
  if (model instanceof BoardGameLobbyModel) {
    const rooms = model.rooms;
    if (rooms.length === 1) return { text: rooms[0].name, live: false };
    return rooms.length ? { text: t('games.roomsActiveCount', { count: rooms.length }), live: false } : idle;
  }
  return { ...idle, live: joined };
}

/** An untouched note is one empty paragraph. */
function hasContent(node: unknown): boolean {
  const block = node as { length?: number; nodeName?: string };
  return block.nodeName !== 'paragraph' || Boolean(block.length);
}
