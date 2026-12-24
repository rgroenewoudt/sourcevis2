// Simulation: advances a sim-time clock through the commit list and mutates
// the tree, users and beams. Two clocks by design — simTime (unix seconds)
// drives history, animNow (seconds, advancing at wall rate but frozen while
// paused) drives every animation, so visuals look identical at any playback
// speed and the whole scene freezes in place when playback is paused.

import { Tree, FILE_RING_BASE, FILE_RING_STEP } from './tree.js';
import { Layout } from './layout.js';
import { placeNewDirs } from './placement.js';
import { BranchTrees } from './branchtrees.js';
import { Pace } from './pace.js';
import { Feed } from './feed.js';
import { authorColor } from './colors.js';
import { findAuthorSpot } from './authorspot.js';
import { UserEntity, Beam, updateUsers, expireBeams, idleAlpha, USER_IDLE_S } from './users.js';

export const FILE_FLASH_S = 1.0;
export const FILE_DEATH_S = 2.5;
export const ACTIVE_WINDOW_S = 8.0;
const MAX_COMMITS_PER_FRAME = 50;
const AUTHOR_CLEARANCE = 20; // free distance around an author, in world units ...
const AUTHOR_CLEARANCE_PX = 26; // ... and at least this much on screen
const TARGET_PLAYBACK_S = 480;

export class Sim {
  constructor(commits, showBranches = false) {
    this.commits = commits;
    this.minTime = commits.length ? commits[0].time : 0;
    this.maxTime = commits.length ? commits[commits.length - 1].time : 0;
    const span = this.maxTime - this.minTime;
    this.baseRate = span > 0 ? span / TARGET_PLAYBACK_S : 1;
    this.speed = 1;
    this.simTime = this.minTime;
    this.animNow = 0; // animation clock: wall-rate, frozen while paused
    this.cursor = 0;
    this.playing = true;
    this.ended = false;
    this.tree = new Tree();
    this.layout = new Layout(this.tree);
    this.showBranches = showBranches;
    this.branchTrees = new BranchTrees(this.tree, showBranches);
    this.users = new Map();
    this.authorClearance = AUTHOR_CLEARANCE;
    this.authorColors = this.assignAuthorColors();
    this.beams = [];
    this.feed = new Feed();
    this.excluded = new Set(); // author keys whose commits are skipped
    this.pace = this.createPace();
  }

  /** Pace based on the commits that show up with the current filters. */
  createPace() {
    const times = [];
    for (const commit of this.commits) {
      if (this.excluded.has(this.commitKey(commit))) continue;
      let branch = commit.branch;
      while (branch?.pull) branch = branch.parent;
      if (!branch || this.showBranches) times.push(commit.time);
    }
    return new Pace(times, this.minTime, this.maxTime);
  }

  commitKey(commit) {
    return (commit.authorEmail || commit.authorName).toLowerCase();
  }

  /** Author key -> color, most active authors first so they differ the most. */
  assignAuthorColors() {
    const counts = new Map();
    for (const commit of this.commits) {
      const key = this.commitKey(commit);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const ranked = [...counts].sort((a, b) => b[1] - a[1]);
    return new Map(ranked.map(([key], rank) => [key, authorColor(rank)]));
  }

  /** Sim seconds per wall second right now. */
  rate() {
    return this.baseRate * this.speed * this.pace.factorAt(this.simTime);
  }

  progress() {
    const span = this.maxTime - this.minTime;
    return span > 0 ? (this.simTime - this.minTime) / span : 1;
  }

  togglePlay() {
    if (this.ended && !this.playing) {
      // Play pressed at the end: restart from the beginning.
      this.seek(this.minTime);
      this.ended = false;
    }
    this.playing = !this.playing;
    return this.playing;
  }

  setSpeed(multiplier) {
    this.speed = multiplier;
  }

  fileWorldPos(file) {
    const dir = file.dir;
    const r = FILE_RING_BASE + file.slotRing * FILE_RING_STEP;
    let ox = Math.cos(file.slotAngle) * r;
    let oy = Math.sin(file.slotAngle) * r;
    if (dir.blend > 0) {
      // Flying into a merge target: shift to the slot the file has there, or
      // to the dir center when the target does not have it.
      const to = dir.mergeFiles?.get(file.name);
      const toR = to ? FILE_RING_BASE + to.slotRing * FILE_RING_STEP : 0;
      ox += ((to ? Math.cos(to.slotAngle) * toR : 0) - ox) * dir.blend;
      oy += ((to ? Math.sin(to.slotAngle) * toR : 0) - oy) * dir.blend;
    }
    file.x = dir.x + ox;
    file.y = dir.y + oy;
    return file;
  }

  getUser(commit) {
    const key = this.commitKey(commit);
    let u = this.users.get(key);
    if (!u) {
      u = new UserEntity(key, commit.authorName, commit.authorEmail, this.authorColors.get(key));
      this.users.set(key, u);
    }
    return u;
  }

  /** Tell the zoom level: avatars have a fixed screen size, so they need more room when zoomed out. */
  setViewScale(scale) {
    this.authorClearance = Math.max(AUTHOR_CLEARANCE, AUTHOR_CLEARANCE_PX / scale);
  }

  /** Give each of these authors a spot near the dirs they touched. */
  placeUsers(users, wallNow) {
    if (users.size === 0) return;
    const dirs = [...this.tree.allDirs];
    for (const { tree } of this.branchTrees.visible()) dirs.push(...tree.allDirs);
    const active = [...this.users.values()]
      .filter(u => u.hasPosition && wallNow - u.lastCommitWall <= USER_IDLE_S);
    for (const user of users) {
      const others = active.filter(u => u !== user);
      const spot = findAuthorSpot(user, [...user.touched.keys()], dirs, others, this.authorClearance);
      if (!user.hasPosition) active.push(user);
      user.setTarget(spot.x, spot.y);
    }
  }

  /** Every dir on screen: the main tree plus all branch trees. */
  *allDirs() {
    yield* this.tree.allDirs;
    for (const { tree } of this.branchTrees.onScreen()) yield* tree.allDirs;
  }

  /**
   * Close the branches a merge introduces and return the changes the merge
   * brings into its own branch. While authors are excluded, those are limited
   * to paths that the remaining authors touched on the merged branches.
   * Entries that fly into the target are added to `flights`.
   */
  mergeBranches(commit, target, wallNow, silent, flights) {
    const branches = commit.merged.filter(b => !b.pull);
    // Without a merged branch this is a pull or a merge of the parent branch.
    // On main it can still carry changes, unless the pulled commits did.
    if (branches.length === 0 && (commit.branch || commit.merged.length > 0)) return [];

    const touched = new Set();
    for (const branch of branches) {
      const closed = this.branchTrees.close(branch);
      if (!closed) continue;
      for (const path of closed.touched) touched.add(path);
      if (!silent && this.branchTrees.startMerge(closed, target, wallNow)) flights.push(closed);
    }
    // A merge from outside the log has no known authors to filter on.
    if (this.excluded.size === 0 || branches.length === 0) return commit.mergeChanges;
    for (const path of touched) target.touched?.add(path);
    return commit.mergeChanges.filter(c => touched.has(c.path));
  }

  /**
   * Returns false when the commit was skipped (excluded author). A merge by an
   * excluded author still brings in the work of others, but shows no user.
   */
  applyCommit(commit, wallNow, silent = false) {
    const isExcluded = this.excluded.has(this.commitKey(commit));
    let branch = commit.branch ?? null;
    while (branch?.pull) branch = branch.parent;
    const target = branch ? this.branchTrees.entry(branch) : this;
    if (!target) {
      // Branch already merged (clock skew): its merge brought in this work too.
      for (const b of commit.merged) this.branchTrees.close(b);
      return false;
    }

    if (branch && !isExcluded && this.excluded.size > 0) {
      for (const change of commit.changes) target.touched.add(change.path);
    }
    const flights = [];
    let changes = isExcluded ? [] : commit.changes;
    if (commit.mergeChanges?.length > 0 || commit.merged?.length > 0) {
      changes = this.mergeBranches(commit, target, wallNow, silent, flights);
    }
    if (isExcluded && changes.length === 0) return false;

    const user = isExcluded ? null : this.getUser(commit);
    const { tree, layout } = target;
    if (!tree) return true; // hidden branch
    if (user) user.lastCommitSimTime = commit.time;

    const files = [];
    const beams = new Map(); // dir -> beam
    for (const change of changes) {
      if (branch && !silent && change.action === 'D' && !tree.pathMap.has(change.path)) {
        // The branch deletes a file it never touched: show it, then let it die.
        tree.applyChange('A', change.path, wallNow, true);
      }
      const isNew = !tree.pathMap.has(change.path);
      const file = tree.applyChange(change.action, change.path, wallNow, silent);
      if (!file) continue;
      file.lastCommit = commit;
      layout.wake(file.dir, wallNow);
      files.push(file);
      const flight = change.action === 'D'
        ? undefined
        : flights.find(e => e.tree.pathMap.has(change.path));
      if (flight) {
        // The flight replaces the beam: flash on landing.
        file.lastActionWall = flight.arriveWall;
        if (isNew) file.arriveWall = flight.arriveWall;
      } else if (!silent && user) {
        let beam = beams.get(file.dir);
        if (!beam) beams.set(file.dir, beam = new Beam(user, file.dir, wallNow));
        beam.fileCount++;
      }
    }
    this.beams.push(...beams.values());
    placeNewDirs(tree);
    if (!user) return true;
    const n = files.length;
    if (n > 0) {
      user.touch(files.map(f => f.dir), wallNow, silent);
    } else if (user.touched.size === 0) {
      user.touch([tree.root], wallNow, silent);
    }
    if (!silent) {
      user.lastCommitWall = wallNow;
      if (n > 0) this.feed.add(commit, user, n);
    }
    return true;
  }

  update(wallDt) {
    const animDt = this.playing && !this.ended ? wallDt : 0;
    this.animNow += animDt;
    const wallNow = this.animNow;
    if (this.playing && !this.ended) {
      this.simTime += this.rate() * wallDt;
      let applied = 0;
      const moved = new Set();
      while (
        this.cursor < this.commits.length &&
        this.commits[this.cursor].time <= this.simTime
      ) {
        const commit = this.commits[this.cursor++];
        if (!this.applyCommit(commit, wallNow)) continue; // excluded author
        const user = this.users.get(this.commitKey(commit));
        if (user?.lastCommitWall === wallNow) moved.add(user);
        if (++applied >= MAX_COMMITS_PER_FRAME) {
          // Dense burst: hold the clock back so playback stretches instead
          // of stuttering.
          this.simTime = commit.time;
          break;
        }
      }
      this.placeUsers(moved, wallNow);
      if (this.cursor >= this.commits.length && this.simTime >= this.maxTime) {
        this.simTime = this.maxTime;
        if (this.branchTrees.merging.length === 0) {
          this.playing = false;
          this.ended = true;
        }
      }
    }
    for (const { tree, layout, flying } of [this, ...this.branchTrees.onScreen()]) {
      for (const dir of tree.reap(wallNow, FILE_DEATH_S)) layout.wake(dir, wallNow);
      if (this.playing && !flying) {
        layout.step();
        if (wallNow < layout.boostUntil) layout.step(); // faster convergence after changes
      }
    }
    this.branchTrees.follow(animDt);
    this.branchTrees.updateMerging(wallNow);
    updateUsers(this.users, wallNow, animDt);
    expireBeams(this.beams, wallNow);
    this.feed.update(wallNow);
  }

  /**
   * Jump to an absolute sim time. Forward: silent fast-forward. Backward:
   * rebuild the tree from scratch and silent-replay (a change is a few Map
   * ops, so even 100k changes replay in well under 100ms).
   */
  seek(targetTime, forceRebuild = false) {
    const wallNow = this.animNow;
    this.branchTrees.finishMerges();
    targetTime = Math.max(this.minTime, Math.min(this.maxTime, targetTime));
    if (targetTime < this.simTime || forceRebuild) {
      // Warm-start the rebuilt tree with current dir positions: the layout
      // relax converges far faster and the tree keeps visual continuity.
      this.tree = new Tree(this.tree.positions());
      this.layout = new Layout(this.tree);
      this.branchTrees = new BranchTrees(this.tree, this.showBranches, this.branchTrees.positions());
      this.cursor = 0;
      // Users are recreated by the replay; avatars persist in avatars.js.
      this.users.clear();
    }
    while (
      this.cursor < this.commits.length &&
      this.commits[this.cursor].time <= targetTime
    ) {
      this.applyCommit(this.commits[this.cursor], wallNow, true);
      this.cursor++;
    }
    // Hints only fit this rebuild; dirs created later are placed normally.
    this.tree.posHints = null;
    this.branchTrees.clearHints();
    this.simTime = targetTime;
    this.beams.length = 0;
    this.feed.clear();
    this.ended = this.cursor >= this.commits.length && targetTime >= this.maxTime;
    if (this.ended) this.playing = false;

    for (const { layout } of [this, ...this.branchTrees.visible()]) layout.relaxAll(300);
    this.branchTrees.place(1);

    // Users whose last commit falls inside the idle window (in sim terms)
    // reappear at the equivalent point of their fade cycle; everyone else
    // stays hidden until their next commit.
    const rate = this.rate();
    const shown = new Set();
    for (const u of this.users.values()) {
      u.pulse = 0;
      const elapsedSim = targetTime - u.lastCommitSimTime;
      if (u.touched.size > 0 && elapsedSim >= 0 && elapsedSim <= rate * USER_IDLE_S) {
        u.alpha = idleAlpha(elapsedSim / rate);
        u.lastCommitWall = wallNow - elapsedSim / rate;
        shown.add(u);
      } else {
        u.alpha = 0;
        u.lastCommitWall = -Infinity;
        u.touched.clear();
      }
    }
    this.placeUsers(shown, wallNow);
    for (const u of shown) {
      u.x = u.targetX;
      u.y = u.targetY;
      u.vx = u.vy = 0;
    }
  }

  /**
   * Replace the excluded-author set and rebuild the tree at the current
   * position, as if the excluded commits never existed.
   */
  setExcluded(keys) {
    this.excluded = new Set(keys);
    this.pace = this.createPace();
    this.seek(this.simTime, true);
  }

  /** Show or hide the trees of open branches; rebuilds at the current position. */
  setShowBranches(show) {
    this.showBranches = show;
    this.pace = this.createPace();
    this.seek(this.simTime, true);
  }

  /** World AABB of recently-active nodes + visible users (for the auto camera). */
  activeBounds(wallNow) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let any = false;
    for (const dir of this.allDirs()) {
      if (wallNow - dir.touchWall > ACTIVE_WINDOW_S) continue;
      any = true;
      minX = Math.min(minX, dir.x - dir.radius);
      maxX = Math.max(maxX, dir.x + dir.radius);
      minY = Math.min(minY, dir.y - dir.radius);
      maxY = Math.max(maxY, dir.y + dir.radius);
    }
    for (const u of this.users.values()) {
      if (u.alpha < 0.05) continue;
      any = true;
      minX = Math.min(minX, u.x - 60);
      maxX = Math.max(maxX, u.x + 60);
      minY = Math.min(minY, u.y - 60);
      maxY = Math.max(maxY, u.y + 60);
    }
    if (!any) {
      // Exact subtree AABB (the chained subtreeRadius circle overestimates
      // badly on bent trees and would leave the camera zoomed way out).
      for (const { tree: { root } } of [this, ...this.branchTrees.visible()]) {
        minX = Math.min(minX, root.subMinX, root.x - 100);
        maxX = Math.max(maxX, root.subMaxX, root.x + 100);
        minY = Math.min(minY, root.subMinY, root.y - 100);
        maxY = Math.max(maxY, root.subMaxY, root.y + 100);
      }
    }
    return { minX, minY, maxX, maxY };
  }
}
