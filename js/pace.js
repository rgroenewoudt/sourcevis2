// Playback pace: quiet periods play faster than busy ones. The history is cut
// into slices, and a slice with far fewer commits than usual gets a factor
// above 1. The factor depends only on sim time, not on how playback got there.

const SLICES = 480;       // about one per second of playback at 1x
const SMOOTH_SLICES = 2;  // neighbors on each side that count along
const QUIET_FRACTION = 0.3; // of the typical number of commits per slice
const MAX_FACTOR = 6;

export class Pace {
  /** times: unix seconds of the commits that are visible on screen. */
  constructor(times, minTime, maxTime) {
    this.minTime = minTime;
    this.sliceSeconds = (maxTime - minTime) / SLICES;
    this.factors = new Array(SLICES).fill(1);
    if (times.length === 0 || this.sliceSeconds <= 0) return;

    const counts = new Array(SLICES).fill(0);
    for (const t of times) counts[Math.min(SLICES - 1, Math.floor((t - minTime) / this.sliceSeconds))]++;
    const busy = counts.filter(n => n > 0).sort((a, b) => a - b);
    const quiet = busy[busy.length >> 1] * QUIET_FRACTION;
    this.factors = counts.map((_, i) => {
      const near = counts.slice(Math.max(0, i - SMOOTH_SLICES), i + SMOOTH_SLICES + 1);
      const average = near.reduce((a, b) => a + b, 0) / near.length;
      return Math.min(MAX_FACTOR, Math.max(1, quiet / Math.max(average, 1e-6)));
    });
  }

  /** Speed factor at a sim time, interpolated between slice centers. */
  factorAt(time) {
    if (this.sliceSeconds <= 0) return 1;
    const pos = Math.min(SLICES - 1, Math.max(0, (time - this.minTime) / this.sliceSeconds - 0.5));
    const i = Math.floor(pos);
    const next = this.factors[Math.min(SLICES - 1, i + 1)];
    return this.factors[i] + (next - this.factors[i]) * (pos - i);
  }
}
