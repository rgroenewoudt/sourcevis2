// Small trees beside the main tree, one per branch that is currently open.
// A branch tree holds only the files the branch touched. It opens at the
// branch's first commit and closes when the branch is merged. The number of
// visible trees is capped; a branch that opens while all slots are taken stays
// hidden and only shows up through its merge. With `show` off, every branch is
// hidden.
//
// A merged tree gives up its slot at once and then flies into the tree it was
// merged into. That flight is animation only: it never decides which branches
// are visible, so a seek can leave it out.

import { Tree } from './tree.js';
import { Layout } from './layout.js';

const SLOTS = 8;
const SLOT_ORDER = [0, 4, 2, 6, 1, 5, 3, 7]; // fill opposite sides first
const SLOT_HALF_ANGLE_SIN = Math.sin(Math.PI / SLOTS);
const GAP = 60;
const MAX_MERGING = 8;
const MAX_LABEL_CHARS = 40;
const MERGE_HOLD_S = 0.5; // stand still first, so short-lived branches are seen
const MERGE_FLY_S = 1.5;
const FOLLOW = 2.5; // how fast a tree follows its slot as the main tree grows

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (2 - 2 * t) ** 3 / 2);

/**
 * Put a dir and its subtree at fraction k of the way to its counterpart.
 * Dirs the target does not have collapse into their nearest known ancestor.
 */
function blendDir(dir, to, exact, k) {
  dir.x = dir.fromX + (to.x - dir.fromX) * k;
  dir.y = dir.fromY + (to.y - dir.fromY) * k;
  dir.blend = k;
  dir.mergeFiles = exact ? to.files : null;
  for (const child of dir.dirs.values()) {
    const match = exact ? to.dirs.get(child.name) : undefined;
    blendDir(child, match ?? to, match !== undefined, k);
  }
}

function shortLabel(name) {
  const chars = [...name];
  if (chars.length <= MAX_LABEL_CHARS) return name;
  return chars.slice(0, MAX_LABEL_CHARS - 1).join('').trimEnd() + '…';
}

export class BranchTrees {
  /**
   * @param {Tree} mainTree
   * @param {boolean} show
   * @param {Map<object, Map<string, {x: number, y: number, extraDist: number}>>} [posHints]
   * previous dir positions per branch, see `positions()`
   */
  constructor(mainTree, show, posHints = null) {
    this.mainTree = mainTree;
    this.show = show;
    this.posHints = posHints;
    this.open = new Map(); // branch -> entry; `tree` is null when hidden
    this.closed = new Set();
    this.slots = new Array(SLOTS).fill(null);
    this.nextSlot = 0; // index in SLOT_ORDER; rotates so new trees spread out
    this.merging = []; // entries flying into `into`, landing at `arriveWall`
  }

  /** Entry for a branch, opened on first use. Null once it is merged. */
  entry(branch) {
    if (this.closed.has(branch)) return null;
    let e = this.open.get(branch);
    if (!e) {
      e = { tree: null, layout: null, slot: -1, touched: new Set() };
      this.open.set(branch, e);
      const slot = this.takeSlot();
      if (slot >= 0) {
        const hints = this.posHints?.get(branch) ?? null;
        e.slot = slot;
        e.tree = new Tree(hints);
        e.tree.root.title = branch.name || 'branch';
        e.tree.root.name = shortLabel(e.tree.root.title);
        e.layout = new Layout(e.tree);
        this.slots[slot] = e;
        const at = hints?.get('') ?? this.slotPosition(e);
        e.tree.root.x = at.x;
        e.tree.root.y = at.y;
      }
    }
    return e;
  }

  takeSlot() {
    if (!this.show) return -1;
    for (let i = 0; i < SLOTS; i++) {
      const n = (this.nextSlot + i) % SLOTS;
      if (this.slots[SLOT_ORDER[n]]) continue;
      this.nextSlot = (n + 1) % SLOTS;
      return SLOT_ORDER[n];
    }
    return -1;
  }

  /** Close a merged branch. Returns its entry, or null if it was never open. */
  close(branch) {
    const e = this.open.get(branch) ?? null;
    this.open.delete(branch);
    this.closed.add(branch);
    if (e?.tree) this.slots[e.slot] = null;
    return e;
  }

  /**
   * Let a closed entry fly into `into` (anything with a `tree`). Returns false
   * when it just disappears: a hidden tree, or too many flights already.
   */
  startMerge(e, into, wallNow) {
    if (e.tree && into.tree && this.merging.length < MAX_MERGING) {
      e.into = into;
      e.arriveWall = wallNow + MERGE_HOLD_S + MERGE_FLY_S;
      e.flying = false;
      this.merging.push(e);
      return true;
    }
    // Flights that were heading for this tree continue to its own target.
    for (const m of this.merging) if (m.into === e) m.into = into;
    this.merging = this.merging.filter(m => m.into.tree);
    return false;
  }

  updateMerging(wallNow) {
    this.merging = this.merging.filter(e => wallNow < e.arriveWall);
    for (const e of this.merging) {
      const t = 1 - (e.arriveWall - wallNow) / MERGE_FLY_S;
      if (t < 0) continue;
      if (!e.flying) {
        e.flying = true;
        for (const d of e.tree.allDirs) {
          d.fromX = d.x;
          d.fromY = d.y;
        }
      }
      blendDir(e.tree.root, e.into.tree.root, true, easeInOut(t));
      e.layout.computeSubtreeRadii(e.tree.root);
    }
  }

  /** Land all flights now. */
  finishMerges() {
    for (const e of this.merging) {
      for (const path of e.tree.pathMap.keys()) {
        const file = e.into.tree.pathMap.get(path);
        if (file) file.arriveWall = -Infinity;
      }
    }
    this.merging = [];
  }

  /** Entries of open branches that have a tree. */
  visible() {
    return this.slots.filter(Boolean);
  }

  /** Every entry on screen, including merged trees still in flight. */
  onScreen() {
    return [...this.visible(), ...this.merging];
  }

  /** Dir positions per visible branch, to warm-start a rebuild. */
  positions() {
    const all = new Map();
    for (const [branch, e] of this.open) {
      if (e.tree) all.set(branch, e.tree.positions());
    }
    return all;
  }

  /** Forget the hints once a rebuild is done. */
  clearHints() {
    this.posHints = null;
    for (const { tree } of this.visible()) tree.posHints = null;
  }

  /**
   * Root position for a slot: outside the main tree's AABB, and far enough out
   * that the branch tree stays within its own slice of the circle.
   */
  slotPosition(e) {
    const m = this.mainTree.root;
    const b = e.tree.root;
    const angle = (e.slot / SLOTS) * Math.PI * 2;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const extX = cos > 0 ? m.subMaxX - m.x : m.x - m.subMinX;
    const extY = sin > 0 ? m.subMaxY - m.y : m.y - m.subMinY;
    const mainEdge = Math.min(
      extX / Math.max(1e-6, Math.abs(cos)),
      extY / Math.max(1e-6, Math.abs(sin))
    );
    const r = Math.hypot(
      Math.max(b.x - b.subMinX, b.subMaxX - b.x),
      Math.max(b.y - b.subMinY, b.subMaxY - b.y)
    );
    const dist = Math.max(mainEdge + r + GAP, (r + GAP / 2) / SLOT_HALF_ANGLE_SIN);
    return { x: m.x + cos * dist, y: m.y + sin * dist };
  }

  /** Move every tree toward its slot by fraction k (1 = jump there). */
  place(k) {
    for (const e of this.visible()) {
      const root = e.tree.root;
      const to = this.slotPosition(e);
      const dx = (to.x - root.x) * k;
      const dy = (to.y - root.y) * k;
      for (const d of e.tree.allDirs) {
        d.x += dx;
        d.y += dy;
        d.subMinX += dx;
        d.subMaxX += dx;
        d.subMinY += dy;
        d.subMaxY += dy;
      }
    }
  }

  follow(dt) {
    this.place(1 - Math.exp(-FOLLOW * dt));
  }
}
