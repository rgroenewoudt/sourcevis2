// Start positions for new directories. Once a commit is applied, the size of
// every new subtree is known, so its directories can be put on a free spot at
// the distances the layout physics aims for. Physics only has to fine-tune.

import { outwardAngle, restLength, siblingDistance } from './layout.js';

const ANGLES = 32;             // candidate directions around a parent
const BACK_ANGLE = Math.PI / 4; // half-angle kept free toward the grandparent
const DISTANCE_GROWTH = 1.12;  // step outward when no direction is free
const BRANCH_EXTRA = 0.5;       // see pullIn()

// Candidate directions relative to "outward", straight ahead first.
const DIRECTIONS = Array.from({ length: ANGLES }, (_, i) => {
  const angle = Math.ceil(i / 2) * (i % 2 ? 1 : -1) * (Math.PI * 2 / ANGLES);
  return { angle, cos: Math.cos(angle), sin: Math.sin(angle) };
});
const FORWARD = DIRECTIONS.filter(d => Math.abs(d.angle) <= Math.PI - BACK_ANGLE);

/**
 * Find a free spot for `dir` next to the `placed` siblings: the shortest
 * distance that has room, in the direction with the most room. Spots are
 * `{dir, x, y, angle, extra}` relative to the parent, with the x axis outward.
 */
function findSpot(dir, placed) {
  const directions = dir.parent.parent ? FORWARD : DIRECTIONS;
  const rest = restLength(dir);
  for (let dist = rest; ; dist *= DISTANCE_GROWTH) {
    let best = null;
    let bestRoom = 0;
    for (const { angle, cos, sin } of directions) {
      const x = cos * dist, y = sin * dist;
      let room = Infinity;
      for (const s of placed) {
        const dx = s.x - x, dy = s.y - y;
        room = Math.min(room, Math.sqrt(dx * dx + dy * dy) - siblingDistance(dir, s.dir));
        if (room <= bestRoom) break;
      }
      if (room > bestRoom) {
        best = { dir, x, y, angle, extra: dist - rest };
        bestRoom = room;
      }
    }
    if (best) return best;
  }
}

/**
 * A dir with subdirs gives up part of its extra distance. Its bounding circle
 * is mostly empty, so some overlap is fine and saves long edges.
 */
function pullIn(spot) {
  if (spot.dir.dirs.size === 0) return spot;
  const dist = Math.hypot(spot.x, spot.y);
  const extra = spot.extra * BRANCH_EXTRA;
  const k = (dist - spot.extra + extra) / dist;
  return { ...spot, x: spot.x * k, y: spot.y * k, extra };
}

/**
 * Spots for `dirs`, children of `parent`, around `existing` ones. The smallest
 * subtree gets closest to the parent; a folded dir goes on top of it.
 */
function arrange(parent, dirs, existing) {
  if (parent.isPassThrough) return Array.from(dirs, dir => ({ dir, x: 0, y: 0, angle: 0, extra: 0 }));
  const sorted = [...dirs].sort((a, b) => a.subtreeRadius - b.subtreeRadius);
  const placed = [...existing];
  for (const dir of sorted) placed.push(findSpot(dir, placed));
  return placed.slice(existing.length).map(pullIn);
}

/** Arrange a new subtree bottom-up; stores the spots of each dir's children. */
function measure(dir, spots) {
  for (const child of dir.dirs.values()) measure(child, spots);
  dir.updateRadius();
  const own = arrange(dir, dir.dirs.values(), []);
  spots.set(dir, own);
  dir.subtreeRadius = dir.radius;
  for (const s of own) {
    dir.subtreeRadius = Math.max(dir.subtreeRadius, Math.hypot(s.x, s.y) + s.dir.subtreeRadius);
  }
}

/** Turn a spot into a world position, then do the same for its children. */
function moveTo({ dir, x, y, angle, extra }, outward, spots) {
  dir.extraDist = extra;
  const cos = Math.cos(outward), sin = Math.sin(outward);
  dir.x = dir.parent.x + x * cos - y * sin;
  dir.y = dir.parent.y + x * sin + y * cos;
  for (const s of spots.get(dir)) moveTo(s, outward + angle, spots);
}

/** Position all dirs created since the last call. */
export function placeNewDirs(tree) {
  const fresh = new Set(tree.takeNewDirs());
  const byParent = new Map(); // existing parent -> its new children
  for (const dir of fresh) {
    if (fresh.has(dir.parent)) continue;
    const list = byParent.get(dir.parent);
    if (list) list.push(dir);
    else byParent.set(dir.parent, [dir]);
  }

  const spots = new Map();
  for (const [parent, dirs] of byParent) {
    for (const dir of dirs) measure(dir, spots);
    parent.updateRadius();
    const outward = outwardAngle(parent);
    const cos = Math.cos(outward), sin = Math.sin(outward);
    const existing = [];
    for (const dir of parent.dirs.values()) {
      if (fresh.has(dir)) continue;
      const dx = dir.x - parent.x, dy = dir.y - parent.y;
      if (Math.hypot(dx, dy) < 1) {
        // Just unfolded: it is about to move straight outward.
        existing.push({ dir, x: restLength(dir), y: 0 });
        continue;
      }
      existing.push({ dir, x: dx * cos + dy * sin, y: dy * cos - dx * sin });
    }
    for (const s of arrange(parent, dirs, existing)) moveTo(s, outward, spots);

    // Later placements need up-to-date sizes, also when physics does not run.
    for (const dir of dirs) {
      for (let d = dir; d.parent; d = d.parent) {
        const reach = Math.hypot(d.x - d.parent.x, d.y - d.parent.y) + d.subtreeRadius;
        d.parent.subtreeRadius = Math.max(d.parent.subtreeRadius, d.parent.radius, reach);
      }
    }
  }
}
