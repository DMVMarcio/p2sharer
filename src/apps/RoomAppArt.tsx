import type { ReactNode } from 'react';

/** Decorative scenes drawn over each app's backdrop. Shapes use white so every backdrop colour works. */
const SCENES: Record<string, ReactNode> = {
  notepad: (
    <>
      <g transform="rotate(9 318 130)">
        <rect x="238" y="28" width="152" height="196" rx="10" opacity=".14" />
      </g>
      <g transform="rotate(-5 306 130)">
        <rect x="230" y="36" width="152" height="196" rx="10" opacity=".26" />
        <g stroke="#fff" strokeWidth="6" strokeLinecap="round" opacity=".5">
          <path d="M252 70h74M252 96h108M252 118h96M252 140h108M252 162h62" />
        </g>
      </g>
      <g transform="rotate(38 366 168)" opacity=".75">
        <path d="M358 92h18v86l-9 20-9-20z" />
        <path d="M358 92h18v14h-18z" opacity=".6" />
      </g>
    </>
  ),
  youtube: (
    <>
      <g opacity=".13">
        <rect x="212" y="20" width="104" height="60" rx="10" />
        <rect x="326" y="20" width="104" height="60" rx="10" />
        <rect x="212" y="152" width="104" height="60" rx="10" />
        <rect x="326" y="152" width="104" height="60" rx="10" />
      </g>
      <rect x="232" y="58" width="146" height="102" rx="26" opacity=".24" />
      <path d="M288 84v50l42-25z" opacity=".85" />
      <g opacity=".4">
        <rect x="232" y="176" width="146" height="5" rx="2.5" opacity=".5" />
        <rect x="232" y="176" width="64" height="5" rx="2.5" />
        <circle cx="296" cy="178.500" r="7" />
      </g>
    </>
  ),
  twitch: (
    <>
      <path d="M236 40h130v84l-30 30h-32l-24 24v-24h-44z" opacity=".22" />
      <g opacity=".8">
        <rect x="286" y="72" width="12" height="36" rx="2" />
        <rect x="320" y="72" width="12" height="36" rx="2" />
      </g>
      <g opacity=".16">
        <path d="M356 136h60v42h-18l-14 14v-14h-28z" />
        <rect x="196" y="22" width="24" height="24" />
        <rect x="208" y="186" width="46" height="10" />
        <rect x="376" y="28" width="34" height="10" />
      </g>
    </>
  ),
  tunnels: (
    <>
      <g fill="none" stroke="#fff" strokeWidth="3" opacity=".32">
        <path d="M232 168C252 92 292 72 318 72s62 20 84 92" />
        <path d="M232 168c40-38 130-42 170-4" strokeDasharray="4 11" strokeLinecap="round" />
        <path d="M318 72v96" strokeDasharray="4 11" strokeLinecap="round" />
      </g>
      <g opacity=".16">
        <circle cx="232" cy="168" r="34" />
        <circle cx="318" cy="72" r="42" />
        <circle cx="402" cy="164" r="34" />
      </g>
      <g opacity=".8">
        <circle cx="232" cy="168" r="13" />
        <circle cx="318" cy="72" r="17" />
        <circle cx="402" cy="164" r="13" />
      </g>
    </>
  ),
  browser: (
    <>
      <g transform="rotate(-4 320 120)">
        <rect x="212" y="42" width="206" height="158" rx="14" opacity=".18" />
        <path d="M226 42h178a14 14 0 0 1 14 14v22H212V56a14 14 0 0 1 14-14z" opacity=".26" />
        <g opacity=".75">
          <circle cx="229" cy="60" r="5" />
          <circle cx="245" cy="60" r="5" />
          <circle cx="261" cy="60" r="5" />
        </g>
        <rect x="280" y="53" width="120" height="14" rx="7" opacity=".4" />
        <g fill="none" stroke="#fff" strokeWidth="4" opacity=".6">
          <circle cx="315" cy="139" r="42" />
          <ellipse cx="315" cy="139" rx="18" ry="42" />
          <path d="M273 139h84M280 118h70M280 160h70" />
        </g>
      </g>
    </>
  ),
  whiteboard: (
    <>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M214 168c30-92 58-92 66-40s30 50 48 2 40-66 78-30" stroke="#ffd166" strokeWidth="12" opacity=".8" />
        <path d="M224 198c48-16 104-18 168-6" stroke="#ef6f8e" strokeWidth="9" opacity=".75" />
        <circle cx="360" cy="62" r="26" stroke="#7be0d0" strokeWidth="8" opacity=".85" />
        <path d="M232 40l22 38h-44z" stroke="#fff" strokeWidth="7" opacity=".6" />
      </g>
      <g opacity=".14">
        <circle cx="300" cy="120" r="104" />
      </g>
    </>
  ),
};

const CHECKER_CELLS = Array.from({ length: 48 }, (_, index) => ({ x: index % 8, y: Math.floor(index / 8) })).filter(
  ({ x, y }) => (x + y) % 2,
);
const CHECKERED_TABLE = (
  <>
    <g transform="matrix(1 0 -.55 1 250 92)" opacity=".13">
      {CHECKER_CELLS.map(({ x, y }) => (
        <rect key={`${x}:${y}`} x={x * 30} y={y * 24} width="30" height="24" />
      ))}
    </g>
    <g fill="#b7e08e" opacity=".3">
      <path d="M372 18c24-18 50-10 58 8-20 14-44 12-58-8z" />
      <path d="M352 40c8-28 34-38 52-28-4 24-26 36-52 28z" opacity=".7" />
      <path d="M-6 214c18-26 46-26 60-10-14 22-42 26-60 10z" opacity=".7" />
    </g>
  </>
);
const FALLBACK = (
  <g fill="none" stroke="#fff" opacity=".2">
    <circle cx="340" cy="70" r="60" strokeWidth="22" />
    <circle cx="340" cy="70" r="110" strokeWidth="18" opacity=".6" />
  </g>
);

export function RoomAppArt({ kind }: { kind: string }) {
  const scene = ['chess', 'checkers', 'tictactoe'].includes(kind) ? CHECKERED_TABLE : (SCENES[kind] ?? FALLBACK);
  return (
    <svg
      className="room-app-art"
      viewBox="0 0 400 225"
      preserveAspectRatio="xMaxYMid slice"
      fill="#fff"
      aria-hidden="true"
    >
      {scene}
    </svg>
  );
}
