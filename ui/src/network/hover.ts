export type Side = 'top' | 'right' | 'bottom' | 'left';
interface Rect { x: number; y: number; w: number; h: number }

/**
 * Where a hover card goes around a node, all in view coordinates: on the side with the most room among those it fits on
 * whole; when none fits, on the side that fits most of it. The result is kept inside the view (`margin` from its edges).
 */
export function placeCard(node: Rect, card: { w: number; h: number }, view: { w: number; h: number }, gap = 12, margin = 8): { left: number; top: number; side: Side } {
  const room: Record<Side, number> = {
    right: view.w - margin - (node.x + node.w + gap),
    left: node.x - gap - margin,
    bottom: view.h - margin - (node.y + node.h + gap),
    top: node.y - gap - margin,
  };
  const need: Record<Side, number> = { right: card.w, left: card.w, bottom: card.h, top: card.h };
  const sides = Object.keys(room) as Side[];
  const fitting = sides.filter(s => room[s] >= need[s]);
  const side = fitting.length
    ? fitting.reduce((a, b) => (room[b] > room[a] ? b : a))
    : sides.reduce((a, b) => (room[b] / need[b] > room[a] / need[a] ? b : a));
  let left = side === 'right' ? node.x + node.w + gap : side === 'left' ? node.x - gap - card.w : node.x + node.w / 2 - card.w / 2;
  let top = side === 'bottom' ? node.y + node.h + gap : side === 'top' ? node.y - gap - card.h : node.y;
  const clamp = (v: number, size: number, max: number) => Math.max(margin, Math.min(v, max - margin - size));
  left = clamp(left, card.w, view.w);
  top = clamp(top, card.h, view.h);
  return { left, top, side };
}
