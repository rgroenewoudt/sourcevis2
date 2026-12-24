// All Canvas 2D drawing. World pass (edges, beams, file dots, dir dots) under
// the camera transform; users and labels in screen space so they stay crisp
// and constant-size. File dots are batched into one fill() per
// color/alpha-band bucket to minimize state changes. All HUD text is DOM.

import { extColor, heatStep, HEAT_STEPS } from './colors.js';
import { getAvatar } from './avatars.js';
import { FILE_FLASH_S, FILE_DEATH_S } from './sim.js';
import { BEAM_S, HOVER_DIST } from './users.js';

const BG = '#0b0e14';
// Edge look by the level of the child dir; deeper dirs use the last.
const EDGES = [
  { style: 'rgba(170,190,225,0.42)', px: 2.6 },
  { style: 'rgba(170,190,225,0.32)', px: 1.9 },
  { style: 'rgba(170,190,225,0.24)', px: 1.4 },
  { style: 'rgba(170,190,225,0.18)', px: 1.1 },
];
const BRANCH_LABEL_COLOR = '#6ea8ff';
const DYING_COLOR = '224,64,64';
const GLOW_S = 3;          // colored glow around a file after a change
const GLOW_RADIUS = 4;     // in dot radii
const GLOW_SPRITE_PX = 64;
const DIM_FROM_S = 3;      // a file darkens from here ...
const DIM_UNTIL_S = 20;    // ... until here after its last change
const DIM_ALPHA = 0.6;
const DIM_STEPS = 6;
const DIR_TOUCH_LABEL_S = 4;
const MAX_DIR_LABELS = 120;
const DIR_LABEL_MIN_PX = 8;
const CLUSTER_LABEL_MIN_PX = 18;
const MAX_CHAIN_CHARS = 28;
// Font size by directory level; index 0 is a branch root, deeper dirs use the last.
const DIR_FONT_PX = [11, 16, 13, 11, 10, 9];
const AVATAR_PX = 22;
const USER_FONT_PX = 11;
const MIN_HOVER_PX = 40; // authors stay this far from their target when zoomed out
const PULSE_GROW = 0.35;
const TEXT_OUTLINE = 'rgba(11,14,20,0.85)';
const PICK_PX = 6; // how close the pointer must be to a dot
const BEAM_ALPHA = 0.75;
const BEAM_BEND = 0.12; // sideways bend as a fraction of the beam length
const BEAM_MAX_PX = 5;

/** Name of a dir including the dirs it is folded into, like `src/app/api`. */
function chainName(dir) {
  if (!dir.isFolded) return dir.name;
  const names = [dir.name];
  for (let d = dir; d.isFolded; d = d.parent) names.unshift(d.parent.name);
  const full = names.join('/');
  if (full.length <= MAX_CHAIN_CHARS || names.length < 3) return full;
  return `${names[0]}/…/${dir.name}`;
}

/** Rects are [x0, y0, x1, y1]. */
function overlapsAny(rect, others) {
  return others.some(r => rect[0] < r[2] && rect[2] > r[0] && rect[1] < r[3] && rect[3] > r[1]);
}

const glowSprites = new Map(); // color -> canvas

function glowSprite(color) {
  let sprite = glowSprites.get(color);
  if (!sprite) {
    sprite = document.createElement('canvas');
    sprite.width = sprite.height = GLOW_SPRITE_PX;
    const ctx = sprite.getContext('2d');
    const r = GLOW_SPRITE_PX / 2;
    // The gradient is a mask, so any CSS color format works.
    const mask = ctx.createRadialGradient(r, r, 0, r, r, r);
    mask.addColorStop(0, 'rgba(0,0,0,0.9)');
    mask.addColorStop(0.35, 'rgba(0,0,0,0.35)');
    mask.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = mask;
    ctx.fillRect(0, 0, GLOW_SPRITE_PX, GLOW_SPRITE_PX);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, GLOW_SPRITE_PX, GLOW_SPRITE_PX);
    glowSprites.set(color, sprite);
  }
  return sprite;
}

/** 0 = full color, DIM_STEPS = fully dimmed. */
function dimStep(age) {
  const t = (age - DIM_FROM_S) / (DIM_UNTIL_S - DIM_FROM_S);
  return Math.round(Math.min(1, Math.max(0, t)) * DIM_STEPS);
}

export class Renderer {
  constructor(canvas, camera) {
    this.canvas = canvas;
    this.camera = camera;
    this.ctx = canvas.getContext('2d');
    this.dpr = 1;
    this.heatmap = false; // color files by number of changes instead of extension
    this.labels = []; // {dir, rect} of the directory labels in the last frame
    this.resize();
  }

  resize() {
    this.dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    this.canvas.width = Math.max(1, Math.round(w * this.dpr));
    this.canvas.height = Math.max(1, Math.round(h * this.dpr));
    this.camera.setViewport(w, h);
  }

  /** File dot radius in world units. */
  dotRadius() {
    return Math.max(3, 1.4 / this.camera.scale);
  }

  /** The file or directory drawn at a screen position in the last frame, or null. */
  pick(sim, sx, sy) {
    const label = this.labels.find(({ rect: r }) => sx >= r[0] && sx <= r[2] && sy >= r[1] && sy <= r[3]);
    if (label) return { dir: label.dir };
    const [x, y] = this.camera.screenToWorld(sx, sy);
    const reach = Math.max(this.dotRadius(), PICK_PX / this.camera.scale);
    let best = null;
    let bestDist = reach;
    for (const dir of sim.allDirs()) {
      const dirDist = Math.hypot(dir.x - x, dir.y - y);
      if (dirDist > dir.radius + reach) continue;
      if (dirDist < bestDist && !dir.isPassThrough) {
        best = { dir };
        bestDist = dirDist;
      }
      for (const file of dir.files.values()) {
        if (sim.animNow < file.arriveWall) continue;
        const dist = Math.hypot(file.x - x, file.y - y);
        if (dist < bestDist) {
          best = { dir, file };
          bestDist = dist;
        }
      }
    }
    return best;
  }

  draw(sim, wallNow) {
    const ctx = this.ctx;
    const cam = this.camera;
    const dpr = this.dpr;
    const s = cam.scale;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, cam.viewW, cam.viewH);

    // View AABB in world coords, with margin, for culling.
    const halfW = cam.viewW / 2 / s;
    const halfH = cam.viewH / 2 / s;
    const vMinX = cam.x - halfW - 50, vMaxX = cam.x + halfW + 50;
    const vMinY = cam.y - halfH - 50, vMaxY = cam.y + halfH + 50;
    const dirVisible = (d) =>
      d.x + d.radius > vMinX && d.x - d.radius < vMaxX &&
      d.y + d.radius > vMinY && d.y - d.radius < vMaxY;

    // ---- world space ----
    ctx.setTransform(
      s * dpr, 0, 0, s * dpr,
      dpr * (cam.viewW / 2 - cam.x * s),
      dpr * (cam.viewH / 2 - cam.y * s)
    );

    // 1. Directory edges, one batched path per look.
    const edgePaths = EDGES.map(() => new Path2D());
    for (const d of sim.allDirs()) {
      if (!d.parent) continue;
      if (!dirVisible(d) && !dirVisible(d.parent)) continue;
      const path = edgePaths[Math.min(Math.max(d.level, 1), EDGES.length) - 1];
      path.moveTo(d.parent.x, d.parent.y);
      path.lineTo(d.x, d.y);
    }
    EDGES.forEach(({ style, px }, i) => {
      ctx.strokeStyle = style;
      ctx.lineWidth = px / s;
      ctx.stroke(edgePaths[i]);
    });

    // Extra hover distance, in world units per unit of the user's own offset.
    const hover = Math.max(0, MIN_HOVER_PX / (HOVER_DIST * s) - 1);
    const userX = (u) => u.x + u.offsetX * hover;
    const userY = (u) => u.y + u.offsetY * hover;

    // 2. Beams: a curve in the author color per touched dir, wider for more
    //    files, faint at the author and fading with age.
    ctx.lineCap = 'round';
    for (const b of sim.beams) {
      const age = wallNow - b.bornWall;
      const p = age / BEAM_S;
      if (p >= 1) continue;
      const grow = Math.min(1, p / 0.3);
      const ux = userX(b.user);
      const uy = userY(b.user);
      const dx = b.dir.x - ux, dy = b.dir.y - uy;
      // First `grow` part of the quadratic curve from the author to the dir.
      const cx = ux + (dx / 2 - dy * BEAM_BEND) * grow;
      const cy = uy + (dy / 2 + dx * BEAM_BEND) * grow;
      const side = 2 * BEAM_BEND * grow * (1 - grow);
      const ex = ux + dx * grow - dy * side;
      const ey = uy + dy * grow + dx * side;
      const gradient = ctx.createLinearGradient(ux, uy, ex, ey);
      gradient.addColorStop(0, b.user.beamTailColor);
      gradient.addColorStop(1, b.user.color);
      ctx.globalAlpha = BEAM_ALPHA * (p < 0.3 ? 1 : 1 - (p - 0.3) / 0.7);
      ctx.strokeStyle = gradient;
      ctx.lineWidth = Math.min(BEAM_MAX_PX, 1 + Math.log2(b.fileCount)) / s;
      ctx.beginPath();
      ctx.moveTo(ux, uy);
      ctx.quadraticCurveTo(cx, cy, ex, ey);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 3. File dots, bucketed by fillStyle. Also updates cached file world
    //    positions.
    const dotR = this.dotRadius();
    //    Files dim with age (not in the heatmap); recently changed ones flash and glow.
    const glows = []; // [file, color, strength]
    const dimmed = Array.from({ length: DIM_STEPS + 1 }, () => new Map());
    const overlay = new Map(); // dying files and flashes
    const pushDot = (buckets, style, x, y) => { // buckets: fillStyle -> [x, y, ...]
      let arr = buckets.get(style);
      if (!arr) buckets.set(style, arr = []);
      arr.push(x, y);
    };
    for (const dir of sim.allDirs()) {
      if (dir.files.size === 0 || !dirVisible(dir)) continue;
      for (const file of dir.files.values()) {
        const { x, y } = sim.fileWorldPos(file);
        if (wallNow < file.arriveWall) continue;
        const age = wallNow - file.lastActionWall;
        if (file.state === 'dying') {
          const fade = Math.max(0, 1 - age / FILE_DEATH_S);
          pushDot(overlay, `rgba(${DYING_COLOR},${(Math.round(fade * 8) / 8).toFixed(3)})`, x, y);
        } else {
          const color = this.heatmap
            ? HEAT_STEPS[heatStep(file.changeCount)].color
            : file.color || (file.color = extColorOf(file));
          pushDot(dimmed[this.heatmap ? 0 : dimStep(age)], color, x, y);
          if (age >= 0 && age < GLOW_S) glows.push([file, color, 1 - age / GLOW_S]);
          if (age >= 0 && age < FILE_FLASH_S) {
            const flash = Math.round((1 - age / FILE_FLASH_S) * 8) / 8;
            if (flash > 0) pushDot(overlay, `rgba(255,255,255,${flash.toFixed(3)})`, x, y);
          }
        }
      }
    }
    const TAU = Math.PI * 2;
    const fillDots = (buckets) => {
      for (const [style, pts] of buckets) {
        ctx.fillStyle = style;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i += 2) {
          ctx.moveTo(pts[i] + dotR, pts[i + 1]);
          ctx.arc(pts[i], pts[i + 1], dotR, 0, TAU);
        }
        ctx.fill();
      }
    };
    const glowR = dotR * GLOW_RADIUS;
    for (const [file, color, strength] of glows) {
      ctx.globalAlpha = strength;
      ctx.drawImage(glowSprite(color), file.x - glowR, file.y - glowR, glowR * 2, glowR * 2);
    }
    for (let step = DIM_STEPS; step >= 0; step--) { // brightest on top
      ctx.globalAlpha = 1 - (1 - DIM_ALPHA) * step / DIM_STEPS;
      fillDots(dimmed[step]);
    }
    ctx.globalAlpha = 1;
    fillDots(overlay);

    // 4. Directory center dots.
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath();
    for (const d of sim.allDirs()) {
      if (!dirVisible(d)) continue;
      ctx.moveTo(d.x + 2 / s, d.y);
      ctx.arc(d.x, d.y, 2 / s, 0, TAU);
    }
    ctx.fill();

    // ---- screen space ----
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 5. Author positions and names, needed first so directory labels can stay
    //    clear of them. The most recently active author wins when names overlap.
    const userFont = `${USER_FONT_PX}px system-ui, sans-serif`;
    ctx.font = userFont;
    const shown = [];
    for (const u of sim.users.values()) {
      if (u.alpha < 0.02) continue;
      const [sx, sy] = cam.worldToScreen(userX(u), userY(u));
      if (sx < -60 || sx > cam.viewW + 60 || sy < -60 || sy > cam.viewH + 60) continue;
      shown.push({ u, sx, sy, half: AVATAR_PX / 2 * (1 + PULSE_GROW * u.pulse), hasName: false });
    }
    shown.sort((a, b) => b.u.lastCommitWall - a.u.lastCommitWall);
    const nameRects = [];
    for (const e of shown) {
      const w = ctx.measureText(e.u.name).width;
      const x0 = e.sx - w / 2, y0 = e.sy + e.half + 5;
      const rect = [x0, y0, x0 + w, y0 + USER_FONT_PX];
      e.hasName = !overlapsAny(rect, nameRects);
      if (e.hasName) nameRects.push(rect);
    }
    const userRects = [...nameRects];
    for (const { sx, sy, half } of shown) {
      userRects.push([sx - half - 4, sy - half - 4, sx + half + 4, sy + half + 4]);
    }

    // 6. Directory labels: persistent names above each cluster, sized by
    //    depth and faded by on-screen size, so the tree structure reads even when
    //    playback is paused. Dirs with child dirs name their whole cluster
    //    (label above the subtree's bounding circle); leaf dirs label their
    //    own file ring. Recently touched dirs flash bright (and get a label
    //    even below the size threshold), then fade back; they win the label
    //    cap and collision placement, then the largest clusters. Branch names
    //    come first and are the only ones that may touch an author.
    const dirLabelCandidates = [];
    for (const d of sim.allDirs()) {
      if (!d.name) continue; // main root
      if (d.isPassThrough) continue; // named by the dir folded into it
      const isBranch = !d.parent;
      if (d.blend > 0 && !isBranch) continue; // the merge target labels these
      const cluster = isBranch || d.dirs.size > 0;
      // Anchor: top-center of the cluster's exact subtree AABB, or of the
      // dir's own file ring for leaf dirs.
      const ax = cluster ? (d.subMinX + d.subMaxX) / 2 : d.x;
      const topY = cluster ? d.subMinY : d.y - d.radius;
      const ext = cluster
        ? Math.max(d.subMaxX - d.subMinX, d.subMaxY - d.subMinY) / 2
        : d.radius;
      if (ax + ext < vMinX || ax - ext > vMaxX || topY + 2 * ext < vMinY || topY > vMaxY) continue;
      const touched = wallNow - d.touchWall < DIR_TOUCH_LABEL_S;
      const minPx = isBranch ? 0 : cluster ? CLUSTER_LABEL_MIN_PX : DIR_LABEL_MIN_PX;
      if (ext * s < minPx && !touched) continue;
      dirLabelCandidates.push({ d, cluster, isBranch, ax, topY, ext, minPx, name: chainName(d) });
    }
    dirLabelCandidates.sort((a, b) => {
      if (a.isBranch !== b.isBranch) return a.isBranch ? -1 : 1;
      const ta = wallNow - a.d.touchWall < DIR_TOUCH_LABEL_S;
      const tb = wallNow - b.d.touchWall < DIR_TOUCH_LABEL_S;
      if (ta !== tb) return ta ? -1 : 1;
      if (ta) return b.d.touchWall - a.d.touchWall;
      return b.ext - a.ext;
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = TEXT_OUTLINE;
    ctx.lineWidth = 3;
    let fontPx = 0;
    this.labels = [];
    const drawnRects = []; // [x0, y0, x1, y1] of placed labels, larger dirs first
    for (const c of dirLabelCandidates) {
      if (drawnRects.length >= MAX_DIR_LABELS) break;
      const { d, cluster, isBranch, ax, topY, ext, minPx, name } = c;
      const px = ext * s;
      const size = DIR_FONT_PX[Math.min(d.level, DIR_FONT_PX.length - 1)];
      if (size !== fontPx) {
        ctx.font = `${size}px system-ui, sans-serif`;
        fontPx = size;
      }
      const [sx, sy] = cam.worldToScreen(ax, topY);
      const w = ctx.measureText(name).width;
      const x0 = sx - w / 2, y1 = sy - 3;
      const rect = [x0, y1 - (size + 1), x0 + w, y1];
      if (overlapsAny(rect, drawnRects) || (!isBranch && overlapsAny(rect, userRects))) continue;
      drawnRects.push(rect);
      this.labels.push({ dir: d, rect });
      const base = px >= minPx ? Math.min(cluster ? 0.8 : 0.7, 0.45 + px / 150) : 0;
      const age = wallNow - d.touchWall;
      const touchAlpha = age < DIR_TOUCH_LABEL_S ? (1 - age / DIR_TOUCH_LABEL_S) * 0.9 : 0;
      ctx.globalAlpha = isBranch ? 0.95 * (1 - d.blend) : Math.max(base, touchAlpha);
      ctx.strokeText(name, sx, y1);
      ctx.fillStyle = isBranch ? BRANCH_LABEL_COLOR : '#fff';
      ctx.fillText(name, sx, y1);
    }
    ctx.globalAlpha = 1;

    // 7. Users: avatar + colored ring + name, constant screen size. The dark
    //    outline keeps them readable on top of dots, beams and labels. The most
    //    recently active author is on top.
    ctx.font = userFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const { u, sx, sy, half, hasName } of shown.reverse()) {
      const avatar = getAvatar(u.key, u.email, u.initials, u.color);
      ctx.globalAlpha = u.alpha;
      ctx.beginPath();
      ctx.arc(sx, sy, half + 4, 0, TAU);
      ctx.fillStyle = TEXT_OUTLINE;
      ctx.fill();
      ctx.drawImage(avatar, sx - half, sy - half, half * 2, half * 2);
      ctx.beginPath();
      ctx.arc(sx, sy, half + 1, 0, TAU);
      ctx.strokeStyle = u.color;
      ctx.lineWidth = 2;
      ctx.stroke();
      if (hasName) {
        ctx.strokeStyle = TEXT_OUTLINE;
        ctx.lineWidth = 3;
        ctx.strokeText(u.name, sx, sy + half + 5);
        ctx.fillStyle = 'rgb(235,240,248)';
        ctx.fillText(u.name, sx, sy + half + 5);
      }
      ctx.globalAlpha = 1;
    }
  }
}

// Lazy per-file color cache (avoids re-hashing the extension every frame).
function extColorOf(file) {
  return extColor(file.ext);
}
