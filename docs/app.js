import { Game } from "./game.js";
import { LiveScan } from "./live-scan.js";
import {
  createDetector,
  identify,
  posePass,
  similarSignature,
} from "./vision.js";

const $ = (id) => document.getElementById(id);
const palette = [
  "#d82e4c",
  "#3167ce",
  "#238660",
  "#a96c0e",
  "#8844b7",
  "#9c466c",
  "#007b89",
  "#23354e",
];
const poses = {
  arms: "양팔을 머리 위로!",
  squat: "스쿼트 자세를 잡으세요",
  plank: "옆으로 서서 플랭크!",
};
const now = () => performance.now();
const left = (end, t) => Math.max(0, Math.ceil((end - t) / 1000));
let people = [],
  nextId = 0,
  game = null,
  page = "lobby",
  sessionId = 0;
let cameraId = 0,
  stream = null,
  detector = null,
  modelState = "off",
  camState = "off";
let facing = "user",
  manual = false,
  note = "",
  snapshotReady = false,
  evidence = "";
let lastLayout = "",
  lastBench = "",
  lastReview = "",
  modelFailure = false;
let wakeLock = null,
  wakeRequestPending = false;
const video = $("video"),
  shot = $("snapshot");
const context = shot.getContext("2d", { willReadFrequently: true });
const live = new LiveScan();
let watch = null;
let finishing = null;

function describeMode() {
  $("modeRule").textContent = $("mode").value === "hide"
    ? "3초 동안 숨으세요. 이후 연속으로 포착된 이름은 라운드가 끝날 때까지 남습니다."
    : "미션 시간 동안 자세를 잡으세요. 시간이 끝날 때의 자세로 판정합니다.";
}
$("mode").onchange = describeMode;
describeMode();

function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(text, action, cls = "secondary") {
  const el = element("button", text, cls);
  el.type = "button";
  el.onclick = action;
  return el;
}
function dot(color) {
  const el = element("span", undefined, "dot");
  el.style.setProperty("--color", color);
  return el;
}
function person() {
  const n = people.length;
  return {
    id: "p" + ++nextId,
    name: "플레이어 " + (n + 1),
    color: palette[n],
    signature: null,
  };
}
function openPage(next) {
  page = next;
  for (const name of ["lobby", "session", "results"])
    $(name).hidden = name !== next;
  window.scrollTo(0, 0);
}
function renderRoster() {
  $("roster").replaceChildren();
  $("count").textContent = people.length + " / 8명";
  $("add").disabled = people.length >= 8;
  for (const p of people) {
    const row = element("div", undefined, "row"),
      field = element("input");
    field.value = p.name;
    field.maxLength = 14;
    field.setAttribute("aria-label", "참가자 이름");
    field.oninput = () => {
      p.name = field.value;
      field.setCustomValidity("");
    };
    const color = button(
      "",
      () => {
        p.color = palette[(palette.indexOf(p.color) + 1) % palette.length];
        renderRoster();
      },
      "swatch",
    );
    color.style.setProperty("--color", p.color);
    color.setAttribute("aria-label", p.name + " 표시 색 변경");
    const remove = button(
      "삭제",
      () => {
        people = people.filter((x) => x !== p);
        renderRoster();
      },
      "remove",
    );
    remove.disabled = people.length <= 2;
    remove.setAttribute("aria-label", p.name + " 삭제");
    row.append(color, field, remove);
    $("roster").append(row);
  }
}
for (let i = 0; i < 2; i++) people.push(person());
renderRoster();
for (const id of ["roundSeconds", "penaltySeconds"]) {
  for (const opt of $(id).options) {
    opt.value = opt.text;
    opt.text += "초";
  }
}
$("add").onclick = () => {
  if (people.length < 8) {
    people.push(person());
    renderRoster();
  }
};
function cleanCamera() {
  if (watch?.running) {
    live.stop();
    watch.running = false;
  }
  cameraId++;
  if (stream)
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
  stream = null;
  video.srcObject = null;
  camState = "off";
}
function eraseFrame() {
  shot.width = 1;
  shot.height = 1;
  snapshotReady = false;
}
async function keepScreenOn() {
  if (wakeLock || wakeRequestPending || document.hidden || !navigator.wakeLock)
    return;
  const active = game;
  wakeRequestPending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (active !== game || page !== "session" || document.hidden) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener(
      "release",
      () => {
        if (wakeLock === lock) wakeLock = null;
      },
      { once: true },
    );
  } catch {
  } finally {
    wakeRequestPending = false;
  }
}
function releaseScreen() {
  const lock = wakeLock;
  wakeLock = null;
  if (lock) void lock.release().catch(() => {});
}
function dispose() {
  sessionId++;
  releaseScreen();
  cleanCamera();
  live.dispose();
  watch = finishing = null;
  eraseFrame();
  detector?.close();
  detector = null;
  modelState = "off";
  people.forEach((p) => (p.signature = null));
}
function problem(text) {
  note = text;
  $("status").textContent = text;
}
async function openCamera() {
  cleanCamera();
  const id = cameraId;
  camState = "pending";
  note = "";
  render();
  let media;
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("HTTPS나 localhost에서 카메라를 열 수 있습니다.");
    media = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facing },
        width: { ideal: 960 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    if (id !== cameraId) {
      media.getTracks().forEach((t) => t.stop());
      return;
    }
    stream = media;
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    if (id !== cameraId) return;
    camState = "ready";
    media.getVideoTracks()[0].onended = () => {
      if (id !== cameraId) return;
      cleanCamera();
      camState = "error";
      if (!manual) game?.pause(now());
      problem(
        "카메라 연결이 끊겼습니다. 다시 연결하거나 수동 판정을 선택하세요.",
      );
      render();
    };
  } catch (err) {
    if (id !== cameraId) return;
    cleanCamera();
    camState = "error";
    note =
      err.name === "NotAllowedError"
        ? "카메라 권한을 허용한 뒤 다시 연결하거나 수동 판정을 선택하세요."
        : "카메라를 열 수 없습니다. 연결 상태를 확인하거나 수동 판정을 선택하세요.";
    if (game && !manual) game.pause(now());
  }
  render();
}
async function openModel() {
  if (detector || modelState === "loading") return;
  const id = sessionId;
  modelState = "loading";
  render();
  try {
    const loaded = await createDetector();
    if (id !== sessionId) {
      loaded.close();
      return;
    }
    detector = loaded;
    if (!manual && $("mode").value === "hide") live.prepare();
    modelState = "ready";
    modelFailure = false;
  } catch {
    if (id !== sessionId) return;
    modelState = "error";
    note =
      "자동 인식 모델을 열지 못했습니다. 다시 연결하거나 수동 판정을 선택하세요.";
  }
  render();
}
function grab() {
  if (camState !== "ready" || video.readyState < 2 || !video.videoWidth)
    return false;
  const ratio = Math.min(
    1,
    960 / Math.max(video.videoWidth, video.videoHeight),
  );
  shot.width = Math.round(video.videoWidth * ratio);
  shot.height = Math.round(video.videoHeight * ratio);
  context.drawImage(video, 0, 0, shot.width, shot.height);
  return true;
}
function enroll(p) {
  if (!detector || !grab()) {
    problem("카메라 영상과 인식 모델이 준비된 뒤 등록하세요.");
    return;
  }
  let bodies;
  try {
    bodies = detector.scan(shot);
  } catch {
    problem("영상을 읽지 못했습니다. 다시 등록하거나 수동 판정을 선택하세요.");
    return;
  }
  if (bodies.length !== 1 || !bodies[0].signature) {
    problem(
      "한 명만 화면 가운데 서서 어깨와 허리가 보이게 한 뒤 다시 등록하세요.",
    );
    return;
  }
  const signature = bodies[0].signature;
  const conflict = people.find(
    (other) => other !== p && similarSignature(other.signature, signature),
  );
  if (conflict) {
    problem(
      conflict.name +
        " 참가자와 옷 색이 비슷합니다. 다른 색 상의를 사용하거나 수동 판정을 선택하세요.",
    );
    return;
  }
  p.signature = signature;
  note = p.name + " 등록 완료";
  eraseFrame();
  render();
}
function renderPrep() {
  $("roundLabel").textContent = "참가자 등록";
  $("heading").textContent = "카메라 준비";
  $("instructions").textContent =
    "휴대폰을 고정하고 게임에 사용할 조명과 위치에서 등록하세요. 영상과 옷 색은 이 기기의 이번 게임에서만 사용합니다.";
  $("registrations").replaceChildren();
  for (const p of people) {
    const row = element("div", undefined, "row"),
      label = element("strong", p.name, "grow");
    const action = button(p.signature ? "다시 등록" : "옷 색 등록", () =>
      enroll(p),
    );
    action.setAttribute("aria-label", p.name + " " + action.textContent);
    action.disabled = manual || camState !== "ready" || modelState !== "ready";
    row.append(dot(p.color), label);
    if (p.signature) row.append(element("small", "등록됨"));
    row.append(action);
    $("registrations").append(row);
  }
  $("enroll").hidden = false;
  $("bench").hidden = true;
  $("end").hidden = true;
  $("judgment").hidden = true;
  $("playControls").hidden = true;
  $("clock").textContent = "";
  $("liveMarks").hidden = true;
  $("cameraTag").textContent = manual ? "수동 판정" : "카메라 등록";
  $("start").disabled =
    !manual &&
    !(camState === "ready" && detector && people.every((p) => p.signature));
  $("start").textContent = manual ? "수동 판정으로 게임 시작" : "게임 시작";
}
$("prepare").onclick = () => {
  const seen = new Set();
  for (const [i, p] of people.entries()) {
    p.name = p.name.trim();
    const key = p.name.normalize("NFKC").toLocaleLowerCase();
    if (!p.name || seen.has(key)) {
      const input = $("roster").querySelectorAll("input")[i];
      input.setCustomValidity("서로 다른 이름을 입력하세요.");
      input.reportValidity();
      return;
    }
    seen.add(key);
  }
  sessionId++;
  game = null;
  manual = false;
  modelFailure = false;
  note = "";
  openPage("session");
  render();
  openModel();
  openCamera();
};
$("back").onclick = () => {
  dispose();
  game = null;
  openPage("lobby");
  $("stage").textContent = "게임 설정";
  renderRoster();
};
$("switchCamera").onclick = () => {
  facing = facing === "user" ? "environment" : "user";
  openCamera();
};
$("retry").onclick = () => {
  note = "";
  openCamera();
  if (!detector) openModel();
};
$("manual").onclick = () => {
  manual = !manual;
  note = "";
  if (manual && camState === "pending") cleanCamera();
  if (!manual) {
    if (!detector) openModel();
    if (camState !== "ready") openCamera();
  }
  render();
};
$("start").onclick = () => {
  if ($("start").disabled) return;
  game = new Game({
    players: people,
    mode: $("mode").value,
    roundSeconds: $("roundSeconds").value,
    penaltySeconds: $("penaltySeconds").value,
    rounds: $("rounds").value,
  });
  lastLayout = "";
  lastBench = "";
  lastReview = "";
  note = "";
  eraseFrame();
  game.start(now());
  render();
  keepScreenOn();
  window.scrollTo(0, 0);
};
function annotate(body, label, color) {
  const { x, y, w, h } = body.box;
  const W = shot.width,
    H = shot.height;
  context.lineWidth = Math.max(2, W / 240);
  context.strokeStyle = color;
  context.strokeRect(x * W, y * H, w * W, h * H);
  const size = Math.max(15, Math.round(W / 42));
  context.font = "bold " + size + "px sans-serif";
  const boxW = Math.min(W, context.measureText(label).width + 12);
  const tx = Math.min(x * W, W - boxW),
    ty = Math.max(size + 7, y * H);
  context.fillStyle = color;
  context.fillRect(tx, ty - size - 7, boxW, size + 7);
  context.fillStyle = "white";
  context.fillText(label, tx + 6, ty - 4);
}
// Start a fresh evidence window for each hide round. Stopping or resuming a
// camera clears an unfinished pair of frames, while confirmed names stay in Game.
function syncWatch() {
  if (game.mode !== "hide") return;
  if (watch?.game !== game || watch.round !== game.round) {
    live.stop();
    watch = { game, round: game.round, running: false, samples: 0, unknown: false, error: false };
  }
  const state = watch;
  const shouldRun = game.phase === "round" && !game.paused && !manual && camState === "ready" && detector;
  if (!shouldRun) {
    if (state.running && (game.phase !== "analyzing" || game.paused)) {
      live.stop();
      state.running = false;
    }
    return;
  }
  if (state.running) return;
  state.running = true;
  const active = () => game === state.game && game.round === state.round &&
    ["round", "analyzing"].includes(game.phase) && !game.paused && !manual && camState === "ready";
  live.start({
    video, detector, players: game.players, active,
    canSample: () => active() && game.phase === "round" && now() < game.deadline,
    eligible: () => game.eligibleIds,
    onUpdate({ newIds, samples, error, frameAt, unknownSeen }) {
      if (!active()) return;
      state.samples = samples;
      state.error = Boolean(error);
      state.unknown ||= Boolean(unknownSeen);
      for (const id of newIds) game.latch(id, frameAt, state.round);
      if (game.phase === "round") drawLiveMarks();
    },
  }, { preserve: state.samples > 0 });
}
function drawLiveMarks() {
  const panel = $("liveMarks");
  panel.hidden = game.mode !== "hide" || game.phase !== "round" || manual;
  if (panel.hidden) return;
  const names = game.players.filter(p => game.latchedIds.has(p.id)).map(p => p.name);
  const message = watch?.error ? "인식 지연 · 라운드 종료 후 이름을 확인하세요."
    : names.length ? "이번 라운드 포착  ·  " + names.join(", ") : "포착된 참가자를 기다리는 중";
  if (panel.textContent !== message) panel.textContent = message;
}
async function finishHideRound() {
  if (finishing === watch) return;
  const state = finishing = watch;
  snapshotReady = grab();
  try {
    await live.finish();
  } catch {
    state.error = true;
  }
  if (watch !== state || game !== state.game || game.phase !== "analyzing" || game.round !== state.round) return;
  state.running = false;
  const names = game.players.filter(p => game.latchedIds.has(p.id)).map(p => p.name);
  const needsHost = manual || state.error || state.samples < 2;
  if (needsHost) {
    evidence = "진행자가 이번 라운드의 이름을 확인하고 확정하세요.";
  } else {
    evidence = names.length ? "라운드 중 연속 포착 · " + names.join(", ") : "라운드 중 연속 포착된 참가자가 없습니다.";
    if (state.unknown) evidence += " 이름 미확인 관측이 있습니다. 필요하면 이름을 눌러 수정하세요.";
  }
  if (snapshotReady) evidence += " 사진은 종료 시점의 화면입니다.";
  game.review([], now(), { manual: needsHost });
  lastReview = "";
  render();
}
function analyzePose() {
  const caught = new Set();
  let requireManual = manual;
  snapshotReady = grab();
  evidence = "사진과 실제 참가자를 보고 이름을 체크하세요.";
  if (!snapshotReady) {
    evidence = "촬영된 화면이 없습니다. 현장의 진행자가 이름을 체크하세요.";
    requireManual = true;
  }
  if (!manual && snapshotReady && detector) {
    try {
      const bodies = detector.scan(shot),
        names = identify(bodies, game.players);
      modelFailure = false;
      let unknown = 0,
        unclear = 0;
      const seen = new Set();
      bodies.forEach((body, i) => {
        const p = game.players.find((player) => player.id === names[i]);
        if (!p) {
          unknown++;
          annotate(body, "이름 확인", "#555d69");
          return;
        }
        const eligible = game.eligibleIds.has(p.id);
        seen.add(p.id);
        let tag = p.name;
        if (!eligible) tag += " · 운동 중";
        else {
          const pass = posePass(body, game.mission);
          if (pass === false) {
            caught.add(p.id);
            tag += " · 미션 실패";
          }
          if (pass === null) {
            unclear++;
            tag += " · 자세 확인";
          }
          if (pass === true) tag += " · 성공";
        }
        annotate(body, tag, p.color);
      });
      if (game.mode === "pose" && !unknown) {
        for (const id of game.eligibleIds) if (!seen.has(id)) caught.add(id);
      }
      evidence =
        "사람 " + bodies.length + "명 감지 · 이름 " + seen.size + "명 확인.";
      if (unknown || unclear)
        evidence +=
          " 이름 미확인 " +
          unknown +
          "명, 자세 확인 필요 " +
          unclear +
          "명. 체크를 수정할 수 있습니다.";
      if (game.mode === "pose" && !unknown)
        evidence += " 화면에 없는 참가자도 벌칙 대상입니다.";
    } catch {
      modelFailure = true;
      requireManual = true;
      evidence =
        "자동 판정을 처리하지 못했습니다. 사진을 보고 이름을 체크하세요.";
    }
  } else requireManual = true;
  game.review(caught, now(), { manual: requireManual });
  lastReview = "";
}
function drawReview() {
  const key = [game.round, ...game.caughtIds, game.manual].join("|");
  if (lastReview === key) return;
  lastReview = key;
  $("evidence").textContent = evidence;
  $("checks").replaceChildren();
  for (const p of game.players) {
    const selected = game.caughtIds.has(p.id),
      eligible = game.eligibleIds.has(p.id);
    const b = button(
      "",
      () => {
        game.toggle(p.id);
        render();
      },
      "check",
    );
    b.setAttribute("aria-pressed", String(selected));
    b.disabled = !eligible || game.paused;
    b.append(
      dot(p.color),
      document.createTextNode(
        p.name + (eligible ? (selected ? " · 벌칙" : "") : " · 운동 중"),
      ),
    );
    $("checks").append(b);
  }
}
function drawPlayers(t) {
  const key = game.players
    .map(
      (p) =>
        p.id +
        "-" +
        p.caughtCount +
        "-" +
        (p.penalty ? left(p.penalty.endsAt, t) : "r"),
    )
    .join("|");
  if (lastBench === key) return;
  lastBench = key;
  $("players").replaceChildren();
  for (const p of game.players) {
    const row = element("div", undefined, "row"),
      info = element("div", undefined, "grow");
    info.append(element("strong", p.name));
    if (p.penalty) {
      info.append(
        element(
          "small",
          p.penalty.exercise.name + " · " + p.penalty.exercise.desc,
        ),
      );
      row.append(
        dot(p.color),
        info,
        element("span", left(p.penalty.endsAt, t) + "초", "timer"),
      );
    } else {
      info.append(
        element("small", "플레이 가능 · 적발 " + p.caughtCount + "회"),
      );
      row.append(dot(p.color), info);
    }
    $("players").append(row);
  }
}
function showResults() {
  sessionId++;
  releaseScreen();
  cleanCamera();
  live.dispose();
  watch = finishing = null;
  eraseFrame();
  detector?.close();
  detector = null;
  modelState = "off";
  game.players.forEach((p) => {
    p.signature = null;
  });
  people.forEach((p) => {
    p.signature = null;
  });
  $("stage").textContent = "최종 순위";
  $("ranking").replaceChildren();
  const sorted = [...game.players].sort(
    (a, b) => a.caughtCount - b.caughtCount,
  );
  let rank = 1;
  sorted.forEach((p, i) => {
    if (i && p.caughtCount !== sorted[i - 1].caughtCount) rank = i + 1;
    const row = element("div", undefined, "row rank-item"),
      info = element("div", undefined, "grow");
    info.append(
      element("strong", p.name + " · 적발 " + p.caughtCount + "회"),
      element(
        "small",
        p.history.map((e) => e.exercise.name).join(" · ") || "벌칙 없음",
      ),
    );
    info.append(
      element(
        "small",
        "활동 " + p.totalPts + "점 · 예상 " + p.totalKcal + " kcal",
      ),
    );
    row.append(element("span", rank + "위", "rank-number"), dot(p.color), info);
    $("ranking").append(row);
  });
  $("summary").textContent =
    game.roundsPlayed + "라운드 완료 · 참가자 " + game.players.length + "명";
  openPage("results");
}
function renderGame(t) {
  syncWatch();
  if (game.phase === "analyzing") {
    if (game.mode === "hide") void finishHideRound();
    else analyzePose();
  }
  if (game.phase === "summary") {
    showResults();
    return;
  }
  const phase = game.phase,
    ready = phase === "ready",
    analyzing = phase === "analyzing",
    reviewing = phase === "review",
    playing = phase === "round",
    waiting = phase === "waiting",
    draining = phase === "draining";
  const layout = [phase, game.round, game.paused, manual].join("|");
  if (layout !== lastLayout) {
    lastLayout = layout;
    lastReview = "";
    if (playing) {
      snapshotReady = false;
      evidence = "";
    }
    if (draining && camState !== "off") cleanCamera();
    $("enroll").hidden = true;
    $("bench").hidden = false;
    $("end").hidden = draining;
    $("roundLabel").textContent =
      "ROUND " + game.round + (game.rounds ? " / " + game.rounds : "");
    $("heading").textContent = ready ? "숨을 준비!" : analyzing ? "포착된 이름 확인 중" : playing
      ? game.mode === "hide"
        ? "숨기 감시 중"
        : poses[game.mission]
      : reviewing
        ? "촬영 결과"
        : waiting
          ? "첫 참가자 복귀 대기"
          : "마지막 운동 진행 중";
    $("instructions").textContent = game.paused
      ? "게임이 일시 정지되었습니다."
      : ready ? "카운트다운 동안 숨으세요. 0이 되면 감시를 시작합니다."
      : analyzing ? "라운드 종료 직전에 촬영된 프레임까지 반영합니다."
      : playing
        ? (game.mode === "hide" ? (manual ? "카메라에 보인 참가자를 기억해 두었다가 판정에서 체크하세요." : "같은 이름을 연속으로 확인하면 화면 밖으로 나가도 체크가 유지됩니다.") : "시간이 끝나면 자세를 촬영합니다.")
        : reviewing
          ? "체크한 이름에 운동을 배정합니다. 이름을 누르면 자동 확정이 멈춥니다."
          : waiting
            ? "모두 운동 중입니다. 첫 운동이 끝나면 다음 라운드를 자동으로 시작합니다."
            : "남은 운동이 끝나면 최종 순위를 표시합니다.";
    $("stage").textContent = game.paused
      ? "일시 정지"
      : reviewing
        ? "이름 판정"
        : draining
          ? "게임 마무리"
          : "게임 진행";
    $("judgment").hidden = !reviewing;
    $("playControls").hidden = draining || analyzing;
    $("pause").textContent = game.paused ? "게임 재개" : "일시 정지";
    $("capture").hidden = !playing || game.paused;
    $("cameraTag").textContent = reviewing
      ? snapshotReady
        ? "촬영 결과"
        : "수동 판정"
      : draining
        ? "운동 타이머"
        : manual
          ? "수동 판정"
          : ready ? "준비 시간" : playing && game.mode === "hide" ? "실시간 감시" : "카메라";
  }
  const remaining = game.deadline === null ? "" : left(game.deadline, t);
  $("clock").textContent = ready || playing || waiting || draining ? remaining : "";
  drawLiveMarks();
  if (reviewing) {
    drawReview();
    $("hold").hidden = game.manual || game.paused;
    $("confirm").disabled = game.paused;
    $("reviewClock").textContent = game.paused
      ? "일시 정지"
      : game.manual
        ? "직접 확정"
        : remaining + "초 후 자동 확정";
  }
  drawPlayers(t);
}
function render() {
  if (page !== "session") return;
  const t = now();
  if (game) {
    renderGame(t);
    if (page !== "session") return;
  } else {
    renderPrep();
    $("stage").textContent = "카메라 준비";
  }
  const review = game?.phase === "review",
    draining = game?.phase === "draining";
  shot.hidden = !(review && snapshotReady);
  video.hidden = review || draining || camState !== "ready";
  const frameMessage = $("frameMessage");
  frameMessage.hidden = !video.hidden || !shot.hidden;
  frameMessage.textContent = draining
    ? "운동이 끝나면 순위가 열립니다"
    : manual
      ? "진행자가 이름을 체크합니다"
      : camState === "pending"
        ? "카메라 권한을 선택하세요"
        : "카메라 영상이 없습니다";
  $("cameraControls").hidden = Boolean(game) && (!game.paused || draining);
  $("switchCamera").hidden = Boolean(game) || camState !== "ready";
  $("retry").hidden =
    camState !== "error" && modelState !== "error" && !game?.paused;
  $("manual").textContent = manual ? "자동 판정 사용" : "수동 판정 사용";
  $("manual").hidden =
    Boolean(game) && manual && !game.players.every((p) => p.signature);
  $("status").textContent =
    note ||
    (!game && modelState === "loading" && !manual
      ? "기기에서 인식 모델을 준비하고 있습니다."
      : modelFailure
        ? "이번 판정은 직접 확인해 주세요."
        : "");
}
function advance() {
  if (!game || page !== "session") return;
  game.tick(now());
  render();
}
$("confirm").onclick = () => {
  game.confirm(now());
  render();
};
$("hold").onclick = () => {
  game.holdReview();
  render();
};
$("capture").onclick = () => {
  game.capture(now());
  render();
};
$("pause").onclick = () => {
  if (game.paused) {
    if (!manual && (camState !== "ready" || !detector)) {
      problem("카메라를 다시 연결하거나 수동 판정을 선택하세요.");
      return;
    }
    game.resume(now());
    keepScreenOn();
    note = "";
  } else game.pause(now());
  render();
};
$("end").onclick = () => {
  game.finish(now());
  render();
};
$("restart").onclick = () => {
  dispose();
  game = null;
  note = "";
  openPage("lobby");
  $("stage").textContent = "게임 설정";
  renderRoster();
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden || page !== "session") return;
  game?.pause(now());
  if (camState === "ready" || camState === "pending") {
    cleanCamera();
    camState = "error";
    note = "화면을 떠나 카메라를 닫았습니다. 돌아오면 다시 연결하세요.";
    render();
  }
});
window.addEventListener("pagehide", () => {
  releaseScreen();
  cleanCamera();
  if (page === "session") {
    camState = "error";
    game?.pause(now());
  }
});
window.addEventListener("pageshow", () => render());
setInterval(advance, 200);
