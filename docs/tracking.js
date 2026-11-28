import { posePass } from "./vision.js";

const MAX_FRAME_GAP = 1100;
const LINEUP_TIME = 400;

function geometry(body) {
  const { x, y, w, h } = body.box;
  const joints = [11, 12, 23, 24].map(i => body.landmarks?.[i]);
  const usable = p => p && p.visibility >= 0.45 &&
    p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
  const visible = joints.filter(usable);
  const torso = joints.slice(0, 2).some(usable) && joints.slice(2).some(usable);
  const midpoint = key => visible.reduce((sum, p) => sum + p[key], 0) / visible.length;
  const span = torso ? Math.max(...visible.map(p => p.x)) - Math.min(...visible.map(p => p.x)) : w;
  return {
    x: torso ? midpoint("x") : x + w / 2,
    y: torso ? midpoint("y") : y + h / 2,
    w, h, torso,
    radius: Math.max(0.025, Math.min(0.14, span * 0.42, w * 0.42)),
  };
}

function overlap(a, b) {
  return Math.abs(a.x - b.x) < a.radius + b.radius + 0.015 &&
    Math.abs(a.y - b.y) < Math.min(a.h, b.h) * 0.50 + 0.04;
}

function movementCost(old, next, gap) {
  const seconds = gap / 1000;
  const gateX = Math.min(0.23, 0.028 + Math.min(old.w, next.w) * 0.20 + seconds * 0.35);
  const gateY = Math.min(0.48, 0.045 + Math.min(old.h, next.h) * 0.43 + seconds * 0.46);
  const dx = next.x - old.x, dy = next.y - old.y;
  // Prediction only discriminates plausible neighbours. A far-away observation
  // cannot inherit a name on the strength of an extrapolated trajectory.
  const observed = Math.hypot(dx / gateX, dy / gateY);
  if (observed > 1.05) return Infinity;
  const predicted = Math.hypot((dx - old.vx * seconds) / gateX, (dy - old.vy * seconds) / gateY);
  return 0.55 * observed + 0.45 * predicted;
}

function clearWinner(candidates) {
  candidates.sort((a, b) => a.cost - b.cost);
  return candidates.length && (!candidates[1] || candidates[1].cost - candidates[0].cost > 0.29)
    ? candidates[0].index : -1;
}

export class PositionTracker {
  constructor(playerIds = []) { this.reset(playerIds); }

  reset(playerIds = this.ids) {
    this.ids = [...playerIds];
    this.lastAt = -Infinity;
    this.registered = false;
    this.progress = 0;
    this.slots = [];
    this.tracks = [];
    this.lineup = [];
  }

  register(positions, at) {
    const sorted = positions.map((p, index) => ({ ...p, index })).sort((a, b) => a.x - b.x);
    const clear = this.ids.length && sorted.length === this.ids.length &&
      sorted.every((p, i) => p.torso && (i === 0 ||
        p.x - sorted[i - 1].x > Math.max(0.065, p.radius + sorted[i - 1].radius + 0.02)));
    if (!clear) {
      this.lineup = [];
      this.progress = 0;
      return;
    }
    const first = this.lineup[0];
    if (first && (at - this.lastAt > MAX_FRAME_GAP || sorted.some((p, i) =>
      Math.abs(first.sorted[i].x - p.x) > 0.048 || Math.abs(first.sorted[i].y - p.y) > 0.09))) {
      this.lineup = [];
    }
    this.lineup.push({ sorted, at });
    const elapsed = at - this.lineup[0].at;
    this.progress = Math.min(1, this.lineup.length / 3, (elapsed + 50) / (LINEUP_TIME + 50));
    if (this.lineup.length < 3 || elapsed < LINEUP_TIME) return;
    this.slots = sorted.map((_, i) => ({
      id: this.ids[i],
      x: this.lineup.reduce((sum, frame) => sum + frame.sorted[i].x, 0) / this.lineup.length,
    }));
    this.tracks = positions.map(p => ({ ...p, id: null, vx: 0, vy: 0 }));
    sorted.forEach((p, i) => { this.tracks[p.index].id = this.ids[i]; });
    this.registered = true;
    this.progress = 1;
    this.lineup = [];
  }

  advance(positions, gap, requireUnique) {
    const previous = this.tracks;
    const links = positions.map(() => []);
    const inverse = previous.map(() => []);
    const isolated = positions.map((p, i) => p.torso &&
      !positions.some((other, j) => i !== j && overlap(p, other)));
    if (gap <= MAX_FRAME_GAP) {
      positions.forEach((p, i) => {
        // Anonymous and partially visible bodies still compete for space.
        previous.forEach((old, j) => {
          const cost = movementCost(old, p, gap);
          if (Number.isFinite(cost)) {
            links[i].push({ index: j, cost });
            inverse[j].push({ index: i, cost });
          }
        });
      });
    }
    const bestPrevious = links.map(clearWinner);
    const bestCurrent = inverse.map(clearWinner);
    const next = positions.map((p, i) => {
      const j = bestPrevious[i], old = previous[j];
      const possibleMerge = positions.length < previous.length && links[i].length > 1;
      // In and immediately after a surplus frame, preserve only one-to-one
      // trajectories. Never select between plausible participants by rank.
      const uncertainSurplus = requireUnique && (links[i].length !== 1 || inverse[j]?.length !== 1);
      if (!isolated[i] || !old || bestCurrent[j] !== i || possibleMerge || uncertainSurplus)
        return { ...p, id: null, vx: 0, vy: 0 };
      const seconds = gap / 1000;
      return {
        ...p, id: old.id,
        vx: Math.max(-0.9, Math.min(0.9, (p.x - old.x) / seconds)),
        vy: Math.max(-1.3, Math.min(1.3, (p.y - old.y) / seconds)),
      };
    });
    for (let i = 0; i < next.length; ++i) {
      const a = previous[bestPrevious[i]];
      if (!a) continue;
      for (let j = i + 1; j < next.length; ++j) {
        const b = previous[bestPrevious[j]];
        if (!b || a === b) continue;
        const seconds = gap / 1000;
        const prevOrder = a.x - b.x;
        const predictedOrder = prevOrder + (a.vx - b.vx) * seconds;
        const sameHeight = Math.abs(next[i].y - next[j].y) <
          Math.min(next[i].h, next[j].h) * 0.60 + 0.05;
        if (sameHeight && (prevOrder * (next[i].x - next[j].x) <= 0 || prevOrder * predictedOrder <= 0)) {
          next[i].id = next[j].id = null;
        }
      }
    }
    // Only immediately consecutive observations can inherit a name. Unmatched
    // or ambiguous bodies continue anonymously until the host repeats lineup.
    this.tracks = next;
  }

  update(bodies, frameAt) {
    const observedCount = bodies.length;
    const overCapacity = observedCount > this.ids.length;
    if (!Number.isFinite(frameAt) || frameAt <= this.lastAt) {
      return { registered: this.registered, progress: this.progress, slots: this.slots,
        observations: [], frameAt, observedCount, overCapacity };
    }
    const positions = bodies.map(geometry);
    if (this.registered) {
      this.advance(positions, frameAt - this.lastAt, overCapacity || this.tracks.length > this.ids.length);
    } else this.register(positions, frameAt);
    this.lastAt = frameAt;
    const observations = overCapacity ? [] : bodies.map((body, i) => ({
      id: this.registered ? this.tracks[i].id : null, body, x: positions[i].x,
    }));
    return { registered: this.registered, progress: this.progress, slots: this.slots,
      observations, frameAt, observedCount, overCapacity };
  }
}

function laneAt(x, slots) {
  if (!Number.isFinite(x)) return null;
  const ordered = slots.map(slot => ({ id: slot.id, distance: Math.abs(slot.x - x) }))
    .sort((a, b) => a.distance - b.distance);
  if (!ordered.length || ordered[0].distance > 0.32 ||
      (ordered[1] && ordered[1].distance - ordered[0].distance < 0.045)) return null;
  return ordered[0].id;
}

// A pose round judges each original position. A collision, an uncertain
// torso or two bodies in a single lane are insufficient to label that lane.
export function poseObservations(observations, slots) {
  const positions = observations.map(o => geometry(o.body));
  const lanes = positions.map(p => laneAt(p.x, slots));
  return observations.map((o, i) => {
    const lane = lanes[i];
    const conflict = positions.some((other, j) => j !== i &&
      (lanes[j] === lane || overlap(positions[i], other)));
    return { ...o, id: positions[i].torso && !conflict ? lane : null };
  });
}

function poseVerdict(votes) {
  if (votes.length < 2) return null;
  for (const target of [true, false]) {
    const support = votes.filter(vote => vote.value === target);
    if (support.length >= 2 && support.length > votes.length / 2 &&
        support.at(-1).at - support[0].at >= 350) return target;
  }
  return null;
}

export class RoundEvidence {
  constructor({ mode, mission, startsAt, endsAt, slots }) {
    this.mode = mode.toLowerCase();
    this.mission = mission;
    this.startsAt = startsAt;
    this.endsAt = endsAt;
    this.slots = slots.map(slot => ({ ...slot }));
    this.history = [];
  }

  add({ frameAt, observations, overCapacity = false }, eligibleIds) {
    if (frameAt < this.startsAt || frameAt >= this.endsAt || !Number.isFinite(frameAt) ||
        (this.history.length && frameAt <= this.history.at(-1).at)) return this.result();
    const eligible = new Set(eligibleIds);
    const seen = [], votes = {};
    const candidates = overCapacity ? [] : observations;
    const people = this.mode === "pose" ? poseObservations(candidates, this.slots) : candidates;
    let unknown = 0;
    for (const o of people) {
      if (o.id == null) { unknown++; continue; }
      if (!eligible.has(o.id)) continue;
      seen.push(o.id);
      if (this.mode === "pose") votes[o.id] = posePass(o.body, this.mission);
    }
    if (this.mode === "pose" && people.length && !unknown) {
      for (const id of eligible) if (!seen.includes(id)) votes[id] = false;
    }
    this.history.push({ at: frameAt, eligible, seen, votes, unknown, overCapacity });
    return this.result(frameAt + 0.001);
  }

  result(actualEndAt = this.endsAt) {
    const end = Math.min(actualEndAt, this.endsAt);
    const start = this.mode === "pose" ? Math.max(this.startsAt, end - 1000) : this.startsAt;
    const frames = this.history.filter(frame => frame.at >= start && frame.at < end);
    const usable = frames.filter(frame => !frame.overCapacity);
    const overCapacity = frames.some((frame, i) => frame.overCapacity && frames[i - 1]?.overCapacity &&
      frame.at - frames[i - 1].at <= MAX_FRAME_GAP);
    const caughtIds = new Set();
    const unknownEligibleIds = new Set();
    const poseById = {};
    let unknownCount = 0;
    if (this.mode === "hide") {
      for (let i = 1; i < frames.length; i++) {
        const prev = frames[i - 1], next = frames[i];
        if (next.at - prev.at > MAX_FRAME_GAP) continue;
        if (prev.unknown && next.unknown) {
          unknownCount = Math.max(unknownCount, Math.min(prev.unknown, next.unknown));
          for (const id of next.eligible) {
            if (prev.eligible.has(id)) unknownEligibleIds.add(id);
          }
        }
        for (const id of next.seen) if (prev.seen.includes(id)) caughtIds.add(id);
      }
    } else {
      unknownCount = frames.reduce((max, frame) => Math.max(max, frame.unknown), 0);
      for (const { id } of this.slots) {
        const votes = usable.filter(frame => frame.eligible.has(id))
          .map(frame => ({ at: frame.at, value: frame.votes[id] ?? null }));
        poseById[id] = poseVerdict(votes);
      }
    }
    return { caughtIds: [...caughtIds], poseById, samples: usable.length, overCapacity,
      unknownCount, unknownSeen: unknownCount > 0, unknownEligibleIds: [...unknownEligibleIds] };
  }
}
