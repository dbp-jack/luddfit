const MISSIONS = ["arms", "squat", "plank"];
const HIDE_READY_MS = 3000;

const EXERCISES = [
  {
    name: "버피 테스트",
    desc: "손을 바닥에 짚고 두 발을 뒤로 보낸 뒤 다시 일어서세요.",
    kcal: 18,
    pts: 95,
  },
  {
    name: "마운틴 클라이머",
    desc: "푸시업 자세에서 무릎을 가슴 쪽으로 번갈아 당기세요.",
    kcal: 15,
    pts: 85,
  },
  {
    name: "점프 스쿼트",
    desc: "스쿼트 후 가볍게 점프하고 무릎을 굽혀 착지하세요.",
    kcal: 14,
    pts: 80,
  },
  {
    name: "플랭크 숄더 탭",
    desc: "플랭크 자세에서 반대 어깨를 번갈아 터치하세요.",
    kcal: 11,
    pts: 70,
  },
  {
    name: "점핑 런지",
    desc: "런지 자세에서 앞뒤 다리를 교대로 바꾸세요.",
    kcal: 16,
    pts: 88,
  },
  {
    name: "하이 니즈",
    desc: "제자리에서 무릎을 번갈아 골반 높이로 들어 올리세요.",
    kcal: 13,
    pts: 75,
  },
  {
    name: "스케이터 점프",
    desc: "좌우로 이동하며 한 발로 균형을 잡으세요.",
    kcal: 14,
    pts: 78,
  },
];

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
    reviewSeconds = 5,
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
    this.remainingOnPause = null;
  }

  start(now) {
    if (this.phase === "idle") this.beginRound(now);
  }

  beginRound(now) {
    this.phase = this.mode === "hide" ? "ready" : "round";
    this.round++;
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

  review(caughtIds, now, { manual = false } = {}) {
    if (this.phase !== "analyzing") return;
    this.caughtIds = new Set(
      [...this.latchedIds, ...caughtIds].filter((id) => this.eligibleIds.has(id)),
    );
    this.phase = "review";
    this.manual = manual;
    const duration = manual ? null : this.reviewSeconds * 1000;
    if (this.paused) this.remainingOnPause = duration;
    this.deadline = this.paused || manual ? null : now + duration;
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

  confirm(now) {
    if (this.phase !== "review" || this.paused) return;
    this.releaseFinishedPenalties(now);
    for (const player of this.players) {
      if (!this.caughtIds.has(player.id)) continue;
      const exercise = chooseExcept(EXERCISES, player.history.at(-1)?.exercise);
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
    if (this.phase === "round" || this.phase === "analyzing")
      this.watchStartedAt = now;
    this.remainingOnPause = null;
    this.tick(now);
  }
}
