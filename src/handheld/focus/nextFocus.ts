export type Dir = 'up' | 'down' | 'left' | 'right';
export interface Rect { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

/** Sideways distance counts this much more than distance along the way. */
const OFF_AXIS_WEIGHT = 3;
/** Breaks ties between targets in the same row or column. */
const CENTER_WEIGHT = 0.1;
/** More than any distance on a screen. */
const OTHER_ROW = 1e6;

/** `rect` seen as if `dir` were always "right": near/far along the way, lo/hi across it. */
function along(rect: Rect, dir: Dir): { near: number; far: number; lo: number; hi: number } {
  switch (dir) {
    case 'right': return { near: rect.left, far: rect.right, lo: rect.top, hi: rect.bottom };
    case 'left': return { near: -rect.right, far: -rect.left, lo: rect.top, hi: rect.bottom };
    case 'down': return { near: rect.top, far: rect.bottom, lo: rect.left, hi: rect.right };
    case 'up': return { near: -rect.bottom, far: -rect.top, lo: rect.left, hi: rect.right };
  }
}

/** Index of the candidate to focus when moving `dir` from `from`, or -1 at the edge. */
export function nextFocus(from: Rect, candidates: Rect[], dir: Dir): number {
  const start = along(from, dir);
  const sideways = dir === 'left' || dir === 'right';
  let best = -1;
  let bestScore = Infinity;
  candidates.forEach((candidate, index) => {
    const to = along(candidate, dir);
    // Comparing centers lets focus enter and leave a target that sits inside another one.
    if (to.near + to.far <= start.near + start.far) return;
    const overlaps = to.lo < start.hi && start.lo < to.hi;
    // Side by side is not "further along": a slightly lower neighbour must not catch a "down".
    if (!overlaps && to.near < start.far - (start.far - start.near) / 2) return;
    const ahead = Math.max(0, to.near - start.far);
    const aside = Math.max(0, to.lo - start.hi, start.lo - to.hi);
    const offCenter = Math.abs((to.lo + to.hi) - (start.lo + start.hi)) / 2;
    // Left and right stay in the row while it goes on: the button at the far end of a footer has no other way to it.
    const row = sideways && !overlaps ? OTHER_ROW : 0;
    const score = ahead + aside * OFF_AXIS_WEIGHT + offCenter * CENTER_WEIGHT + row;
    if (score < bestScore) {
      best = index;
      bestScore = score;
    }
  });
  return best;
}
