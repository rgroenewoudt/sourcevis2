// Layout engine. Hybrid approach: files sit on deterministic orbital rings
// around their directory (computed in tree.js, zero physics), and only
// directories participate in a spring/collision embedder.
//
// Separation is split into two passes so cost stays near-linear even on
// repos with thousands of directories:
//  - sibling pass: pairwise within each parent's children, using a fraction
//    of the subtree radii (branches stay clustered, some overlap allowed);
//  - global pass: a uniform spatial hash grid over own file-ring radii,
//    catching unrelated subtrees that drift into each other.

const SPRING_K = 24.0;
const SIBLING_PUSH = 32.0;
const GLOBAL_PUSH = 16.0;
const DIR_PADDING = 12;
const CLUSTER = 0.3; // fraction of subtree extent kept in the spring rest length
const DAMPING = 0.85;
const MAX_SPEED = 600;
const SETTLE_SPEED = 0.6;
const SETTLE_STEPS = 30;
const DT = 1 / 60;
const FOLD_KEEP = 0.9; // part of the distance to its parent a folding dir keeps per step
const FOLD_SNAP = 0.05;

/**
 * Spring rest length between a dir and its parent. Clears the two file rings
 * plus only a fraction of the child's subtree extent — subtrees mostly grow
 * outward, so full bounding-circle clearance would exile deep branches far from
 * their parent (long edges, even spread). The global pass still prevents hard
 * file-ring overlaps. The extra distance keeps a dir on the spot placement.js
 * found for it when there was no room closer to the parent.
 */
export function restLength(dir) {
  return dir.parent.radius + dir.radius + DIR_PADDING + dir.extraDist
    + CLUSTER * (dir.subtreeRadius - dir.radius);
}

/**
 * Minimum distance between siblings. Fractional subtree clearance keeps
 * branches clustered; the floor on own radii keeps sibling file rings from
 * visually colliding.
 */
export function siblingDistance(a, b) {
  return Math.max(
    a.radius + b.radius + 12,
    (a.subtreeRadius + b.subtreeRadius) * 0.55
  );
}

/** Direction (radians) a dir's children grow in: away from the dir's own parent. */
export function outwardAngle(dir) {
  let head = dir;
  while (head.isFolded) head = head.parent;
  if (!head.parent) return 0;
  return Math.atan2(dir.y - head.parent.y, dir.x - head.parent.x);
}

/** Dirs whose distance is already handled by a spring or the sibling pass. */
function areRelated(a, b) {
  return a.parent === b.parent || a.parent?.head === b || b.parent?.head === a;
}

export class Layout {
  constructor(tree) {
    this.tree = tree;
    this.dirs = [];
    this.version = -1;
    this.boostUntil = 0;
  }

  syncDirs() {
    if (this.version !== this.tree.version) {
      this.dirs = [...this.tree.allDirs];
      this.version = this.tree.version;
    }
  }

  /** Wake a dir, its ancestor chain, and its siblings after a structural change. */
  wake(dir, wallNow = 0) {
    for (let d = dir; d; d = d.parent) {
      d.settled = false;
      d.settleCount = 0;
      if (d.parent) {
        for (const sib of d.parent.dirs.values()) {
          sib.settled = false;
          sib.settleCount = 0;
        }
      }
    }
    this.boostUntil = wallNow + 3;
  }

  /**
   * Bottom-up pass computing, per dir, the physics bounding circle
   * (subtreeRadius, a chained overestimate — cheap and rotation-invariant)
   * and the exact subtree AABB (subMinX/subMaxX/subMinY/subMaxY, used for
   * cluster labels and camera fitting where the circle's overestimate on
   * bent trees would be visibly wrong).
   */
  computeSubtreeRadii(dir) {
    for (const child of dir.dirs.values()) this.computeSubtreeRadii(child);
    dir.updateRadius();
    let r = dir.radius;
    let minX = dir.x - dir.radius, maxX = dir.x + dir.radius;
    let minY = dir.y - dir.radius, maxY = dir.y + dir.radius;
    for (const child of dir.dirs.values()) {
      const cr = child.subtreeRadius;
      const ddx = child.x - dir.x;
      const ddy = child.y - dir.y;
      const d = Math.sqrt(ddx * ddx + ddy * ddy) + cr;
      if (d > r) r = d;
      if (child.subMinX < minX) minX = child.subMinX;
      if (child.subMaxX > maxX) maxX = child.subMaxX;
      if (child.subMinY < minY) minY = child.subMinY;
      if (child.subMaxY > maxY) maxY = child.subMaxY;
    }
    dir.subtreeRadius = r;
    dir.subMinX = minX;
    dir.subMaxX = maxX;
    dir.subMinY = minY;
    dir.subMaxY = maxY;
  }

  separate(a, b, minDist, push) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d2 = dx * dx + dy * dy;
    if (d2 >= minDist * minDist) return;
    let dist = Math.sqrt(d2);
    if (dist < 1) dist = 1;
    const f = (minDist - dist) * push * DT;
    const fx = (dx / dist) * f;
    const fy = (dy / dist) * f;
    if (!a.settled) { a.vx -= fx; a.vy -= fy; }
    if (!b.settled) { b.vx += fx; b.vy += fy; }
  }

  step() {
    this.syncDirs();
    const dirs = this.dirs;
    this.computeSubtreeRadii(this.tree.root);
    for (const d of dirs) {
      const folded = d.isFolded;
      d.head = folded ? d.parent.head : d;
      d.level = d.parent ? d.parent.level + (folded ? 0 : 1) : 0;
    }

    // Parent springs.
    for (const d of dirs) {
      if (!d.parent || d.settled || d.head !== d) continue;
      let dx = d.x - d.parent.x;
      let dy = d.y - d.parent.y;
      let dist = Math.sqrt((dx) * (dx) + (dy) * (dy));
      if (dist < 1) {
        // Just unfolded: there is no direction yet, so go outward.
        const angle = d.parent.parent ? outwardAngle(d.parent) : d.spinPhase;
        dx = Math.cos(angle);
        dy = Math.sin(angle);
        dist = 1;
      }
      const f = SPRING_K * (restLength(d) - dist);
      d.vx += (dx / dist) * f * DT;
      d.vy += (dy / dist) * f * DT;
    }

    // Sibling separation: subtrees under the same parent must clear each other.
    for (const d of dirs) {
      if (d.dirs.size < 2) continue;
      const kids = [...d.dirs.values()];
      for (let i = 0; i < kids.length; i++) {
        const a = kids[i];
        for (let j = i + 1; j < kids.length; j++) {
          const b = kids[j];
          if (a.settled && b.settled) continue;
          this.separate(a, b, siblingDistance(a, b), SIBLING_PUSH);
        }
      }
    }

    // Global separation via spatial hash on own file-ring radii. Cell size is
    // derived from the largest radius so a 3×3 neighborhood is guaranteed to
    // contain every potentially-overlapping pair. The head stands in for its
    // whole folded chain.
    let maxR = 10;
    for (let i = 0; i < dirs.length; i++) {
      dirs[i].gridIdx = i;
      if (dirs[i].radius > maxR) maxR = dirs[i].radius;
    }
    const cell = 2 * maxR + 20;
    const grid = new Map();
    for (const d of dirs) {
      if (d.head !== d) continue;
      const key = Math.floor(d.x / cell) * 100003 + Math.floor(d.y / cell);
      let arr = grid.get(key);
      if (!arr) grid.set(key, arr = []);
      arr.push(d);
    }
    for (const d of dirs) {
      if (d.head !== d) continue;
      const cx = Math.floor(d.x / cell);
      const cy = Math.floor(d.y / cell);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const arr = grid.get(gx * 100003 + gy);
          if (!arr) continue;
          for (const o of arr) {
            // Each unordered pair once; skip related nodes (springs and the
            // sibling pass own those relationships).
            if (o.gridIdx <= d.gridIdx) continue;
            if (d.settled && o.settled) continue;
            if (areRelated(o, d)) continue;
            this.separate(d, o, d.radius + o.radius + 15, GLOBAL_PUSH);
          }
        }
      }
    }

    // Integrate (root stays pinned). A dir carries its whole subtree along, so
    // every dir only has to solve its position relative to its parent. Relies
    // on parents coming before their children in `dirs`.
    for (const d of dirs) {
      if (!d.parent) continue;
      d.moveX = d.parent.moveX;
      d.moveY = d.parent.moveY;
      if (d.head !== d) {
        // Folded: slide onto the parent and stay there. Never settles, so it
        // can move away as soon as it unfolds.
        const dx = d.x + d.moveX - d.parent.x;
        const dy = d.y + d.moveY - d.parent.y;
        const keep = Math.abs(dx) + Math.abs(dy) < FOLD_SNAP ? 0 : FOLD_KEEP;
        const x = d.parent.x + dx * keep;
        const y = d.parent.y + dy * keep;
        d.moveX = x - d.x;
        d.moveY = y - d.y;
        d.x = x;
        d.y = y;
        d.vx = d.vy = 0;
        d.extraDist = 0;
        d.settled = false;
        d.settleCount = 0;
        continue;
      }
      if (d.settled) {
        d.x += d.moveX;
        d.y += d.moveY;
        continue;
      }
      d.vx *= DAMPING;
      d.vy *= DAMPING;
      const speed = Math.sqrt((d.vx) * (d.vx) + (d.vy) * (d.vy));
      if (speed > MAX_SPEED) {
        d.vx *= MAX_SPEED / speed;
        d.vy *= MAX_SPEED / speed;
      }
      d.moveX += d.vx * DT;
      d.moveY += d.vy * DT;
      d.x += d.moveX;
      d.y += d.moveY;
      if (speed < SETTLE_SPEED) {
        if (++d.settleCount >= SETTLE_STEPS) {
          d.settled = true;
          d.vx = d.vy = 0;
        }
      } else {
        d.settleCount = 0;
      }
    }
  }

  /** Synchronous settling pass used after seeks — lands a near-final layout. */
  relaxAll(iterations = 300) {
    this.syncDirs();
    for (const d of this.dirs) {
      d.settled = false;
      d.settleCount = 0;
    }
    for (let i = 0; i < iterations; i++) this.step();
  }
}
