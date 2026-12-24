// Branch reconstruction from commit parents. Git does not record which branch
// a commit was made on, so it is derived: main is the first-parent chain from
// the tip, and every merge introduces the commits reachable through its other
// parents that no older merge already introduced.

const MERGE_NAME_RES = [
  /^Merge (?:remote-tracking )?branch '(?:origin\/)?([^']+)'/,
  /^Merge pull request #\d+ from [^/\s]+\/(\S+)/,
  /^Merge pull request \d+ from (\S+)/,
];

// Azure DevOps puts the PR title in the subject, not the source branch.
const AZURE_PR_RE = /^Merged PR (\d+)(?:: *(.*))?/;
const MAX_SLUG_LENGTH = 40;

const MERGE_INTO_RE = / into '?([^'\s]+)'?$/;
const TRUNK_RE = /^(?:main|master)$/;

/**
 * True when a merge only brings a branch up to date with itself or with the
 * trunk, as `git pull` does. Its commits are not a branch of their own.
 */
function isPull(name, subject) {
  if (!name) return false;
  return TRUNK_RE.test(name) || MERGE_INTO_RE.exec(subject)?.[1] === name;
}

/** Lowercase, dash-separated form of a title, cut off at a whole word. */
function slugify(title) {
  const slug = title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '');
  if (slug.length <= MAX_SLUG_LENGTH) return slug;
  const end = slug.lastIndexOf('-', MAX_SLUG_LENGTH);
  return slug.slice(0, end > 0 ? end : MAX_SLUG_LENGTH);
}

/** Branch name from a merge commit subject, or null when it has none. */
export function branchNameFromSubject(subject) {
  for (const re of MERGE_NAME_RES) {
    const m = re.exec(subject);
    if (m) return m[1];
  }
  const pr = AZURE_PR_RE.exec(subject);
  if (pr) {
    const slug = slugify(pr[2] ?? '');
    return slug ? `${pr[1]}-${slug}` : `PR ${pr[1]}`;
  }
  return null;
}

/**
 * Set `commit.branch` on every commit (null = main) and `commit.merged` (the
 * branches it introduces) on every merge, and return the branches.
 * A branch that merged into another branch has that branch as its `parent`.
 *
 * @param {Array} commits commits with `hash`, `parents` and `subject`
 * @param {object} tip the commit main ends at
 * @returns {Array<{id: number, name: string|null, pull: boolean, parent: object|null, merge: object, commits: Array}>}
 */
export function assignBranches(commits, tip) {
  const byHash = new Map();
  for (const c of commits) byHash.set(c.hash, c);
  const assigned = new Set();
  const branches = [];

  // Claims the unassigned first-parent chain ending at `head`, newest first.
  // Parents outside the log (e.g. exported with --since) end the chain.
  const claimChain = (head, branch) => {
    const chain = [];
    for (let c = head; c && !assigned.has(c); c = byHash.get(c.parents[0])) {
      assigned.add(c);
      c.branch = branch;
      chain.push(c);
    }
    return chain;
  };

  // Chains are newest first, so popping the stack visits the oldest merge
  // first, and a branch's own merges before the next merge of its parent.
  const pending = claimChain(tip, null).filter(c => c.parents.length > 1);
  while (pending.length > 0) {
    const merge = pending.pop();
    const nested = [];
    for (const parentHash of merge.parents.slice(1)) {
      const head = byHash.get(parentHash);
      if (!head || assigned.has(head)) continue;
      const name = branchNameFromSubject(merge.subject);
      const branch = {
        id: branches.length,
        name,
        pull: isPull(name, merge.subject),
        parent: merge.branch,
        merge,
        commits: [],
      };
      branches.push(branch);
      merge.merged.push(branch);
      const chain = claimChain(head, branch);
      for (const c of chain) if (c.parents.length > 1) nested.push(c);
      branch.commits = chain.reverse();
    }
    for (const c of nested) pending.push(c);
  }
  return branches;
}
