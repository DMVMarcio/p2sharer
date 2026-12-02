import { WhiteboardLayerArt } from './WhiteboardLayerArt';
import { DEFAULT_BOARD_LAYER, type BoardLayer, type BoardShape } from './whiteboard_scene';
import type { WhiteboardModel } from './whiteboard_model';

/**
 * The SVG rendering of visible layers used when the WebGL/2D studio engine is not active:
 * each layer with its shapes, remote drafts, the local draft, live move/resize previews,
 * opacity, blend mode and clipping to the base layer below.
 */
export function WhiteboardSvgLayers({
  model,
  actor,
  draft,
  moving,
  resizing,
  clipId,
  imageHref,
  boardWidth,
  boardHeight,
}: {
  model: WhiteboardModel;
  actor: string;
  draft: BoardShape | null;
  moving: BoardLayer | null;
  resizing: { id: string; layer: BoardLayer; shapes: BoardShape[] } | null;
  clipId: string;
  imageHref(hash: string): string | undefined;
  boardWidth: number;
  boardHeight: number;
}) {
  const visibleLayers = model.layers.filter((l) => !l.hidden);
  let currentBaseLayerId: string | null = null;
  let currentBaseView: BoardLayer | null = null;
  let currentBaseShapes: BoardShape[] = [];
  return visibleLayers.map((layer, idx) => {
    const layerView = resizing?.id === layer.id ? resizing.layer : moving?.id === layer.id ? moving : layer;
    const shapes =
      resizing?.id === layer.id
        ? resizing.shapes
        : model.shapes.filter((s) => (s.layerId ?? DEFAULT_BOARD_LAYER) === layer.id);
    const drafts = [...model.cursors]
      .filter(
        ([id, c]) =>
          id !== actor &&
          c.draft &&
          (c.draft.layerId ?? DEFAULT_BOARD_LAYER) === layer.id &&
          !shapes.some((s) => s.id === c.draft!.id),
      )
      .map(([, c]) => c.draft!);
    const allShapes = [...shapes, ...drafts, ...(draft?.layerId === layer.id ? [draft] : [])];
    const layerOpacity = (layerView.opacity ?? 100) / 100;
    const isClipped = Boolean(layerView.clipping) && currentBaseLayerId !== null && currentBaseView !== null;
    if (!layerView.clipping) {
      currentBaseLayerId = layer.id;
      currentBaseView = layerView;
      currentBaseShapes = allShapes;
    }
    const needsClipDef = !layerView.clipping && visibleLayers.slice(idx + 1).some((next) => next.clipping);
    const clipMaskId = isClipped ? `${clipId}-layerclip-${currentBaseLayerId}` : undefined;
    return (
      <g key={layer.id}>
        {needsClipDef && (
          <defs>
            <mask
              id={`${clipId}-layerclip-${layer.id}`}
              maskUnits="userSpaceOnUse"
              x={-16000}
              y={-10000}
              width={48000}
              height={30000}
              style={{ maskType: 'alpha' }}
            >
              <g transform={`translate(${layerView.x} ${layerView.y})`}>
                <WhiteboardLayerArt
                  shapes={currentBaseShapes}
                  imageHref={imageHref}
                  canvasWidth={boardWidth}
                  canvasHeight={boardHeight}
                />
              </g>
            </mask>
          </defs>
        )}
        <g
          data-board-layer={layer.id}
          mask={clipMaskId ? `url(#${clipMaskId})` : undefined}
          transform={`translate(${layerView.x} ${layerView.y})`}
          opacity={layerOpacity < 1 ? layerOpacity : undefined}
          style={
            layerView.blendMode && layerView.blendMode !== 'normal' ? { mixBlendMode: layerView.blendMode } : undefined
          }
        >
          <WhiteboardLayerArt
            shapes={allShapes}
            imageHref={imageHref}
            canvasWidth={boardWidth}
            canvasHeight={boardHeight}
            alphaLock={Boolean(layerView.alphaLock)}
          />
        </g>
      </g>
    );
  });
}
