import type { BoardPoint } from './whiteboard_scene';

/** The eyedropper magnifier: a 9x9 pixel grid around the cursor and the picked color, flipped near edges. */
export function WhiteboardEyedropperLoupe({
  screen,
  patch,
  stageWidth,
}: {
  screen: BoardPoint;
  patch: { grid: string[]; centerHex: string };
  stageWidth: number;
}) {
  const flipX = screen.x + 128 > stageWidth;
  const flipY = screen.y - 122 < 12;
  return (
    <div
      className="whiteboard-eyedropper-loupe"
      style={{
        left: flipX ? screen.x - 114 : screen.x + 18,
        top: flipY ? screen.y + 18 : screen.y - 114,
      }}
    >
      <div className="whiteboard-eyedropper-loupe-ring" style={{ borderColor: patch.centerHex }}>
        <div className="whiteboard-eyedropper-loupe-grid">
          {patch.grid.map((cellColor, idx) => (
            <span
              key={idx}
              className={`whiteboard-eyedropper-loupe-cell ${idx === 40 ? 'is-center' : ''}`}
              style={cellColor !== 'transparent' ? { backgroundColor: cellColor } : undefined}
            />
          ))}
        </div>
      </div>
      <span className="whiteboard-eyedropper-loupe-badge">
        <i style={{ backgroundColor: patch.centerHex }} />
        {patch.centerHex.toUpperCase()}
      </span>
    </div>
  );
}
