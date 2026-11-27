// Pure landmark state machine: no browser, camera, or DOM dependency.
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function pose(hand, previousGrip = false) {
  if (!hand?.length || hand.length !== 21) return null;
  const palm = [0, 5, 9, 13, 17].map(i => hand[i]);
  const x = palm.reduce((s, p) => s + p.x, 0) / 5;
  const y = palm.reduce((s, p) => s + p.y, 0) / 5;
  const center = {x, y};
  const curls = [[8, 5], [12, 9], [16, 13], [20, 17]].filter(([t, m]) =>
    dist(hand[t], center) / Math.max(0.001, dist(hand[m], center)) < (previousGrip ? 1.65 : 1.4),
  ).length;
  const width = Math.max(0.025, dist(hand[5], hand[17]));
  const pinch = dist(hand[4], hand[8]) / width < (previousGrip ? 0.85 : 0.60);
  return {x, y, grip: curls >= 2 || pinch, pinch};
}

// Adaptive low-latency smoother (One Euro Filter style) with short motion-blur prediction.
class HandSmoother {
  constructor({minCutoff = 3.0, beta = 18.0} = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.reset();
  }
  reset() {
    this.x = null;
    this.y = null;
    this.vx = 0;
    this.vy = 0;
    this.lastTime = null;
  }
  update(point, now) {
    if (this.x === null || this.lastTime === null) {
      this.x = point.x;
      this.y = point.y;
      this.vx = 0;
      this.vy = 0;
      this.lastTime = now;
      return {...point, x: this.x, y: this.y};
    }
    const dt = Math.max(0.001, now - this.lastTime);
    const rawVx = (point.x - this.x) / dt;
    const rawVy = (point.y - this.y) / dt;
    const speed = Math.hypot(rawVx, rawVy);
    const cutoff = this.minCutoff + this.beta * speed;
    const tau = 1 / (2 * Math.PI * cutoff);
    const alpha = 1 / (1 + tau / dt);
    const nextX = this.x + alpha * (point.x - this.x);
    const nextY = this.y + alpha * (point.y - this.y);
    const velAlpha = Math.min(1, dt / (dt + 0.04));
    this.vx += velAlpha * ((nextX - this.x) / dt - this.vx);
    this.vy += velAlpha * ((nextY - this.y) / dt - this.vy);
    this.x = nextX;
    this.y = nextY;
    this.lastTime = now;
    return {...point, x: this.x, y: this.y};
  }
  predict(now, lostDuration) {
    if (this.x === null || this.lastTime === null) return null;
    const dt = Math.min(0.05, Math.max(0, now - this.lastTime));
    const decay = Math.exp(-lostDuration * 12);
    this.x = clamp(this.x + this.vx * dt * decay, 0, 1);
    this.y = clamp(this.y + this.vy * dt * decay, 0, 1);
    this.vx *= Math.exp(-dt * 10);
    this.vy *= Math.exp(-dt * 10);
    this.lastTime = now;
    return {x: this.x, y: this.y, predicted: true};
  }
}

export class GrabGesture {
  constructor({distance = 0.08} = {}) {
    this.distance = distance;
    this.smoother = new HandSmoother();
    this.reset();
  }
  reset() {
    this.ready = false;
    this.grabbed = false;
    this.anchor = null;
    this.dx = 0;
    this.intentSince = null;
    this.releaseSince = null;
    this.lostSince = null;
    this.cooldownUntil = 0;
    this.smoother.reset();
  }
  update(hand, now) {
    const raw = pose(hand, this.grabbed);
    const base = {page: 0, drag: this.dx, grabbed: this.grabbed, point: null};
    if (!raw) {
      if (this.lostSince === null) this.lostSince = now;
      const lostDuration = now - this.lostSince;
      if (lostDuration > 0.25) {
        this.reset();
        return {...base, drag: 0, grabbed: false, cancel: true, message: '手をカメラに向けてください'};
      }
      // Tolerate brief 1-2 frame motion-blur dropouts without resetting intent/release timers.
      if (lostDuration > 0.08) {
        this.intentSince = null;
        this.releaseSince = null;
      }
      const predicted = this.smoother.predict(now, lostDuration);
      if (this.grabbed && predicted && this.anchor !== null) {
        this.dx = clamp(predicted.x - this.anchor, -0.7, 0.7);
      }
      return {
        ...base,
        drag: this.dx,
        point: predicted,
        message: this.grabbed
          ? (lostDuration > 0.12 ? '手を探しています…' : 'つかんだまま、少し横へ動かそう')
          : '手を開いて、ページをつかんでみよう',
      };
    }
    this.lostSince = null;
    const p = this.smoother.update(raw, now);
    if (!this.grabbed) {
      if (!p.grip) {
        this.ready = true;
        this.intentSince = null;
      }
      if (p.grip && this.ready && now >= this.cooldownUntil) {
        if (this.intentSince === null) this.intentSince = now;
        if (now - this.intentSince >= 0.04) {
          this.grabbed = true;
          this.anchor = p.x;
          this.dx = 0;
          this.releaseSince = null;
          return {...base, point: p, grabbed: true, drag: 0, message: 'つかめました。そのまま横に動かして、手を開こう'};
        }
      }
      return {...base, point: p, drag: 0, grabbed: false, message: '手を握るか、親指と人差し指でつまんで、ページをつかもう'};
    }
    this.dx = clamp(p.x - this.anchor, -0.7, 0.7);
    if (!p.grip) {
      if (this.releaseSince === null) this.releaseSince = now;
      if (now - this.releaseSince >= 0.06) {
        const page = Math.abs(this.dx) >= this.distance ? (this.dx < 0 ? 1 : -1) : 0;
        this.grabbed = false;
        this.ready = true;
        this.anchor = null;
        this.dx = 0;
        this.intentSince = null;
        this.releaseSince = null;
        this.cooldownUntil = now + 0.20;
        return {
          page,
          drag: 0,
          grabbed: false,
          point: p,
          released: true,
          message: page ? 'めくれました。もう一度つかんでみよう' : 'もう少し横に動かしてから、手を開いてみよう',
        };
      }
    } else {
      this.releaseSince = null;
    }
    return {
      page: 0,
      drag: this.dx,
      grabbed: true,
      point: p,
      message: Math.abs(this.dx) >= this.distance ? '手を開くと、このページがめくれます' : 'つかんだまま、少し横へ動かそう',
    };
  }
}

export class EasySwipe {
  constructor({distance = 0.08} = {}) {
    this.distance = distance;
    this.smoother = new HandSmoother();
    this.reset();
  }
  reset() {
    this.anchor = null;
    this.since = null;
    this.lostSince = null;
    this.cooldownUntil = 0;
    this.smoother.reset();
  }
  update(hand, now) {
    const raw = pose(hand);
    if (!raw) {
      if (this.lostSince === null) this.lostSince = now;
      const lostDuration = now - this.lostSince;
      // Keep swipe tracking alive across brief motion-blur dropouts when waving fast.
      if (this.anchor !== null && lostDuration <= 0.18) {
        const predicted = this.smoother.predict(now, lostDuration);
        const dx = predicted ? predicted.x - this.anchor : 0;
        return {page: 0, drag: dx * 0.4, point: predicted, message: '左へ動かすと次の作品 / 右へ動かすと前の作品'};
      }
      if (lostDuration > 0.18) {
        this.anchor = null;
        this.since = null;
        this.smoother.reset();
      }
      return {page: 0, drag: 0, point: null, message: '開いた手を横へ軽く動かしてください'};
    }
    this.lostSince = null;
    const p = this.smoother.update(raw, now);
    if (p.grip) {
      this.anchor = null;
      this.since = null;
      return {page: 0, drag: 0, point: p, message: '開いた手を横へ軽く動かしてください'};
    }
    if (now < this.cooldownUntil) {
      return {page: 0, drag: 0, point: p, message: '切り替えました。少し止めると、もう一度めくれます'};
    }
    if (this.anchor === null) {
      this.anchor = p.x;
      this.since = now;
    }
    const dx = p.x - this.anchor;
    if (now - this.since > 3) {
      this.anchor = p.x;
      this.since = now;
    }
    if (Math.abs(dx) >= this.distance) {
      const page = dx < 0 ? 1 : -1;
      this.anchor = null;
      this.since = null;
      this.cooldownUntil = now + 0.45;
      return {page, drag: 0, point: p, message: '切り替えました'};
    }
    return {page: 0, drag: dx * 0.4, point: p, message: '左へ動かすと次の作品 / 右へ動かすと前の作品'};
  }
}
