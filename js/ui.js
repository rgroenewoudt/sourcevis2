// DOM layer: controls, HUD, legend, empty state, drag-drop, toasts.
// Communicates upward only via the callbacks passed to initUI.

const TOOLTIP_GAP = 14; // distance from the pointer
const WEEK_S = 7 * 86400;
const ACTIVITY_BAR_PX = 3; // minimum width of a bar, including the gap
const ACTIVITY_COLOR = 'rgba(110,168,255,0.55)';
const YEAR_LABEL_PX = 32; // minimum room for one year label on the timeline

const GIT_COMMAND = 'git log --since=5.years --pretty=format:"%H|%P|%at|%aN|%aE|%s" --name-status --diff-merges=first-parent --reverse > gitlog.txt';

/** Files in a dir and everything below it. */
function countFiles(dir) {
  let count = dir.files.size;
  for (const child of dir.dirs.values()) count += countFiles(child);
  return count;
}

export function initUI({ onFile, onPlayPause, onSpeed, onSeek, onFollow, onShowBranches, onHeatmap, onAuthorsChange }) {
  const $ = (id) => document.getElementById(id);
  const emptyState = $('empty-state');
  const fileInput = $('file-input');
  const parseProgress = $('parse-progress');
  const parseFill = $('parse-progress-fill');
  const parseStatus = $('parse-status');
  const controls = $('controls');
  const hud = $('hud');
  const btnPlay = $('btn-play');
  const speedSelect = $('speed-select');
  const seek = $('seek');
  const timeline = $('timeline');
  const activity = $('activity');
  const yearTicks = $('year-ticks');
  const btnFollow = $('btn-follow');
  const showBranches = $('show-branches');
  const btnAuthors = $('btn-authors');
  const authorsPanel = $('authors-panel');
  const authorsList = $('authors-list');
  const btnLoad = $('btn-load');
  const hudDate = $('hud-date');
  const hudPace = $('hud-pace');
  const hudCounts = $('hud-counts');
  const legendEl = $('legend');
  const toastEl = $('toast');
  const tooltip = $('tooltip');
  const tooltipTitle = $('tooltip-title');
  const tooltipDetail = $('tooltip-detail');

  $('git-command').textContent = GIT_COMMAND;
  $('btn-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(GIT_COMMAND);
      toast('Command copied');
    } catch {
      toast('Copy failed — select the text manually');
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) onFile(fileInput.files[0]);
    fileInput.value = '';
  });

  // Full-page drag & drop (works before and after a log is loaded).
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (--dragDepth <= 0) {
      dragDepth = 0;
      document.body.classList.remove('dragging');
    }
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const file = e.dataTransfer?.files?.[0];
    if (file) onFile(file);
  });

  // Authors panel: unchecked authors get their commits skipped.
  const authorChecks = new Map(); // key -> checkbox
  function emitAuthorsChange() {
    const excluded = [];
    for (const [key, cb] of authorChecks) {
      cb.closest('.author-row').classList.toggle('excluded', !cb.checked);
      if (!cb.checked) excluded.push(key);
    }
    btnAuthors.classList.toggle('active', excluded.length > 0);
    onAuthorsChange(excluded);
  }
  btnAuthors.addEventListener('click', (e) => {
    e.stopPropagation();
    authorsPanel.classList.toggle('hidden');
  });
  authorsPanel.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => authorsPanel.classList.add('hidden'));
  $('authors-all').addEventListener('click', () => {
    for (const cb of authorChecks.values()) cb.checked = true;
    emitAuthorsChange();
  });
  $('authors-none').addEventListener('click', () => {
    for (const cb of authorChecks.values()) cb.checked = false;
    emitAuthorsChange();
  });

  btnPlay.addEventListener('click', onPlayPause);
  const getSpeed = () => parseFloat(speedSelect.value);
  speedSelect.addEventListener('change', () => onSpeed(getSpeed()));
  btnFollow.addEventListener('click', onFollow);
  const getShowBranches = () => showBranches.getAttribute('aria-pressed') === 'true';
  showBranches.addEventListener('click', () => {
    showBranches.setAttribute('aria-pressed', String(!getShowBranches()));
    onShowBranches(getShowBranches());
  });
  const btnHeatmap = $('btn-heatmap');
  btnHeatmap.addEventListener('click', () => {
    const on = btnHeatmap.getAttribute('aria-pressed') !== 'true';
    btnHeatmap.setAttribute('aria-pressed', String(on));
    $('legend-title').classList.toggle('hidden', !on);
    onHeatmap(on);
  });
  btnLoad.addEventListener('click', () => fileInput.click());

  let seekDragging = false;
  seek.addEventListener('pointerdown', () => { seekDragging = true; });
  seek.addEventListener('pointerup', () => { seekDragging = false; });
  seek.addEventListener('input', () => onSeek(seek.valueAsNumber / 10000));
  seek.addEventListener('change', () => { seekDragging = false; onSeek(seek.valueAsNumber / 10000); });

  // Year ticks: one per January 1st (local time, like the HUD date).
  let timeRange = null; // {min, max} in unix seconds
  function renderYearTicks() {
    yearTicks.innerHTML = '';
    if (!timeRange || timeRange.max <= timeRange.min) return;
    const { min, max } = timeRange;
    const span = max - min;
    const firstYear = new Date(min * 1000).getFullYear() + 1;
    const lastYear = new Date(max * 1000).getFullYear();
    const yearPx = timeline.clientWidth * (365.25 * 86400) / span;
    const labelStep = [1, 2, 5, 10, 20, 50].find(s => s * yearPx >= YEAR_LABEL_PX) ?? 100;
    for (let year = firstYear; year <= lastYear; year++) {
      const fraction = (new Date(year, 0, 1).getTime() / 1000 - min) / span;
      const tick = document.createElement('button');
      tick.title = `Jump to ${year}`;
      tick.tabIndex = -1; // the slider itself is the keyboard control
      tick.style.left = `${fraction * 100}%`;
      tick.style.width = `${Math.min(yearPx, YEAR_LABEL_PX)}px`;
      if (year % labelStep === 0) tick.textContent = year;
      // Keep focus off the tick, so Space still toggles play/pause.
      tick.addEventListener('mousedown', (e) => e.preventDefault());
      tick.addEventListener('click', () => {
        seek.valueAsNumber = Math.round(fraction * 10000);
        onSeek(fraction);
      });
      yearTicks.appendChild(tick);
    }
  }
  // Histogram of commits over time: one bar per week, or per few weeks when
  // there is no room for that.
  let commitTimes = []; // unix seconds, ascending
  let activityBars = { seconds: 1, counts: [] };
  function renderActivity() {
    const dpr = window.devicePixelRatio || 1;
    const width = activity.clientWidth, height = activity.clientHeight;
    activity.width = Math.round(width * dpr);
    activity.height = Math.round(height * dpr);
    activityBars = { seconds: 1, counts: [] };
    if (!timeRange || timeRange.max <= timeRange.min || width <= 0) return;
    const { min, max } = timeRange;
    const weekPx = width * WEEK_S / (max - min);
    const seconds = WEEK_S * Math.ceil(ACTIVITY_BAR_PX / weekPx);
    const counts = new Array(Math.floor((max - min) / seconds) + 1).fill(0);
    for (const time of commitTimes) counts[Math.floor((time - min) / seconds)]++;
    activityBars = { seconds, counts };

    const highest = counts.reduce((a, b) => Math.max(a, b), 1);
    const barPx = width * seconds / (max - min);
    const ctx = activity.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.fillStyle = ACTIVITY_COLOR;
    counts.forEach((count, i) => {
      if (count === 0) return;
      const h = Math.max(1, count / highest * height);
      ctx.fillRect(i * barPx, height - h, Math.min(barPx, width - i * barPx) - 1, h);
    });
  }
  timeline.addEventListener('pointermove', (e) => {
    const { left, width } = activity.getBoundingClientRect();
    const fraction = (e.clientX - left) / width;
    const { seconds, counts } = activityBars;
    if (!timeRange || fraction < 0 || fraction > 1 || counts.length === 0) return;
    const bar = Math.min(counts.length - 1, Math.floor(fraction * (timeRange.max - timeRange.min) / seconds));
    const start = dateFmt.format(new Date((timeRange.min + bar * seconds) * 1000));
    const weeks = seconds / WEEK_S;
    seek.title = `${counts[bar].toLocaleString()} commits in the ${weeks > 1 ? `${weeks} weeks` : 'week'} from ${start}`;
  });

  let timelineWidth = 0;
  new ResizeObserver(() => {
    if (timeline.clientWidth === timelineWidth) return;
    timelineWidth = timeline.clientWidth;
    renderYearTicks();
    renderActivity();
  }).observe(timeline);

  let toastTimer = null;
  function toast(msg, ms = 3500) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  const feedEl = $('feed');
  const feedRows = new Map(); // feed line -> element
  function createFeedRow({ commit, user, fileCount }) {
    const row = document.createElement('div');
    row.className = 'feed-line';
    row.style.borderColor = user.color;
    const files = `${fileCount.toLocaleString()} file${fileCount === 1 ? '' : 's'}`;
    const subject = document.createElement('div');
    subject.className = 'feed-subject';
    subject.textContent = commit.subject || files;
    const meta = document.createElement('div');
    meta.className = 'feed-meta';
    meta.textContent = commit.subject ? `${user.name} · ${files}` : user.name;
    row.append(subject, meta);
    return row;
  }

  let lastLegendKey = '';
  const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  /** Show what `renderer.pick()` found next to the pointer; null hides it. */
  function setTooltip(target, x, y) {
    tooltip.classList.toggle('hidden', !target);
    if (!target) return;
    const { dir, file } = target;
    let title, detail;
    if (file) {
      const c = file.lastCommit;
      title = dir.path ? `${dir.path}/${file.name}` : file.name;
      const changes = `${file.changeCount.toLocaleString()} change${file.changeCount === 1 ? '' : 's'}`;
      detail = [`${c.authorName} · ${dateFmt.format(new Date(c.time * 1000))} · ${changes}`, c.subject].filter(Boolean).join('\n');
    } else {
      title = dir.path || dir.title || '/';
      detail = `${countFiles(dir).toLocaleString()} files`;
    }
    if (tooltipTitle.textContent !== title) tooltipTitle.textContent = title;
    if (tooltipDetail.textContent !== detail) tooltipDetail.textContent = detail;
    const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
    const left = x + TOOLTIP_GAP + w > window.innerWidth ? x - TOOLTIP_GAP - w : x + TOOLTIP_GAP;
    const top = y + TOOLTIP_GAP + h > window.innerHeight ? y - TOOLTIP_GAP - h : y + TOOLTIP_GAP;
    tooltip.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, top)}px)`;
  }

  return {
    toast,
    setTooltip,
    /** Called every frame: adds and removes rows and updates their fade. */
    setFeed(feed, wallNow) {
      for (const [line, row] of feedRows) {
        if (feed.lines.includes(line)) continue;
        row.remove();
        feedRows.delete(line);
      }
      for (const line of feed.lines) {
        let row = feedRows.get(line);
        if (!row) {
          row = createFeedRow(line);
          feedRows.set(line, row);
          feedEl.appendChild(row);
        }
        row.style.opacity = feed.alpha(line, wallNow).toFixed(2);
      }
    },
    getSpeed,
    getShowBranches,
    showEmptyState(show) {
      emptyState.classList.toggle('hidden', !show);
      controls.classList.toggle('hidden', show);
      hud.classList.toggle('hidden', show);
    },
    setParseProgress(fraction) {
      if (fraction === null) {
        parseProgress.classList.add('hidden');
        parseStatus.textContent = '';
        return;
      }
      parseProgress.classList.remove('hidden');
      parseFill.style.width = `${Math.round(fraction * 100)}%`;
      parseStatus.textContent = `Parsing… ${Math.round(fraction * 100)}%`;
    },
    setDate(unixSeconds) {
      hudDate.textContent = dateFmt.format(new Date(unixSeconds * 1000));
    },
    /** Shown only while a quiet period plays faster. */
    setPace(factor) {
      hudPace.textContent = factor >= 1.5 ? `▸▸ quiet period, ${Math.round(factor)}× faster` : '';
    },
    setCounts(files, authors) {
      hudCounts.textContent = `${files.toLocaleString()} files · ${authors.toLocaleString()} authors`;
    },
    /** entries: [{label, color, count}] — cheap diff: only rewrite when ranking changes. */
    setLegend(entries) {
      const key = entries.map(e => `${e.label}:${e.count}`).join(',');
      if (key === lastLegendKey) return;
      lastLegendKey = key;
      legendEl.innerHTML = '';
      for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'legend-row';
        const dot = document.createElement('span');
        dot.className = 'legend-dot';
        dot.style.background = e.color;
        const label = document.createElement('span');
        label.textContent = e.label;
        const count = document.createElement('span');
        count.className = 'legend-count';
        count.textContent = e.count.toLocaleString();
        row.append(dot, label, count);
        legendEl.appendChild(row);
      }
    },
    setSeek(fraction) {
      if (!seekDragging) seek.valueAsNumber = Math.round(fraction * 10000);
    },
    /** times: unix seconds of all commits, ascending. */
    setCommitTimes(times) {
      commitTimes = times;
      timeRange = { min: times[0], max: times[times.length - 1] };
      renderYearTicks();
      renderActivity();
    },
    isSeekDragging: () => seekDragging,
    setPlaying(playing) {
      btnPlay.textContent = playing ? '⏸' : '▶';
      btnPlay.title = playing ? 'Pause' : 'Play';
    },
    setFollowMode(auto) {
      btnFollow.classList.toggle('active', auto);
    },
    /** authors: [{key, name, count}] sorted by descending commit count. */
    setAuthors(authors) {
      authorChecks.clear();
      authorsList.innerHTML = '';
      authorsPanel.classList.add('hidden');
      btnAuthors.classList.remove('active');
      for (const a of authors) {
        const row = document.createElement('label');
        row.className = 'author-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.addEventListener('change', emitAuthorsChange);
        const name = document.createElement('span');
        name.className = 'author-name';
        name.textContent = a.name;
        name.title = a.name;
        const count = document.createElement('span');
        count.className = 'author-count';
        count.textContent = a.count.toLocaleString();
        row.append(cb, name, count);
        authorsList.appendChild(row);
        authorChecks.set(a.key, cb);
      }
    },
  };
}
