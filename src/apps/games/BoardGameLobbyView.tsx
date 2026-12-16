import React, { useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  Check,
  Clock,
  Eraser,
  Eye,
  Flag,
  Grid3x3,
  LockKeyhole,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Trophy,
  Undo2,
  Users,
  UserCheck,
  X,
} from 'lucide-react';
import { t } from '../../i18n/index.ts';
import { useLocale } from '../../hooks/useLocale.ts';
import { useDropdownPresence } from '../../hooks/presence/useDropdownPresence.ts';
import { ProfileAvatar } from '../../components/common/profile/ProfileAvatar.tsx';
import { Select, type SelectOption } from '../../components/common/inputs/Select.tsx';
import { Tooltip } from '../../components/common/overlays/Tooltip.tsx';
import { TooltipButton } from '../../components/common/overlays/TooltipButton.tsx';
import { ModalDialog } from '../../components/common/overlays/ModalDialog.tsx';
import { ContentTransition } from '../../components/common/ContentTransition.tsx';
import { boardGameSounds } from './board_game_sounds.ts';
import {
  formatBoardClockTime,
  TIME_LIMIT_OPTIONS_MINUTES,
  type BoardUndoRequest,
} from './board_game_timing.ts';
import type { BoardGameKind, BoardGameLobbyModel, BoardGameRoomState } from './board_game_model.ts';
import { CheckersPieceSvg, ChessPieceSvg } from './BoardPieces.tsx';
import { useBoardGamePlayers } from './useBoardGamePlayers.ts';

function GameKindCrest({ kind }: { kind: BoardGameKind }) {
  if (kind === 'chess') return <ChessPieceSvg type="n" color="w" size={32} />;
  if (kind === 'checkers') return <CheckersPieceSvg color="w" king size={30} />;
  return <Grid3x3 size={26} strokeWidth={2} />;
}

interface LobbyViewProps<TGame> {
  kind: BoardGameKind;
  title: string;
  subtitle: string;
  seat1Label: string;
  seat2Label: string;
  model: BoardGameLobbyModel<TGame>;
  activeRoomId: string | null;
  onSelectRoom: (roomId: string | null) => void;
  describeRoomStatus: (room: BoardGameRoomState<TGame>) => string;
  renderRoomMiniPreview?: (room: BoardGameRoomState<TGame>) => React.ReactNode;
  renderRoomOverlay?: (room: BoardGameRoomState<TGame>) => React.ReactNode;
  children?: (room: BoardGameRoomState<TGame>) => React.ReactNode;
}

export function CozyBoardGameShell<TGame>({
  kind,
  title,
  subtitle,
  seat1Label,
  seat2Label,
  model,
  activeRoomId,
  onSelectRoom,
  describeRoomStatus,
  renderRoomMiniPreview,
  renderRoomOverlay,
  children,
}: LobbyViewProps<TGame>) {
  useLocale();
  const resolveActor = useBoardGamePlayers();
  const [deletingRoom, setDeletingRoom] = useState<BoardGameRoomState<TGame> | null>(null);

  const rooms = model.rooms;
  const activeRoom = activeRoomId ? model.getRoom(activeRoomId) : undefined;
  const screenKey = activeRoom && children ? `room:${activeRoom.id}` : 'lobby';

  const navigateToRoom = (roomId: string | null) => {
    if (roomId && roomId !== activeRoomId) {
      boardGameSounds.playRoomEnter();
    } else if (!roomId && activeRoomId) {
      boardGameSounds.playRoomLeave();
    }
    onSelectRoom(roomId);
  };

  const createTableImmediately = () => {
    const usedNumbers = new Set<number>();
    for (const r of rooms) {
      const match = r.name.match(/(\d+)/);
      if (match) usedNumbers.add(Number(match[1]));
    }
    let nextNumber = 1;
    while (usedNumbers.has(nextNumber)) nextNumber++;

    const tableName = t('games.defaultRoomName', { number: nextNumber });
    const createdId = model.createRoom(tableName, 'seat1');
    if (createdId) {
      navigateToRoom(createdId);
    }
  };

  const quickJoinRoom = (room: BoardGameRoomState<TGame>, preferred?: 'seat1' | 'seat2' | 'spectator') => {
    const actor = model.localActor;
    if (preferred) {
      model.joinRole(room.id, preferred);
    } else if (room.players.seat1 === actor || room.players.seat2 === actor || room.spectators.includes(actor)) {
      // Keep current seat or spectator role
    } else if (!room.players.seat1) {
      model.joinRole(room.id, 'seat1');
    } else if (!room.players.seat2) {
      model.joinRole(room.id, 'seat2');
    } else {
      model.joinRole(room.id, 'spectator');
    }
    navigateToRoom(room.id);
  };

  return (
    <div className={`cozy-game-root ${activeRoom ? 'is-match' : 'is-lobby'} kind-${kind}`}>
      <div className="cozy-garden-scenery" aria-hidden="true">
        <span className="cozy-grass-vignette" />
        <span className="cozy-sunbeam beam-1" />
        <span className="cozy-sunbeam beam-2" />
      </div>

      <ContentTransition value={screenKey} className="content-transition-fill cozy-screen-transition">
        {(currentScreen) => {
          const isRoomView = currentScreen.startsWith('room:');
          const roomObj = isRoomView ? model.getRoom(currentScreen.slice(5)) : undefined;

          if (isRoomView && roomObj && children) {
            const roomSpectators = roomObj.spectators
              .map((id) => resolveActor(id, model.localActor))
              .filter((item): item is NonNullable<typeof item> => Boolean(item));

            return (
              <div className="cozy-screen-inner">
                <header className="cozy-room-topbar">
                  <div className="cozy-room-topbar-left">
                    <button
                      type="button"
                      className="cozy-wood-topbar-btn"
                      onClick={() => navigateToRoom(null)}
                    >
                      <ArrowLeft size={14} />
                      <span>{t('games.backToLobbies')}</span>
                    </button>
                    <div className="cozy-room-title-plaque">
                      <span className="cozy-plaque-rivet" aria-hidden="true" />
                      <strong>{roomObj.name}</strong>
                      <span className="cozy-plaque-rivet" aria-hidden="true" />
                    </div>
                  </div>

                  <div className="cozy-header-spectators" aria-label={t('games.spectators')}>
                    <span className="cozy-header-spectators-label">
                      <Eye size={13} aria-hidden="true" />
                      <span>{t('games.spectators')}</span>
                    </span>
                    <div className="cozy-header-spectators-list">
                      {roomSpectators.length === 0 ? (
                        <span className="cozy-header-spectators-empty">—</span>
                      ) : (
                        roomSpectators.map((spec) => (
                          <Tooltip key={spec.id} content={spec.name} placement="bottom">
                            <ProfileAvatar
                              peerId={spec.id}
                              name={spec.name}
                              color={spec.color}
                              isLocal={spec.isLocal}
                              tabIndex={0}
                              className="cozy-header-spectator-avatar"
                            />
                          </Tooltip>
                        ))
                      )}
                    </div>
                  </div>
                </header>

                <div className="cozy-room-stage">{children(roomObj)}</div>
                {renderRoomOverlay?.(roomObj)}
              </div>
            );
          }

          return (
            <div className="cozy-lobby-container">
              <header className="cozy-wood-signboard">
                <div className="cozy-signboard-nail nail-tl" aria-hidden="true" />
                <div className="cozy-signboard-nail nail-tr" aria-hidden="true" />
                <div className="cozy-signboard-nail nail-bl" aria-hidden="true" />
                <div className="cozy-signboard-nail nail-br" aria-hidden="true" />

                <div className="cozy-signboard-identity">
                  <div className="cozy-signboard-crest" aria-hidden="true">
                    <GameKindCrest kind={kind} />
                  </div>
                  <div className="cozy-lobby-heading">
                    <h2>{title}</h2>
                    <p>{subtitle}</p>
                  </div>
                </div>

                <button type="button" className="cozy-wood-cta-btn" onClick={createTableImmediately}>
                  <Plus size={16} strokeWidth={2.4} />
                  <span>{t('games.createRoom')}</span>
                </button>
              </header>

              {rooms.length === 0 ? (
                <div className="cozy-lobby-empty">
                  <div className="cozy-empty-board-illustration" aria-hidden="true">
                    <div className="cozy-mini-checkerboard">
                      {Array.from({ length: 16 }).map((_, idx) => (
                        <span key={idx} className={(Math.floor(idx / 4) + (idx % 4)) % 2 === 1 ? 'dark' : 'light'} />
                      ))}
                    </div>
                    <div className="cozy-empty-crest-overlay">
                      <GameKindCrest kind={kind} />
                    </div>
                  </div>
                  <h3>{t('games.noRoomsTitle')}</h3>
                  <p>{t('games.noRoomsDescription')}</p>
                  <button type="button" className="cozy-wood-cta-btn" onClick={createTableImmediately}>
                    <Plus size={16} strokeWidth={2.4} />
                    <span>{t('games.createFirstRoom')}</span>
                  </button>
                </div>
              ) : (
                <div className="cozy-lobby-grid">
                  {rooms.map((room) => {
                    const p1 = resolveActor(room.players.seat1, model.localActor);
                    const p2 = resolveActor(room.players.seat2, model.localActor);
                    const spectators = room.spectators
                      .map((id) => resolveActor(id, model.localActor))
                      .filter((item): item is NonNullable<typeof item> => Boolean(item));
                    const canDelete =
                      room.createdBy === model.localActor ||
                      (!room.players.seat1 && !room.players.seat2 && room.spectators.length === 0);

                    return (
                      <article key={room.id} className="cozy-table-card">
                        <div className="cozy-table-card-stud stud-l" aria-hidden="true" />
                        <div className="cozy-table-card-stud stud-r" aria-hidden="true" />

                        <div className="cozy-lobby-card-top">
                          <div className="cozy-lobby-card-titles">
                            <h3>{room.name}</h3>
                            <span className="cozy-lobby-card-status">{describeRoomStatus(room)}</span>
                          </div>
                          {renderRoomMiniPreview && (
                            <div className="cozy-lobby-mini-preview" aria-hidden="true">
                              {renderRoomMiniPreview(room)}
                            </div>
                          )}
                          {canDelete && (
                            <TooltipButton
                              tooltip={t('games.deleteRoom')}
                              aria-label={t('games.deleteRoom')}
                              className="cozy-icon-btn danger"
                              onClick={() => setDeletingRoom(room)}
                            >
                              <Trash2 size={14} />
                            </TooltipButton>
                          )}
                        </div>

                        <div className="cozy-lobby-seats">
                          <div className={`cozy-seat-slot is-seat-1 ${p1 ? 'occupied' : 'empty'}`}>
                            <span className="cozy-seat-badge seat-1">
                              <span className={`cozy-seat-orb ${kind === 'tictactoe' ? 'tone-x' : 'tone-light'}`} aria-hidden="true" />
                              <span>{seat1Label}</span>
                            </span>
                            {p1 ? (
                              <div className="cozy-seat-player">
                                <ProfileAvatar
                                  peerId={p1.id}
                                  name={p1.name}
                                  color={p1.color}
                                  isLocal={p1.isLocal}
                                  className="cozy-seat-avatar"
                                />
                                <strong>{p1.name}</strong>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="cozy-seat-play-btn"
                                onClick={() => quickJoinRoom(room, 'seat1')}
                              >
                                <Play size={12} />
                                <span>{t('games.play')}</span>
                              </button>
                            )}
                          </div>

                          <div className={`cozy-seat-slot is-seat-2 ${p2 ? 'occupied' : 'empty'}`}>
                            <span className="cozy-seat-badge seat-2">
                              <span className={`cozy-seat-orb ${kind === 'tictactoe' ? 'tone-o' : 'tone-dark'}`} aria-hidden="true" />
                              <span>{seat2Label}</span>
                            </span>
                            {p2 ? (
                              <div className="cozy-seat-player">
                                <ProfileAvatar
                                  peerId={p2.id}
                                  name={p2.name}
                                  color={p2.color}
                                  isLocal={p2.isLocal}
                                  className="cozy-seat-avatar"
                                />
                                <strong>{p2.name}</strong>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="cozy-seat-play-btn"
                                onClick={() => quickJoinRoom(room, 'seat2')}
                              >
                                <Play size={12} />
                                <span>{t('games.play')}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="cozy-lobby-card-footer">
                          <div className="cozy-lobby-spectators">
                            <Eye size={13} />
                            <span>{t('games.spectatorsCount', { count: spectators.length })}</span>
                            {spectators.slice(0, 4).map((spec) => (
                              <Tooltip key={spec.id} content={spec.name}>
                                <ProfileAvatar
                                  peerId={spec.id}
                                  name={spec.name}
                                  color={spec.color}
                                  isLocal={spec.isLocal}
                                  className="cozy-mini-avatar"
                                />
                              </Tooltip>
                            ))}
                          </div>

                          <div className="cozy-lobby-actions">
                            <button
                              type="button"
                              className="cozy-wood-ghost-btn"
                              onClick={() => quickJoinRoom(room, 'spectator')}
                            >
                              <Eye size={14} />
                              <span>{t('games.watch')}</span>
                            </button>
                            <button
                              type="button"
                              className="cozy-wood-join-btn"
                              onClick={() => quickJoinRoom(room)}
                            >
                              {!p1 || !p2 || p1.isLocal || p2.isLocal ? <UserCheck size={14} /> : <Users size={14} />}
                              <span>{!p1 || !p2 || p1.isLocal || p2.isLocal ? t('games.play') : t('games.enterRoom')}</span>
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          );
        }}
      </ContentTransition>

      {deletingRoom && (
        <ModalDialog
          title={t('games.deleteRoom')}
          onClose={() => setDeletingRoom(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                {t('tunnels.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  model.deleteRoom(deletingRoom.id);
                  setDeletingRoom(null);
                }}
              >
                {t('games.deleteRoom')}
              </button>
            </>
          )}
        >
          <p>{t('games.confirmDeleteRoom', { name: deletingRoom.name })}</p>
        </ModalDialog>
      )}
    </div>
  );
}

export function BoardUndoConsentNotification<TGame>({
  room,
  model,
  undoRequest,
  isPlaying,
  onRespond,
}: {
  room: BoardGameRoomState<TGame>;
  model: BoardGameLobbyModel<TGame>;
  undoRequest: BoardUndoRequest | null | undefined;
  isPlaying: boolean;
  onRespond: (accept: boolean) => void;
}) {
  useLocale();
  const resolveActor = useBoardGamePlayers();
  const myColor =
    room.players.seat1 === model.localActor
      ? 'w'
      : room.players.seat2 === model.localActor
        ? 'b'
        : null;
  const isForMe = Boolean(isPlaying && myColor && undoRequest && undoRequest.requester !== myColor);
  const requesterId =
    undoRequest?.requester === 'w'
      ? room.players.seat1
      : undoRequest?.requester === 'b'
        ? room.players.seat2
        : null;
  const requester = resolveActor(requesterId, model.localActor);
  const activeKey =
    isForMe && undoRequest
      ? `${room.id}:${undoRequest.moveCount}:${undoRequest.requester}`
      : null;
  const presence = useDropdownPresence(activeKey);
  const lastNameRef = useRef('');
  if (isForMe) {
    lastNameRef.current = requester?.name || t('games.opponent');
  }

  if (!presence.value) return null;

  const requesterName = lastNameRef.current || t('games.opponent');

  return (
    <div
      className={`cozy-undo-toast ${presence.closing ? 'is-closing' : ''}`}
      role="status"
      aria-live="polite"
      aria-label={t('games.undoRequestTitle')}
      inert={presence.closing}
      aria-hidden={presence.closing || undefined}
    >
      <div className="cozy-undo-toast-body">
        <span className="cozy-undo-toast-icon" aria-hidden="true">
          <Undo2 size={15} />
        </span>
        <div className="cozy-undo-toast-copy">
          <strong>{t('games.undoRequestTitle')}</strong>
          <span>{t('games.undoRequestPrompt', { name: requesterName })}</span>
        </div>
      </div>
      <div className="cozy-undo-toast-actions">
        <button
          type="button"
          disabled={presence.closing}
          className="cozy-wood-btn is-primary"
          onClick={() => onRespond(true)}
        >
          <Check size={13} aria-hidden="true" />
          <span>{t('games.accept')}</span>
        </button>
        <button
          type="button"
          disabled={presence.closing}
          className="cozy-wood-btn is-danger"
          onClick={() => onRespond(false)}
        >
          <X size={13} aria-hidden="true" />
          <span>{t('games.decline')}</span>
        </button>
      </div>
    </div>
  );
}

export type CozyStatusTone = 'victory' | 'warning' | 'highlight' | 'turn' | 'waiting';

export function CozyRoomSidePanel<TGame>({
  room,
  model,
  seat1Label,
  seat2Label,
  seat1Score,
  seat2Score,
  drawsScore,
  turnSide,
  statusText,
  statusTone = 'waiting',
  seat1OrbTone = 'light',
  seat2OrbTone = 'dark',
  seat1ClockMs,
  seat2ClockMs,
  isClockRunning = false,
  timeLimitMs,
  canConfigureTimeLimit = false,
  onChangeTimeLimit,
  undoState,
  onNewMatch,
  onResetScores,
  onSwapSeats,
  onResign,
  canResign,
  extraContent,
}: {
  room: BoardGameRoomState<TGame>;
  model: BoardGameLobbyModel<TGame>;
  seat1Label: string;
  seat2Label: string;
  seat1Score: number;
  seat2Score: number;
  drawsScore: number;
  turnSide: 'seat1' | 'seat2' | null;
  statusText: string;
  statusTone?: CozyStatusTone;
  seat1OrbTone?: 'light' | 'x';
  seat2OrbTone?: 'dark' | 'o';
  seat1ClockMs?: number | null;
  seat2ClockMs?: number | null;
  isClockRunning?: boolean;
  timeLimitMs?: number | null;
  canConfigureTimeLimit?: boolean;
  onChangeTimeLimit?: (limitMs: number | null) => void;
  undoState?: {
    canRequest: boolean;
    isPending: boolean;
    onRequest: () => void;
  };
  onNewMatch: () => void;
  onResetScores?: () => void;
  onSwapSeats?: () => void;
  onResign?: () => void;
  canResign?: boolean;
  extraContent?: React.ReactNode;
}) {
  useLocale();
  const resolveActor = useBoardGamePlayers();
  const [confirmAction, setConfirmAction] = useState<'newMatch' | 'resetScores' | 'resign' | null>(null);

  const p1 = resolveActor(room.players.seat1, model.localActor);
  const p2 = resolveActor(room.players.seat2, model.localActor);

  const isPlayerOrOwner =
    room.players.seat1 === model.localActor ||
    room.players.seat2 === model.localActor ||
    room.createdBy === model.localActor ||
    (!room.players.seat1 && !room.players.seat2);

  const isGameOngoing = turnSide !== null;

  const selectedMinutes =
    timeLimitMs && timeLimitMs > 0 ? Math.round(timeLimitMs / 60_000) : 0;
  const timeLimitOptions: SelectOption[] = TIME_LIMIT_OPTIONS_MINUTES.map((minutes) => ({
    value: String(minutes),
    label: minutes === 0 ? t('games.timeNoLimit') : t('games.timeMinutes', { count: minutes }),
  }));

  const StatusIcon =
    statusTone === 'victory'
      ? Trophy
      : statusTone === 'warning'
        ? ShieldAlert
        : statusTone === 'highlight'
          ? Sparkles
          : Clock;

  const renderSeatCard = (
    seat: 'seat1' | 'seat2',
    label: string,
    orbTone: 'light' | 'dark' | 'x' | 'o',
    player: ReturnType<typeof resolveActor>,
    score: number,
    clockMs: number | null | undefined,
  ) => {
    const isTurn = turnSide === seat;
    const clockActive = isTurn && isClockRunning;
    const clockExpired = clockMs !== null && clockMs !== undefined && clockMs <= 0;
    const clockCritical = clockMs !== null && clockMs !== undefined && clockMs > 0 && clockMs <= 10_000;
    const clockLow = clockMs !== null && clockMs !== undefined && clockMs > 10_000 && clockMs <= 30_000;

    const seatSublabel = isTurn
      ? player?.isLocal
        ? t('games.currentTurn')
        : t('games.turnActive')
      : player
        ? t('games.waitingTurn')
        : t('games.openSeat');

    return (
      <div className={`cozy-seat-card is-${seat} ${isTurn ? 'is-turn' : ''} ${player ? 'is-occupied' : 'is-open'}`}>
        <div className="cozy-seat-card-header">
          <div className="cozy-seat-card-side">
            <span className={`cozy-seat-orb tone-${orbTone}`} aria-hidden="true" />
            <span className="cozy-seat-side-name">{label}</span>
          </div>
          <div className="cozy-seat-header-badges">
            {clockMs !== null && clockMs !== undefined && (
              <span
                className={`cozy-clock-pill ${clockActive ? 'is-running' : ''} ${
                  clockExpired ? 'is-expired' : clockCritical ? 'is-critical' : clockLow ? 'is-low' : ''
                }`}
                aria-label={`${label}: ${formatBoardClockTime(clockMs)}`}
              >
                <Clock size={11} aria-hidden="true" />
                <span>{formatBoardClockTime(clockMs)}</span>
              </span>
            )}
            <span className="cozy-score-pill">{score}</span>
          </div>
        </div>

        <div className="cozy-seat-card-body">
          {player ? (
            <div className="cozy-seat-occupied-row">
              <div className="cozy-seat-player">
                <ProfileAvatar
                  peerId={player.id}
                  name={player.name}
                  color={player.color}
                  isLocal={player.isLocal}
                  className="cozy-seat-avatar"
                />
                <strong>{player.name}</strong>
              </div>
              <span className={`cozy-seat-status-tag ${isTurn ? 'is-active' : ''}`}>{seatSublabel}</span>
            </div>
          ) : (
            <div className="cozy-seat-open-row">
              {room.lockedBy ? (
                <span className="cozy-seat-open-label is-locked">
                  <LockKeyhole size={11} aria-hidden="true" />
                  {t('games.roomLocked')}
                </span>
              ) : (
                <>
                  <span className="cozy-seat-open-label">{t('games.openSeat')}</span>
                  <button
                    type="button"
                    className="cozy-wood-seat-btn"
                    onClick={() => model.joinRole(room.id, seat)}
                  >
                    <Play size={11} />
                    <span>{t('games.play')}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside className="cozy-side-panel">
      {/* Unified Fixed-Height Match Status Plaque */}
      <div className={`cozy-status-plaque tone-${statusTone}`} role="status">
        <span className="cozy-status-plaque-icon" aria-hidden="true">
          <StatusIcon size={16} />
        </span>
        <span className="cozy-status-plaque-text">{statusText}</span>
      </div>

      {/* Distinct Highlighted Seat Cards */}
      <div className="cozy-seats-stack">
        {renderSeatCard('seat1', seat1Label, seat1OrbTone, p1, seat1Score, seat1ClockMs)}
        {renderSeatCard('seat2', seat2Label, seat2OrbTone, p2, seat2Score, seat2ClockMs)}
        <div className="cozy-draws-bar">
          <span>{t('games.draws')}</span>
          <strong>{drawsScore}</strong>
        </div>
      </div>

      {onChangeTimeLimit && (
        <div className="cozy-panel-card cozy-time-control-card">
          <div className="cozy-time-control-row">
            <span className="cozy-card-subtitle">
              <Clock size={12} aria-hidden="true" />
              <span>{t('games.timePerPlayer')}</span>
            </span>
            <Select
              value={String(selectedMinutes)}
              options={timeLimitOptions}
              disabled={!isPlayerOrOwner || !canConfigureTimeLimit}
              aria-label={t('games.timePerPlayer')}
              className="cozy-time-select"
              onValueChange={(value) => {
                const minutes = Number(value);
                onChangeTimeLimit(minutes > 0 ? minutes * 60_000 : null);
              }}
            />
          </div>
        </div>
      )}

      {extraContent}

      {/* Handcrafted Wooden Control Deck */}
      {isPlayerOrOwner && (
        <div className="cozy-panel-card cozy-control-deck">
          <button
            type="button"
            className="cozy-wood-btn is-primary is-full"
            onClick={() => (isGameOngoing ? setConfirmAction('newMatch') : onNewMatch())}
          >
            <RotateCcw size={14} />
            <span>{t('games.newMatch')}</span>
          </button>

          {undoState && (
            <button
              type="button"
              className="cozy-wood-btn is-secondary is-full"
              disabled={!undoState.canRequest}
              onClick={undoState.onRequest}
            >
              <Undo2 size={14} />
              <span>{undoState.isPending ? t('games.undoPending') : t('games.undoMove')}</span>
            </button>
          )}

          <div className="cozy-control-deck-row">
            {onSwapSeats && (
              <TooltipButton
                tooltip={t('games.swapSides')}
                aria-label={t('games.swapSides')}
                className="cozy-wood-btn is-secondary"
                onClick={onSwapSeats}
              >
                <ArrowLeftRight size={14} />
                <span>{t('games.swapSides')}</span>
              </TooltipButton>
            )}
            {onResetScores && (
              <TooltipButton
                tooltip={t('games.resetScores')}
                aria-label={t('games.resetScores')}
                className="cozy-wood-btn is-secondary"
                onClick={() => setConfirmAction('resetScores')}
              >
                <Eraser size={14} />
                <span>{t('games.resetScores')}</span>
              </TooltipButton>
            )}
          </div>

          {canResign && onResign && (
            <button
              type="button"
              className="cozy-wood-btn is-danger is-full"
              onClick={() => setConfirmAction('resign')}
            >
              <Flag size={13} />
              <span>{t('games.resign')}</span>
            </button>
          )}
        </div>
      )}

      {confirmAction && (
        <ModalDialog
          title={
            confirmAction === 'resign'
              ? t('games.resign')
              : confirmAction === 'resetScores'
                ? t('games.resetScores')
                : t('games.newMatch')
          }
          onClose={() => setConfirmAction(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                {t('tunnels.cancel')}
              </button>
              <button
                type="button"
                className={confirmAction === 'resign' ? 'btn btn-danger' : 'btn btn-primary'}
                onClick={() => {
                  const action = confirmAction;
                  setConfirmAction(null);
                  if (action === 'resign') onResign?.();
                  else if (action === 'resetScores') onResetScores?.();
                  else onNewMatch();
                }}
              >
                {confirmAction === 'resign'
                  ? t('games.resign')
                  : confirmAction === 'resetScores'
                    ? t('games.resetScores')
                    : t('games.newMatch')}
              </button>
            </>
          )}
        >
          <p>
            {confirmAction === 'resign'
              ? t('games.confirmResign')
              : confirmAction === 'resetScores'
                ? t('games.confirmResetScores')
                : t('games.confirmNewMatch')}
          </p>
        </ModalDialog>
      )}
    </aside>
  );
}
