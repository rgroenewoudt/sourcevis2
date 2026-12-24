// Picks the spot an author hovers at: central to the dirs they touch, clear of
// the tree and of other authors. An author stays put while their spot is still
// good enough, so consecutive commits do not make them jump around.

const ANGLES = 16;              // candidate directions per ring
const RING_GROWTH = 1.25;
const EDGE_CLEARANCE = 0.5;     // edges are thin: keep a smaller distance
const OVERLAP_COST = 4;         // how far an author goes to avoid overlap
const MOVE_COST = 0.25;         // prefer spots near the current one
const STAY_REACH = 1.5;         // stay while at most this much further than the best spot
const STAY_OVERLAP = 0.15;      // extra overlap accepted while staying, in clearances

/** Much faster than Math.hypot, which matters with thousands of dirs. */
function distance(dx, dy) {
  return Math.sqrt(dx * dx + dy * dy);
}

/** Distance to the furthest point, so the number of files has no influence. */
function reachOf(x, y, points) {
  let reach = 0;
  for (const p of points) reach = Math.max(reach, distance(p.x - x, p.y - y));
  return reach;
}

function edgeDistance(x, y, dir) {
  const a = dir.parent;
  const dx = dir.x - a.x, dy = dir.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2)) : 0;
  return distance(a.x + dx * t - x, a.y + dy * t - y);
}

/** Deepest overlap with a dir, an edge or another author; stops at `limit`. */
function overlapAt(x, y, dirs, others, clearance, limit = Infinity) {
  let overlap = 0;
  for (const o of others) {
    overlap = Math.max(overlap, clearance - distance(o.targetX - x, o.targetY - y));
  }
  for (const d of dirs) {
    if (overlap >= limit) break;
    overlap = Math.max(overlap, d.radius + clearance - distance(d.x - x, d.y - y));
    if (d.parent) overlap = Math.max(overlap, clearance * EDGE_CLEARANCE - edgeDistance(x, y, d));
  }
  return overlap;
}

/**
 * @param {UserEntity} user
 * @param {Array<{x: number, y: number}>} touched dirs the author works on
 * @param {Array<DirNode>} dirs all dirs to stay clear of
 * @param {Array<UserEntity>} others visible authors to stay clear of
 * @param {number} clearance free distance around the author, in world units
 * @returns {{x: number, y: number}}
 */
export function findAuthorSpot(user, touched, dirs, others, clearance) {
  const xs = touched.map(p => p.x), ys = touched.map(p => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;

  let best = null;
  const consider = (x, y) => {
    const reach = reachOf(x, y, touched);
    const move = user.hasPosition ? distance(user.targetX - x, user.targetY - y) : 0;
    const base = reach + move * MOVE_COST;
    if (best && base >= best.cost) return;
    const limit = best ? (best.cost - base) / OVERLAP_COST : Infinity;
    const overlap = overlapAt(x, y, dirs, others, clearance, limit);
    const cost = base + overlap * OVERLAP_COST;
    if (!best || cost < best.cost) best = { x, y, cost, reach, overlap };
  };

  consider(cx, cy);
  // A spot at distance r from the center reaches about r or more, so rings
  // beyond the best cost cannot win.
  for (let r = clearance / 2; r < best.cost; r *= RING_GROWTH) {
    for (let i = 0; i < ANGLES; i++) {
      const angle = user.phase + (i / ANGLES) * Math.PI * 2;
      consider(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
    }
  }

  if (user.hasPosition) {
    const { targetX: x, targetY: y } = user;
    const maxOverlap = best.overlap + clearance * STAY_OVERLAP;
    if (reachOf(x, y, touched) <= best.reach * STAY_REACH
      && overlapAt(x, y, dirs, others, clearance) <= maxOverlap) return { x, y };
  }
  return best;
}
