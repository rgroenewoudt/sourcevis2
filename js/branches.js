// Branch reconstruction from commit parents. Git does not record which branch
// a commit was made on, so it is derived: main is the first-parent chain from
// the tip, and every merge introduces the commits reachable through its other
// parents that no older merge already introduced.

const MERGE_NAME_RES = [
  /^Merge (?:remote-tracking )?branch '(?:origin\/)?([^']+)'/,
  /^Merge pull request #\d+ from [^/\s]+\/(\S+)/,
  /^Merge pull request \d+ from (\S+)/,
  /^Merged (PR \d+)/,
];

/** Branch name from a merge commit subject, or null when it has none. */
export function branchNameFromSubject(subject) {
  for (const re of MERGE_NAME_RES) {
    const m = re.exec(subject);
    if (m) return m[1];
  }
  return null;
}

/**
 * Set `commit.branch` on every commit (null = main) and return the branches.
 * A branch that merged into another branch has that branch as its `parent`.
 *
 * @param {Array} commits commits with `hash`, `parents` and `subject`
 * @param {object} tip the commit main ends at
 * @returns {Array<{id: number, name: string|null, parent: object|null, merge: object, commits: Array}>}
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
      const branch = {
        id: branches.length,
        name: branchNameFromSubject(merge.subject),
        parent: merge.branch,
        merge,
        commits: [],
      };
      branches.push(branch);
      const chain = claimChain(head, branch);
      for (const c of chain) if (c.parents.length > 1) nested.push(c);
      branch.commits = chain.reverse();
    }
    for (const c of nested) pending.push(c);
  }
  return branches;
}
