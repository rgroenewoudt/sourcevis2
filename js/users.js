// Author entities and change beams. Movement and fading are wall-clock
// driven so they look the same at every playback speed.

import { initials, hashString, withAlpha } from './colors.js';

export const USER_IDLE_S = 6.0;
const USER_ACTIVE_S = 2.0;
const USER_IDLE_ALPHA = 0.5;
const PULSE_S = 0.25;     // how long an author stays enlarged after a commit
const PULSE_RATE = 12;
export const USER_FADE_S = 3.0;
export const BEAM_S = 0.45;

const APPROACH = 4.0;   // steering acceleration factor
const DAMPING = 0.9;    // speed kept per 1/60 s
export const HOVER_DIST = 55;  // users hover beside their target, not on top of it

export class UserEntity {
  constructor(key, name, email, color) {
    this.key = key;
    this.name = name;
    this.email = email;
    this.color = color;
    this.beamTailColor = withAlpha(color, 0.1);
    this.initials = initials(name);
    // Stable per-user hover offset so simultaneous authors don't stack.
    const a = (hashString(key) % 628) / 100;
    this.offsetX = Math.cos(a) * HOVER_DIST;
    this.offsetY = Math.sin(a) * HOVER_DIST;
    this.x = 0;
    this.y = 0;
    this.vx = 0;
    this.vy = 0;
    this.targetX = 0;
    this.targetY = 0;
    this.hasPosition = false;
    this.alpha = 0;
    this.pulse = 0; // 0..1, enlarges the avatar right after a commit
    this.lastCommitWall = -Infinity;
    this.lastCommitSimTime = -Infinity;
  }

  setTarget(cx, cy) {
    this.targetX = cx + this.offsetX;
    this.targetY = cy + this.offsetY;
    if (!this.hasPosition) {
      // First appearance: spawn a bit further out and fly in.
      this.x = this.targetX + this.offsetX * 3;
      this.y = this.targetY + this.offsetY * 3;
      this.hasPosition = true;
    }
  }
}

/** One beam per directory a commit touches, whatever the number of files. */
export class Beam {
  constructor(user, dir, bornWall) {
    this.user = user;
    this.dir = dir;
    this.fileCount = 0;
    this.bornWall = bornWall;
  }
}

/** Opacity an author moves to after `idle` seconds without a commit. */
export function idleAlpha(idle) {
  if (idle < USER_ACTIVE_S) return 1;
  return idle <= USER_IDLE_S ? USER_IDLE_ALPHA : 0;
}

export function updateUsers(users, wallNow, dt) {
  const damping = DAMPING ** (dt * 60);
  const pulseStep = 1 - Math.exp(-PULSE_RATE * dt);
  for (const u of users.values()) {
    const idle = wallNow - u.lastCommitWall;
    const target = idleAlpha(idle);
    if (u.alpha < target) {
      u.alpha = Math.min(target, u.alpha + dt * 4);
    } else {
      u.alpha = Math.max(target, u.alpha - dt / USER_FADE_S);
    }
    u.pulse += ((idle < PULSE_S ? 1 : 0) - u.pulse) * pulseStep;
    if (u.alpha <= 0) continue;
    u.vx += (u.targetX - u.x) * APPROACH * dt;
    u.vy += (u.targetY - u.y) * APPROACH * dt;
    u.vx *= damping;
    u.vy *= damping;
    u.x += u.vx * dt;
    u.y += u.vy * dt;
  }
}

export function expireBeams(beams, wallNow) {
  for (let i = beams.length - 1; i >= 0; i--) {
    if (wallNow - beams[i].bornWall > BEAM_S) {
      beams[i] = beams[beams.length - 1];
      beams.pop();
    }
  }
}
