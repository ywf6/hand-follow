const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function vector(from, to) {
  return [to.x - from.x, to.y - from.y, to.z - from.z];
}

function angle(first, second) {
  const denominator = Math.hypot(...first) * Math.hypot(...second);
  if (denominator < 1e-7) return NaN;
  return Math.acos(clamp(first.reduce((sum, value, i) => sum + value * second[i], 0) / denominator, -1, 1));
}

function bend(points, a, b, c) {
  return angle(vector(points[a], points[b]), vector(points[b], points[c]));
}

export function measure(points) {
  if (points?.length !== 21) return null;
  const fingers = [17, 13, 9, 5].map(base =>
    0.30 * bend(points, 0, base, base + 1) +
    0.50 * bend(points, base, base + 1, base + 2) +
    0.20 * bend(points, base + 1, base + 2, base + 3));
  const thumbFlex = 0.6 * bend(points, 1, 2, 3) + 0.4 * bend(points, 2, 3, 4);
  const thumbSide = angle(vector(points[1], points[2]), vector(points[0], points[9]));
  const values = [...fingers, thumbFlex, thumbSide];
  return values.every(Number.isFinite) ? values : null;
}

export function midpoint(samples, column) {
  const values = samples.map(sample => sample[column]).sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

export function sufficient(open, closed, side) {
  return Boolean(open && closed && open.slice(0, side ? 6 : 5)
    .every((start, i) => Math.abs(closed[i] - start) >= (i === 4 ? .075 : .11)));
}

export function normalize(input, opened, closed, side) {
  return input.map((value, i) => {
    if (i === 5 && !side) return 0;
    const raw = (value - opened[i]) / (closed[i] - opened[i]);
    return clamp((raw - .035) / .93, 0, 1);
  });
}


/** One Euro-style filtering: strong at rest, faster during deliberate movement. */
export class PoseFilter {
  reset() {
    this.time = undefined;
  }

  update(raw, timestamp) {
    const elapsed = (timestamp - this.time) / 1000;
    if (!Number.isFinite(elapsed) || elapsed <= 0 || elapsed > .24) {
      this.time = timestamp;
      this.raw = raw;
      this.filtered = [...raw];
      this.velocity = raw.map(() => 0);
      return this.filtered;
    }

    const alpha = cutoff => 1 - Math.exp(-2 * Math.PI * cutoff * elapsed);
    const derivativeAlpha = alpha(1.15);
    this.filtered = raw.map((value, i) => {
      const derivative = (value - this.raw[i]) / elapsed;
      this.velocity[i] += derivativeAlpha * (derivative - this.velocity[i]);
      const motion = Math.max(0, Math.abs(this.velocity[i]) - .45);
      const cutoff = Math.min(14, 1.1 + 2.6 * motion);
      return this.filtered[i] + alpha(cutoff) * (value - this.filtered[i]);
    });
    this.raw = raw;
    this.time = timestamp;
    return this.filtered;
  }
}
