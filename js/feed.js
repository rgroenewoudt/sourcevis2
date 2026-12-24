// Recent commits shown as text. History can run at dozens of commits per
// second, so only one commit per interval gets a line: the most notable one.
// Runs on the animation clock, like everything else that fades.

const MAX_LINES = 5;
const INTERVAL_S = 1;
const VISIBLE_S = 6;
const FADE_S = 2; // last part of VISIBLE_S

/** Merged branches and PRs come first, then the commit with the most files. */
function isMoreNotable(a, b) {
  const aMerge = a.commit.merged?.length > 0;
  const bMerge = b.commit.merged?.length > 0;
  return aMerge !== bMerge ? aMerge : a.fileCount > b.fileCount;
}

export class Feed {
  constructor() {
    this.clear();
  }

  clear() {
    this.lines = []; // {commit, user, fileCount, bornWall}, oldest first
    this.pending = null;
    this.nextWall = -Infinity;
  }

  add(commit, user, fileCount) {
    const line = { commit, user, fileCount, bornWall: 0 };
    if (!this.pending || isMoreNotable(line, this.pending)) this.pending = line;
  }

  update(wallNow) {
    if (this.pending && wallNow >= this.nextWall) {
      this.pending.bornWall = wallNow;
      this.lines.push(this.pending);
      this.pending = null;
      this.nextWall = wallNow + INTERVAL_S;
    }
    this.lines = this.lines.filter(l => wallNow - l.bornWall < VISIBLE_S).slice(-MAX_LINES);
  }

  alpha(line, wallNow) {
    return Math.min(1, (VISIBLE_S - (wallNow - line.bornWall)) / FADE_S);
  }
}
