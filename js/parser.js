// Git log parsing. Two formats, auto-detected:
//
// 1. "git" — output of:
//      git log --pretty=format:"%H|%P|%at|%an|%ae|%s" --name-status
//        --diff-merges=first-parent --reverse
//    i.e. per commit a `hash|parents|timestamp|name|email|subject` header
//    followed by --name-status lines (A/M/D/T/R<n>/C<n>, tab-separated).
//    The short header `%at|%an|%ae` also works, but has no branch info.
//
// 2. "gource" — Gource's custom log format:
//      timestamp|username|A/M/D|/path/to/file[|colour]
//
// Parsing is tolerant: CRLF stripped, unrecognized lines counted and skipped,
// commits with no file lines (merges) accepted. Chunked so huge logs never
// block the UI.

import { assignBranches } from './branches.js';

const CHUNK_LINES = 20000;

const GIT_HEADER_RE = /^(\d{6,})\|(.*)\|([^|]*)$/;      // ts | name (may contain |) | email
// hash | parents | ts | name (may contain |) | email | subject (may contain |)
const GRAPH_HEADER_RE = /^([0-9a-f]{40,64})\|([0-9a-f ]*)\|(\d+)\|(.*?)\|([^|\s]*@[^|\s]*|)\|(.*)$/;
// Same, for an email without @. The name cannot contain | here.
const GRAPH_HEADER_PLAIN_EMAIL_RE = /^([0-9a-f]{40,64})\|([0-9a-f ]*)\|(\d+)\|([^|]*)\|([^|]*)\|(.*)$/;
const STATUS_RE = /^([AMDT])\t(.+)$/;
const RENAME_RE = /^R\d*\t([^\t]+)\t(.+)$/;
const COPY_RE = /^C\d*\t[^\t]+\t(.+)$/;
const GOURCE_RE = /^(\d+)\|([^|]*)\|([AMD])\|(.+?)(?:\|#?[0-9A-Fa-f]{6})?$/;

/** Decode a log file: UTF-8, or UTF-16 with a BOM (as Windows PowerShell 5.1 writes). */
export function decodeLog(buffer) {
  const [b0, b1] = new Uint8Array(buffer);
  let encoding = 'utf-8';
  if (b0 === 0xff && b1 === 0xfe) encoding = 'utf-16le';
  else if (b0 === 0xfe && b1 === 0xff) encoding = 'utf-16be';
  return new TextDecoder(encoding).decode(buffer);
}

/** Unquote git's C-style quoted paths ("with \t, \", \\ and \NNN octal escapes). */
export function unquoteGitPath(path) {
  if (path.length < 2 || path[0] !== '"' || path[path.length - 1] !== '"') return path;
  const inner = path.slice(1, -1);
  try {
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch !== '\\') {
        // Non-escaped chars are ASCII in git's quoted form; charCodeAt is safe.
        bytes.push(inner.charCodeAt(i));
        continue;
      }
      const next = inner[++i];
      if (next >= '0' && next <= '7') {
        // up to 3 octal digits
        let oct = next;
        while (oct.length < 3 && inner[i + 1] >= '0' && inner[i + 1] <= '7') oct += inner[++i];
        bytes.push(parseInt(oct, 8));
      } else {
        const map = { t: 9, n: 10, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
        bytes.push(map[next] ?? next.charCodeAt(0));
      }
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
  } catch {
    return path;
  }
}

function detectFormat(lines) {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (GOURCE_RE.test(line)) return 'gource';
    if (GIT_HEADER_RE.test(line)) return 'git';
    return 'git'; // unknown first line: assume git, tolerant parser will skip it
  }
  return 'git';
}

function normalizePath(p) {
  p = unquoteGitPath(p);
  if (p.startsWith('./')) p = p.slice(2);
  if (p.startsWith('/')) p = p.slice(1);
  return p;
}

/** True for a git log exported without --reverse. */
function isNewestFirst(commits) {
  const seen = new Set();
  const awaitedParents = new Set();
  for (const c of commits) {
    if (!c.hash) continue;
    if (awaitedParents.has(c.hash)) return true;
    seen.add(c.hash);
    const parent = c.parents[0];
    if (seen.has(parent)) return false;
    if (parent) awaitedParents.add(parent);
  }
  return commits.length > 1 && commits[0].time > commits[commits.length - 1].time;
}

/**
 * Make commit times non-decreasing while keeping the log order. Author dates
 * can jump back or forward (rebase, cherry-pick, wrong clock), but changes only
 * apply correctly in log order. The longest non-decreasing run of times stays
 * as it is; every other commit gets the time of the one before it.
 */
function fixTimes(commits) {
  const tails = []; // tails[n]: index of the lowest time that ends a run of n + 1
  const previous = []; // index of the commit before this one in its run
  for (let i = 0; i < commits.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (commits[tails[mid]].time > commits[i].time) hi = mid;
      else lo = mid + 1;
    }
    previous.push(lo > 0 ? tails[lo - 1] : -1);
    tails[lo] = i;
  }
  const kept = new Set();
  let time = 0;
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = previous[i]) {
    kept.add(i);
    time = commits[i].time; // ends at the first kept commit
  }
  commits.forEach((c, i) => {
    if (kept.has(i)) time = c.time;
    else c.time = time;
  });
}

/**
 * @param {string} text raw log file contents
 * @param {(fraction: number) => void} [onProgress]
 * @returns {Promise<{commits, branches, minTime, maxTime, format, skippedLines}>}
 *
 * With the full git header, each commit also has `hash`, `parents`, `subject`
 * `branch` (null = main) and `merged` (branches it introduces). A merge lists its diff against its first parent
 * in `mergeChanges`, not in `changes`: the merged commits already carry those
 * changes themselves.
 */
export async function parseLog(text, onProgress) {
  const lines = text.split('\n');
  const format = detectFormat(lines.slice(0, 50));
  const commits = [];
  let skippedLines = 0;
  let current = null; // git format: commit being assembled
  let currentChanges = null; // where its status lines go

  for (let start = 0; start < lines.length; start += CHUNK_LINES) {
    const end = Math.min(start + CHUNK_LINES, lines.length);
    for (let i = start; i < end; i++) {
      let line = lines[i];
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.trim()) continue;

      if (format === 'gource') {
        const m = GOURCE_RE.exec(line);
        if (!m) { skippedLines++; continue; }
        const time = parseInt(m[1], 10);
        const name = m[2] || 'unknown';
        // Group consecutive same-time/same-user lines into one commit.
        if (!current || current.time !== time || current.authorName !== name) {
          current = { time, authorName: name, authorEmail: '', changes: [] };
          commits.push(current);
        }
        current.changes.push({ action: m[3], path: normalizePath(m[4]) });
        continue;
      }

      // git format
      const g = GRAPH_HEADER_RE.exec(line) ?? GRAPH_HEADER_PLAIN_EMAIL_RE.exec(line);
      if (g) {
        current = {
          time: parseInt(g[3], 10),
          authorName: g[4].trim() || 'unknown',
          authorEmail: g[5].trim(),
          changes: [],
          hash: g[1],
          parents: g[2] ? g[2].split(' ') : [],
          subject: g[6],
          branch: null,
          mergeChanges: [],
          merged: [],
        };
        currentChanges = current.parents.length > 1 ? current.mergeChanges : current.changes;
        commits.push(current);
        continue;
      }
      const h = GIT_HEADER_RE.exec(line);
      if (h) {
        current = {
          time: parseInt(h[1], 10),
          authorName: h[2].trim() || 'unknown',
          authorEmail: h[3].trim(),
          changes: [],
        };
        currentChanges = current.changes;
        commits.push(current);
        continue;
      }
      if (!current) { skippedLines++; continue; }
      let m;
      if ((m = STATUS_RE.exec(line))) {
        const action = m[1] === 'T' ? 'M' : m[1]; // typechange -> modify
        currentChanges.push({ action, path: normalizePath(m[2]) });
      } else if ((m = RENAME_RE.exec(line))) {
        currentChanges.push({ action: 'D', path: normalizePath(m[1]) });
        currentChanges.push({ action: 'A', path: normalizePath(m[2]) });
      } else if ((m = COPY_RE.exec(line))) {
        currentChanges.push({ action: 'A', path: normalizePath(m[1]) });
      } else {
        skippedLines++;
      }
    }
    if (onProgress) onProgress(end / lines.length);
    if (end < lines.length) await new Promise(r => setTimeout(r));
  }

  if (format === 'gource') {
    commits.sort((a, b) => a.time - b.time);
  } else {
    if (isNewestFirst(commits)) commits.reverse();
    fixTimes(commits);
  }
  const graph = commits.filter(c => c.hash);
  const branches = graph.length ? assignBranches(graph, graph[graph.length - 1]) : [];

  const minTime = commits.length ? commits[0].time : 0;
  const maxTime = commits.length ? commits[commits.length - 1].time : 0;
  return { commits, branches, minTime, maxTime, format, skippedLines };
}
