import { memo } from 'react';
import type { BoardGameKind, BoardGameLobbyModel, BoardGameRoomState } from './board_game_model.ts';
import type { ChessPiece } from './chess/chess_engine.ts';
import type { CheckersPiece } from './checkers/checkers_engine.ts';
import type { TicTacToeCell } from './tictactoe/tictactoe_engine.ts';
import { ChessPieceSvg, TicTacToePieceSvg } from './BoardPieces.tsx';
import { useBoardGamePlayers } from './useBoardGamePlayers.ts';

const MAX_PREVIEWS = 3;

interface PreviewGame {
  board: readonly unknown[];
  status?: string;
  winner?: string | null;
  lastMove?: { from: number; to: number } | number | null;
}

function isPlaying(room: BoardGameRoomState<PreviewGame>): boolean {
  return !room.game.winner && (room.game.status === undefined || room.game.status === 'playing');
}

/** Matches worth showing first: the local player's, then running ones, then the most recent. */
function orderMatches(rooms: BoardGameRoomState<PreviewGame>[], actor: string): BoardGameRoomState<PreviewGame>[] {
  const rank = (room: BoardGameRoomState<PreviewGame>) =>
    (room.players.seat1 === actor || room.players.seat2 === actor ? 2 : 0) + (isPlaying(room) ? 1 : 0);
  return [...rooms].sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt);
}

function BoardPiece({ kind, cell }: { kind: BoardGameKind; cell: unknown }) {
  if (!cell) return null;
  if (kind === 'tictactoe') return <TicTacToePieceSvg side={cell as NonNullable<TicTacToeCell>} />;
  if (kind === 'chess') {
    const piece = cell as ChessPiece;
    return <ChessPieceSvg type={piece.type} color={piece.color} />;
  }
  const piece = cell as CheckersPiece;
  return <span className={`board-preview-token is-${piece.color} ${piece.king ? 'is-king' : ''}`} />;
}

const BoardPreview = memo(
  function BoardPreview({ kind, game }: { kind: BoardGameKind; game: PreviewGame; revision: number }) {
    const size = kind === 'tictactoe' ? 3 : 8;
    const last = game.lastMove;
    const moved = typeof last === 'number' ? [last] : last ? [last.from, last.to] : [];
    return (
      <div className={`board-preview kind-${kind}`}>
        {game.board.map((cell, index) => (
          <span
            key={index}
            className={`${(Math.floor(index / size) + index) % 2 ? 'is-dark' : 'is-light'} ${
              moved.includes(index) ? 'is-last-move' : ''
            }`}
          >
            <BoardPiece kind={kind} cell={cell} />
          </span>
        ))}
      </div>
    );
  },
  (previous, next) => previous.revision === next.revision && previous.kind === next.kind,
);

/** Live miniature boards of the open matches, or decorative pieces while there are none. */
export function BoardGamePreview({ model }: { model: BoardGameLobbyModel<unknown> }) {
  const resolveActor = useBoardGamePlayers();
  const kind = model.kind;
  const rooms = orderMatches(model.rooms as BoardGameRoomState<PreviewGame>[], model.localActor);
  if (!rooms.length)
    return (
      <div className={`board-preview-pieces kind-${kind}`}>
        {kind === 'chess' && (
          <>
            <ChessPieceSvg type="q" color="b" />
            <ChessPieceSvg type="n" color="w" />
            <ChessPieceSvg type="p" color="b" />
          </>
        )}
        {kind === 'checkers' && (
          <>
            <span className="board-preview-token is-b" />
            <span className="board-preview-token is-w is-king" />
            <span className="board-preview-token is-b" />
          </>
        )}
        {kind === 'tictactoe' && (
          <>
            <TicTacToePieceSvg side="X" />
            <TicTacToePieceSvg side="O" />
            <TicTacToePieceSvg side="X" />
          </>
        )}
      </div>
    );
  return (
    <div className="board-preview-list">
      {rooms.slice(0, MAX_PREVIEWS).map((room) => {
        const players = [room.players.seat1, room.players.seat2].map(
          (id) => resolveActor(id, model.localActor)?.name ?? '—',
        );
        return (
          <figure key={room.id} className={isPlaying(room) ? 'is-playing' : 'is-finished'}>
            <BoardPreview kind={kind} game={room.game} revision={room.updatedAt} />
            <figcaption>{players.join(' × ')}</figcaption>
          </figure>
        );
      })}
      {rooms.length > MAX_PREVIEWS && <span className="board-preview-more">+{rooms.length - MAX_PREVIEWS}</span>}
    </div>
  );
}
