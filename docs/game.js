import { DEFAULT_CONFIG } from "./catalog.mjs";

const MISSIONS = ["arms", "squat", "plank"];
const HIDE_READY_MS = 3000;

function chooseExcept(options, previous) {
  const available = options.filter((option) => option !== previous);
  return available[Math.floor(Math.random() * available.length)];
}

export class Game {
  constructor({
    players,
    mode = "HIDE",
    roundSeconds = 5,
    penaltySeconds = 30,
    rounds = 3,
    config = DEFAULT_CONFIG,
    reviewSeconds = config.reviewSeconds,
  }) {
    if (
      !players.length ||
      new Set(players.map((player) => player.id)).size !== players.length
    ) {
      throw new Error("각 참가자에게 고유한 ID가 필요합니다.");
    }
    this.roundSeconds = Number(roundSeconds);
    this.penaltySeconds = Number(penaltySeconds);
    this.rounds = Number(rounds);
    this.reviewSeconds = Number(reviewSeconds);
    if (
      ![this.roundSeconds, this.penaltySeconds].every(
        (s) => Number.isFinite(s) && s > 0,
      ) ||
      !Number.isFinite(this.reviewSeconds) ||
      this.reviewSeconds < 0 ||
      !Number.isInteger(this.rounds) ||
      this.rounds < 0
    ) {
      throw new Error("라운드와 벌칙의 시간 설정을 확인해 주세요.");
    }
    this.exercises = config.exercises;
    this.mode = mode.toLowerCase();
    this.players = players.map((player) => ({
      ...player,
      caughtCount: 0,
      totalKcal: 0,
      totalPts: 0,
      history: [],
      penalty: null,
    }));
    this.phase = "idle";
    this.round = 0;
    this.roundsPlayed = 0;
    this.mission = null;
    this.deadline = null;
    this.eligibleIds = new Set();
    this.caughtIds = new Set();
    this.latchedIds = new Set();
    this.watchStartedAt = null;
    this.watchEndedAt = null;
    this.paused = false;
    this.manual = false;
    this.unknownCount = 0;
    this.unknownEligibleIds = new Set();
    this.identifiedUnknownIds = new Set();
    this.remainingOnPause = null;
  }

  start(now) {
    if (this.phase === "idle") this.beginRound(now);
  }

  beginRound(now) {
    this.phase = this.mode === "hide" ? "ready" : "round";
    this.round++;
    this.unknownCount = 0;
    this.unknownEligibleIds.clear();
    this.identifiedUnknownIds.clear();
    this.mission = chooseExcept(MISSIONS, this.mission);
    this.refreshEligible(now);
    this.caughtIds.clear();
    this.latchedIds.clear();
    this.watchStartedAt = this.phase === "round" ? now : null;
    this.watchEndedAt = null;
    this.manual = false;
    const duration =
      this.phase === "ready" ? HIDE_READY_MS : this.roundSeconds * 1000;
    this.deadline = now + duration;
  }

  refreshEligible(at) {
    this.eligibleIds = new Set(
      this.players
        .filter((p) => !p.history.length || p.history.at(-1).endsAt <= at)
        .map((p) => p.id),
    );
  }

  latch(id, frameAt, round = this.round) {
    const cutoff = this.phase === "round" ? this.deadline : this.watchEndedAt;
    if (
      this.mode !== "hide" ||
      (this.phase !== "round" && this.phase !== "analyzing") ||
      this.paused ||
      round !== this.round ||
      !Number.isFinite(frameAt) ||
      frameAt < this.watchStartedAt ||
      frameAt >= cutoff ||
      !this.eligibleIds.has(id) ||
      this.latchedIds.has(id)
    )
      return false;
    // 늦게 도착한 추론 결과는 실제 프레임 시점의 벌칙 만료 여부로 판단한다.
    const lastPenalty = this.players.find((p) => p.id === id).history.at(-1);
    if (lastPenalty && frameAt < lastPenalty.endsAt) return false;
    this.latchedIds.add(id);
    return true;
  }

  releaseFinishedPenalties(now) {
    for (const player of this.players) {
      const entry = player.penalty;
      if (entry && now >= entry.endsAt) {
        entry.completedAt = entry.endsAt;
        player.totalKcal += entry.exercise.kcal;
        player.totalPts += entry.exercise.pts;
        player.penalty = null;
      }
    }
  }

  tick(now) {
    this.releaseFinishedPenalties(now);
    if (this.phase === "round" || this.phase === "ready")
      this.refreshEligible(now);
    if (this.paused || this.deadline === null || now < this.deadline)
      return this.phase;

    // 한 번의 화면 갱신으로 지나간 여러 라운드를 소급 판정하지 않는다.
    switch (this.phase) {
      case "ready":
        this.phase = "round";
        this.watchStartedAt = now;
        this.deadline = now + this.roundSeconds * 1000;
        break;
      case "round":
        this.capture(now);
        break;
      case "review":
        this.confirm(now);
        break;
      case "waiting":
        this.beginRound(now);
        break;
      case "draining":
        this.finish(now);
        break;
    }
    return this.phase;
  }

  capture(now) {
    if (this.phase !== "round" || this.paused) return;
    this.releaseFinishedPenalties(now);
    // 추론이나 수동 검토 중에 벌칙이 끝나더라도 촬영 당시 명단을 유지한다.
    this.watchEndedAt = Math.min(now, this.deadline);
    this.refreshEligible(this.watchEndedAt);
    this.phase = "analyzing";
    this.deadline = null;
  }

  review(caughtIds, now, { manual = false, unknownCount = 0, unknownEligibleIds = [] } = {}) {
    if (this.phase !== "analyzing") return;
    this.caughtIds = new Set(
      [...this.latchedIds, ...caughtIds].filter((id) => this.eligibleIds.has(id)),
    );
    this.phase = "review";
    this.unknownCount = Math.max(0, Math.min(this.players.length, unknownCount));
    this.unknownEligibleIds = new Set(unknownEligibleIds);
    this.manual = manual || this.unknownCount > 0;
    this.confirmAfterIdentity = !manual;
    const duration = this.manual ? null : this.reviewSeconds * 1000;
    if (this.paused) this.remainingOnPause = duration;
    this.deadline = this.paused || this.manual ? null : now + duration;
  }

  identifyCapture(id, now) {
    if (this.phase !== "review" || this.paused || !this.unknownCount ||
        this.identifiedUnknownIds.has(id) || !this.players.some(p => p.id === id)) return;
    this.identifiedUnknownIds.add(id);
    if (this.eligibleIds.has(id) && this.unknownEligibleIds.has(id)) this.caughtIds.add(id);
    this.unknownCount--;
    if (!this.unknownCount && this.confirmAfterIdentity) this.confirm(now);
  }

  holdReview() {
    if (this.phase !== "review") return;
    this.manual = true;
    this.deadline = null;
    this.remainingOnPause = null;
  }

  toggle(id) {
    if (this.phase !== "review" || !this.eligibleIds.has(id)) return;
    this.holdReview();
    if (this.caughtIds.has(id)) this.caughtIds.delete(id);
    else this.caughtIds.add(id);
  }

  confirm(now, { allSurvived = false } = {}) {
    if (this.phase !== "review" || this.paused || (this.unknownCount && !allSurvived)) return;
    if (allSurvived) this.caughtIds.clear();
    this.unknownCount = 0;
    this.releaseFinishedPenalties(now);
    for (const player of this.players) {
      if (!this.caughtIds.has(player.id)) continue;
      const exercise = chooseExcept(this.exercises, player.history.at(-1)?.exercise);
      const entry = {
        round: this.round,
        exercise,
        startedAt: now,
        endsAt: now + this.penaltySeconds * 1000,
        completedAt: null,
      };
      player.penalty = entry;
      player.history.push(entry);
      player.caughtCount++;
    }
    this.roundsPlayed = this.round;
    this.caughtIds.clear();
    this.latchedIds.clear();
    if (this.rounds > 0 && this.round >= this.rounds) {
      this.finish(now);
    } else if (this.players.every((player) => player.penalty)) {
      this.phase = "waiting";
      this.eligibleIds.clear();
      this.deadline = Math.min(...this.players.map((p) => p.penalty.endsAt));
    } else {
      this.beginRound(now);
    }
  }

  finish(now) {
    this.releaseFinishedPenalties(now);
    this.caughtIds.clear();
    this.latchedIds.clear();
    this.eligibleIds.clear();
    this.paused = false;
    this.manual = false;
    this.remainingOnPause = null;
    const penalties = this.players.map((p) => p.penalty).filter(Boolean);
    this.phase = penalties.length ? "draining" : "summary";
    this.deadline = penalties.length
      ? Math.max(...penalties.map((p) => p.endsAt))
      : null;
  }

  pause(now) {
    if (
      this.paused ||
      !["ready", "round", "analyzing", "review", "waiting"].includes(this.phase)
    )
      return;
    if (this.phase === "round" && now >= this.deadline) this.capture(now);
    this.paused = true;
    if (["ready", "round", "review"].includes(this.phase)) {
      this.remainingOnPause =
        this.deadline === null ? null : Math.max(0, this.deadline - now);
      this.deadline = null;
    }
  }

  resume(now) {
    if (!this.paused) return;
    this.paused = false;
    if (this.remainingOnPause !== null)
      this.deadline = now + this.remainingOnPause;
    if (this.phase === "round")
      this.watchStartedAt = now;
    this.remainingOnPause = null;
    this.tick(now);
  }
}
