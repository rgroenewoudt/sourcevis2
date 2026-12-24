// Small trees beside the main tree, one per branch that is currently open.
// A branch tree holds only the files the branch touched. It opens at the
// branch's first commit and closes when the branch is merged. The number of
// visible trees is capped; a branch that opens while all slots are taken stays
// hidden and only shows up through its merge.

import { Tree } from './tree.js';
import { Layout } from './layout.js';

const SLOTS = 8;
const SLOT_ORDER = [0, 4, 2, 6, 1, 5, 3, 7]; // fill opposite sides first
const SLOT_HALF_ANGLE_SIN = Math.sin(Math.PI / SLOTS);
const GAP = 60;
const FOLLOW = 2.5; // how fast a tree follows its slot as the main tree grows

export class BranchTrees {
  /**
   * @param {Tree} mainTree
   * @param {Map<object, Map<string, {x: number, y: number}>>} [posHints]
   * previous dir positions per branch, see `positions()`
   */
  constructor(mainTree, posHints = null) {
    this.mainTree = mainTree;
    this.posHints = posHints;
    this.open = new Map(); // branch -> entry; `tree` is null when hidden
    this.closed = new Set();
    this.slots = new Array(SLOTS).fill(null);
  }

  /** Entry for a branch, opened on first use. Null once it is merged. */
  entry(branch) {
    if (this.closed.has(branch)) return null;
    let e = this.open.get(branch);
    if (!e) {
      e = { tree: null, layout: null, slot: -1, touched: new Set() };
      this.open.set(branch, e);
      const slot = SLOT_ORDER.find(i => !this.slots[i]);
      if (slot !== undefined) {
        const hints = this.posHints?.get(branch) ?? null;
        e.slot = slot;
        e.tree = new Tree(hints);
        e.tree.root.name = branch.name || 'branch';
        e.layout = new Layout(e.tree);
        this.slots[slot] = e;
        const at = hints?.get('') ?? this.slotPosition(e);
        e.tree.root.x = at.x;
        e.tree.root.y = at.y;
      }
    }
    return e;
  }

  /** Close a merged branch. Returns its entry, or null if it was never open. */
  close(branch) {
    const e = this.open.get(branch) ?? null;
    this.open.delete(branch);
    this.closed.add(branch);
    if (e?.tree) this.slots[e.slot] = null;
    return e;
  }

  visible() {
    return this.slots.filter(Boolean);
  }

  /** Dir positions per visible branch, to warm-start a rebuild. */
  positions() {
    const all = new Map();
    for (const [branch, e] of this.open) {
      if (!e.tree) continue;
      const hints = new Map();
      for (const d of e.tree.allDirs) hints.set(d.path, { x: d.x, y: d.y });
      all.set(branch, hints);
    }
    return all;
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
