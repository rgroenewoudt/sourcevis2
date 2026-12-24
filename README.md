# SourceVis

An HTML5 alternative to [Gource](https://github.com/acaudwell/Gource): upload a git log export and watch your repository's history unfold as an animated radial tree. Directories branch out from the root, files are leaf dots colored by extension, and authors fly between the files they touch, firing beams at each change. Author avatars are loaded from Gravatar.

Zero dependencies, no build step — plain ES modules and Canvas 2D.

**Live demo:** https://groenewoudt.net/sourcevis2

## Quick start

1. Export your repository's history:

   ```
   git log --since=5.years --pretty=format:"%H|%P|%at|%aN|%aE|%s" --name-status --diff-merges=first-parent --reverse > gitlog.txt
   ```

   To shrink the file, you can exclude commits from specific authors (e.g. bots and build-service accounts) at export time with a negative-lookahead author match:

   ```
   git log --perl-regexp --author='^(?!.*(dependabot|renovate|build-service)).*$' \
     --pretty=format:"%at|%aN|%aE" --name-status --reverse > gitlog.txt
   ```

   The pattern matches against `Name <email>`, so any name or email fragment works. (Excluded authors can also be toggled later in the **Authors** panel without re-exporting.) This command uses the shorter `%at|%aN|%aE` header, which has no branch information: leaving out commits breaks the parent links that branches are derived from.

   `--since=5.years` limits the export to the last 5 years. Remove it for the full history, or use another start such as `--since=2024-01-01`. It also works with the author filter above.

   Note that files created before the start will only appear in the visualization once a later commit touches them.

2. Serve this directory with any static file server (ES modules don't load over `file://`):

   ```
   python -m http.server 8000
   # or: npx serve .
   ```

3. Open http://localhost:8000, then choose or drag-drop `gitlog.txt` onto the page.

Gource's own custom log format (`timestamp|user|A/M/D|/path`) is also accepted (auto-detected). It has no email addresses, so avatars fall back to initials discs.

## Controls

- **Play/pause** button or Space bar
- **Speed** 0.25×–8× (the full history takes at most ~8 minutes at 1×, unless it has very dense bursts). Quiet periods automatically play up to 6× faster
- **Timeline** slider seeks anywhere in the history (backward seeks rebuild deterministically); click a year tick to jump to that year. The bars above it show the number of commits per week
- **Mouse wheel** zooms, **drag** pans — this switches the camera to manual; click **Follow** (or double-click the canvas) to return to auto-follow
- **Hover** a file, directory or label to see its full path or name; files also show the last author, date and commit subject
- **Authors** opens a panel listing every author by commit count; unchecking an author skips their commits entirely — the tree is rebuilt at the current position as if those commits never existed (handy for hiding bots and build-service accounts). Authors are identified by email, so the same person may appear once per email address they committed with.
- **Branches** (off by default) shows open branches and PRs. When off, their work only shows up in the main tree at the merge. When on, each open branch gets its own small tree beside the main tree, with only the files it touched. When the branch is merged, its tree flies into the main tree and the files land in their place there. At most 8 open branch trees are visible; other branches only show up through their merge.
- **Heatmap** colors files by how often they changed instead of by extension, to find hotspots. A renamed file starts at 1 again, and so does a file from before the start of the log
- The commit feed (bottom left) shows at most one commit per second, merged PRs first
- The legend (top right) shows the top 12 live file extensions

## Notes & limitations

- Avatars use Gravatar's SHA-256 endpoint with `d=404`; authors without a Gravatar get a colored initials disc. Hashing requires a secure context (localhost is fine).
- File counts can differ from `git ls-files` at HEAD: logs with the short header don't record changes that only happen in merge resolutions, and git may skip rename detection on very large commits (it then reports A+D pairs or nothing). Gource has the same limitation.
- Dense commit bursts are capped at 50 commits per frame — playback stretches slightly instead of stuttering, so high speed multipliers on very dense histories are effectively throttled.
- Tested with a 51k-commit / 496k-line log: parsing ~300 ms, backward seek ~0.5 s, layout ~1 ms/frame at 1,600 directories.

## Deployment

`.github/workflows/deploy.yml` deploys every push to `master` to the live demo. It needs these repository settings:

- Secrets: `SSH_HOST`, `SSH_PORT`, `SSH_USERNAME`, `SSH_PRIVATE_KEY`
- Variable: `DEPLOY_PATH`, the absolute path of the site on the server. It must end in `/sourcevis2` and be writable for the SSH user. Its contents are replaced on every deploy.

## Architecture

| File | Responsibility |
|---|---|
| `js/main.js` | Composition root, rAF loop, canvas input (zoom/pan) |
| `js/parser.js` | Tolerant chunked parsing of both log formats |
| `js/branches.js` | Derives branches from commit parents |
| `js/branchtrees.js` | Trees of open branches: slots, placement, open/close, merge animation |
| `js/tree.js` | Directory/file model, file lifecycle, live counters |
| `js/layout.js` | Spring/collision physics for directories; files use deterministic orbital slots |
| `js/placement.js` | Start positions for new directories, so physics only fine-tunes |
| `js/sim.js` | Simulation clock, commit application, seek (forward fast-forward / backward rebuild) |
| `js/users.js` | Author entities and beams |
| `js/authorspot.js` | Picks a stable, free spot for an author near the dirs they touch |
| `js/pace.js` | Plays quiet periods faster |
| `js/feed.js` | Picks the commits shown as text |
| `js/camera.js` | Auto-fit camera with manual override |
| `js/renderer.js` | Canvas 2D pipeline: batched draws, culling, label budget |
| `js/avatars.js` | Gravatar cache with initials fallback |
| `js/colors.js` | Extension/author color palettes |
| `js/ui.js` | Controls, HUD, legend, empty state, drag-drop |

Two clocks drive everything: *sim time* advances the history at the chosen rate, while *wall time* drives all animation (flashes, beams, fades), so visuals look identical at every playback speed.
