# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

SourceVis: an HTML5 alternative to Gource — animated radial-tree visualization of git history. Plain ES modules + Canvas 2D, zero dependencies, no build step, no tests, no linter.

## Running

Serve the directory statically (ES modules don't load over `file://`):

```
python -m http.server 8000
# or: npx serve .
```

Then open http://localhost:8000 and load a log exported with:

```
git log --since=5.years --pretty=format:"%H|%P|%at|%aN|%aE|%s" --name-status --diff-merges=first-parent --reverse > gitlog.txt
```

Gource's own custom log format is auto-detected too. This repo's own history works as a small test input. Verification is manual — load a log in the browser and watch (Playwright screenshots have been used for this; `.playwright-cli/` is gitignored).

## Git workflow

Commit after finishing an implementation task, without being asked. Never push — pushing requires explicit user request every time.

## Architecture

`js/main.js` is the composition root: it owns the rAF loop and wires `parser → Sim → Camera/Renderer/UI`. `Sim` (js/sim.js) owns all mutable state: the `Tree`, `Layout`, user entities, and beams. The renderer only reads. Per-file responsibilities are listed in README.md's Architecture table.

### The two-clock convention (load-bearing)

Everything runs on two separate clocks:

- **sim time** — unix seconds from commit timestamps; advances at `sim.rate()` = `baseRate × speed × pace` (full history targets 480 s at 1×; `pace.js` makes quiet periods faster, as a pure function of sim time). Drives which commits have been applied.
- **animation time** — `sim.animNow`, seconds advancing at wall rate but **frozen while paused/ended**; drives every animation (file flashes, death fades, beams, user fade, camera target bounds, layout boost). Pausing freezes the whole scene in place; animations resume mid-fade with no jump. Raw `performance.now()` appears only in main.js's frame-delta and HUD-throttle bookkeeping — never feed it into sim/renderer state.

This is why visuals look identical at any playback speed. Animated state stores *animation-clock* timestamps (`file.lastActionWall`, `dir.touchWall`, `user.lastCommitWall`) while history logic uses *sim* time (`commit.time`, `user.lastCommitSimTime`). Don't mix them; when converting between them (see the user-fade restore in `Sim.seek`), divide/multiply by `sim.rate()`.

### Seeking = deterministic rebuild

Backward seeks (and author-filter changes, via `setExcluded`'s forced rebuild) throw the tree away and silently replay commits from index 0. The `silent` flag threads through `applyCommit → tree.applyChange`: silent deletes remove immediately, no flash timestamps, no beams. Two things make the rebuild look continuous and stay fast:

- position hints — old directory positions are passed into `new Tree(hints)` so the rebuilt tree starts near-solved, then `layout.relaxAll(300)` settles it synchronously;
- everything is deterministic — directory seed angles use hash-based `spinPhase`, file slots are computed by insertion order. **No `Math.random()` anywhere**; adding randomness would break seek reproducibility.

Forward seeks are the same silent replay without the rebuild.

### Layout physics

Only directories participate in physics (js/layout.js); files sit on deterministic orbital rings around their directory, computed in `tree.js`'s `reflowFiles` and turned into world coordinates by `Sim.fileWorldPos`. Key mechanics:

- Separation runs in two passes: pairwise among siblings (using `subtreeRadius`) and a spatial-hash global pass (using own `radius`) — this keeps cost near-linear; ~4000+ directories is the known pain threshold (main.js warns).
- A moving directory carries its whole subtree along (also settled dirs), so each dir only solves its position relative to its parent. This needs parents before children in `Layout.dirs`; `tree.allDirs` insertion order gives that.
- New directories get a start position in js/placement.js after each commit, using the same distances as the springs (`restLength`, `siblingDistance`). `dir.extraDist` lets the spring keep that spot; it is part of the position hints, so a rebuild keeps it too.
- Directories **settle** (freeze) after 30 slow steps; `layout.wake(dir)` un-settles a dir, its ancestors, and their siblings after any structural change, and sets `boostUntil` (sim runs a second `step()` per frame while boosted). If you mutate tree structure or positions, you must wake the affected dirs or the layout won't respond.
- A dir with no files and one subdir is **folded** (`isPassThrough` / `isFolded`): its child sits on the same spot and the chain shows as one node, `src/app/api`. The tree model is not compressed. `dir.head` (top of the chain) stands in for the chain in the physics; `dir.level` is the depth without folded dirs.
- `tree.version` is bumped on dir add/remove; `Layout.syncDirs()` rebuilds its flat array only when the version changes.

### Tree model quirks

- A and M converge: M on an unknown path acts as A (partial-history tolerance), A on an existing path acts as M, A on a dying file revives it. D on an unknown path is a no-op.
- Deleted files enter a `dying` state for a fade animation and are reaped later (`Tree.reap`); counters (`fileCount`, `extCounts`) are decremented at D time, not reap time.
- Empty directories are pruned upward immediately on file removal.

### Branches

`branches.js` derives branches from commit parents: main is the first-parent chain from the tip. `Sim.tree` is main only; `BranchTrees` holds a `Tree` + `Layout` per open branch (only when `Sim.showBranches` is on; otherwise every branch is hidden), so use `sim.allDirs()` for anything on screen.

- A branch commit changes only its branch tree. Main gets the work at the merge, from `commit.mergeChanges` (diff against first parent).
- `pull` branches (merges of `main`/`master`, or of a branch into itself) have no tree; their commits go straight to the parent branch.
- A merged tree frees its slot at once and flies into its target for 2 s (`BranchTrees.merging`). This is animation only: tree state is already final, files the target did not have are just hidden until `file.arriveWall`. Keep it that way, otherwise live playback and seek give different results.
- A merge must be processed even when its author is excluded, otherwise the work of others is lost.

### Authors

Author identity key is `(email || name).toLowerCase()` — used consistently in `Sim.commitKey`, the UI author list, and avatar caching. Avatars (Gravatar SHA-256, initials-disc fallback) are cached in `avatars.js` and survive the user-map reset that happens on rebuild.

`authorspot.js` picks where an author hovers: central to the touched dirs, clear of dirs, edges and other authors. An author keeps their spot while it is good enough. The spot depends on earlier spots and the zoom level, so unlike the tree it is not the same after a seek.
