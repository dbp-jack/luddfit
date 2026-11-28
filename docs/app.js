import { Game } from "./game.js";
import { h, render as renderUI } from "./vendor/preact/preact.module.js";
import { DEFAULT_CONFIG, loadGameConfig } from "./config.js";
import { LiveScan } from "./live-scan.js";
import {
  createDetector,
  identify,
  posePass,
  similarSignature,
} from "./vision.js";

const $ = (id) => document.getElementById(id);
const palette = [
  ["레드", "#E31837"], ["블루", "#1B64F2"], ["그린", "#10B981"],
  ["옐로우", "#F59E0B"], ["퍼플", "#8B5CF6"], ["핑크", "#EC4899"],
  ["시안", "#06B6D4"], ["네이비", "#0F2347"],
];
let gameConfig = DEFAULT_CONFIG;
void loadGameConfig().then(config => { gameConfig = config; }).catch(() => {
  // 로컬 호스팅과 오프라인 환경에서는 같은 버전의 내장 운동 목록을 사용한다.
});
const options = {mode: "hide", roundSeconds: 5, penaltySeconds: 30};
const poses = {
  arms: "양팔을 머리 위로!",
  squat: "스쿼트 자세를 잡으세요",
  plank: "카메라에 옆모습이 보이게 플랭크!",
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
let pendingPoseIds = new Set();
let wakeLock = null,
  wakeRequestPending = false;
const video = $("videoEl"),
  shot = $("captureCanvas");
const context = shot.getContext("2d", { willReadFrequently: true });
const live = new LiveScan();
let watch = null;
let finishing = null;

let scene = "lobby", detailsOpen = false, shownRound = 0, revealUntil = 0;
let reelTimer = null, penaltyKey = "";
function bindChoices(groupId, attribute, option, parse) {
  const choices = [...$(groupId).querySelectorAll("button")];
  const select = (choice) => {
    options[option] = parse(choice.dataset[attribute]);
    for (const item of choices) {
      item.classList.toggle("selected", item === choice);
      item.setAttribute("aria-pressed", String(item === choice));
    }
  };
  for (const item of choices) item.onclick = () => select(item);
  select(choices.find(item => item.classList.contains("selected")) || choices[0]);
}
bindChoices("modeGrid", "mode", "mode", value => value.toLowerCase());
bindChoices("hideTimeOptions", "val", "roundSeconds", Number);
bindChoices("workoutTimeOptions", "val", "penaltySeconds", Number);

function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(text, action, cls = "btn-secondary") {
  const el = element("button", text, cls);
  el.type = "button";
  el.onclick = action;
  return el;
}
function dot(color) {
  const el = element("span", undefined, "p-dot");
  el.style.background = color;
  return el;
}
function person() {
  const n = people.length;
  return {
    id: "p" + ++nextId,
    name: ["민수", "지연", "철수"][n] ?? "플레이어 " + (n + 1),
    color: palette[n][1],
    signature: null,
  };
}
function showScreen(next) {
  const changed = scene !== next;
  scene = next;
  for (const section of document.querySelectorAll(".screen")) {
    const active = section.id === "screen-" + next;
    section.classList.toggle("active", active);
    section.hidden = !active;
  }
  $("sessionTools").hidden = page !== "session";
  if (changed) window.scrollTo(0, 0);
}
function openPage(next) {
  page = next;
  showScreen(next === "session" ? "camera" : next === "results" ? "summary" : "lobby");
  if (next === "lobby") $("roundBadge").textContent = "LOBBY";
}
function colorName(color) {
  return palette.find(([, hex]) => hex === color)?.[0] || "";
}
function renderRoster() {
  const roster = $("playerRows");
  roster.replaceChildren();
  $("playerCountLabel").textContent = people.length + "명 참여";
  $("plusPlayerBtn").disabled = people.length >= 8;
  $("minusPlayerBtn").disabled = people.length <= 2;
  for (const p of people) {
    const row = element("div", undefined, "player-row");
    const field = element("input");
    field.value = p.name;
    field.maxLength = 14;
    field.setAttribute("aria-label", "참가자 이름");
    field.oninput = () => {
      p.name = field.value;
      field.setCustomValidity("");
    };
    const changeColor = () => {
      const i = palette.findIndex(([, hex]) => hex === p.color);
      p.color = palette[(i + 1) % palette.length][1];
      paintColor();
    };
    const color = button("", changeColor, "color-dot-btn");
    const tag = button("", changeColor, "color-name-tag");
    function paintColor() {
      color.style.background = tag.style.background = p.color;
      color.title = "클릭하여 색상 변경";
      color.setAttribute("aria-label", p.name + " 표시 색 변경");
      tag.textContent = colorName(p.color);
    }
    paintColor();
    row.append(color, field, tag);
    roster.append(row);
  }
}
for (let i = 0; i < 3; i++) people.push(person());
renderRoster();
$("plusPlayerBtn").onclick = () => {
  if (people.length < 8) { people.push(person()); renderRoster(); }
};
$("minusPlayerBtn").onclick = () => {
  if (people.length > 2) { people.pop(); renderRoster(); }
};
function updateStartLabel() {
  const rounds = Number($("rounds").value);
  $("startGameBtn").textContent = "🔥 LuddFit 시작 (" + (rounds ? rounds + " 라운드" : "계속 플레이") + ")";
}
$("rounds").onchange = updateStartLabel;
updateStartLabel();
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
  $("snapshotImg").removeAttribute("src");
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
  stopReel();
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
    if (!manual && options.mode === "hide") live.prepare();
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
  $("roundBadge").textContent = "READY";
  $("missionBanner").textContent = manual ? "진행자가 이름을 판정합니다" : "한 사람씩 카메라 앞에 서세요";
  $("modeRule").textContent = options.mode === "hide"
    ? "3초 동안 숨으세요. 이후 감시 중 연속으로 포착된 이름은 라운드가 끝날 때까지 남습니다."
    : "미션 시간 동안 자세를 잡으세요. 시간이 끝날 때의 자세로 판정합니다.";
  $("cameraHint").textContent = "게임에 사용할 위치와 조명에서 카메라를 고정하세요.";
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
  $("pause").hidden = true;
  $("skipTimerBtn").hidden = true;
  $("viewPenalties").hidden = true;
  $("timerNum").textContent = "";
  $("liveMarks").hidden = true;
  $("scanStatus").textContent = manual ? "수동 판정" : "카메라 등록";
  $("start").disabled =
    !manual &&
    !(camState === "ready" && detector && people.every((p) => p.signature));
  $("start").textContent = manual ? "수동 판정으로 게임 시작" : "게임 시작";
}
$("startGameBtn").onclick = () => {
  const seen = new Set();
  for (const [i, p] of people.entries()) {
    p.name = p.name.trim();
    const key = p.name.normalize("NFKC").toLocaleLowerCase();
    if (!p.name || seen.has(key)) {
      const input = $("playerRows").querySelectorAll("input")[i];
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
  renderRoster();
};
$("flipCamBtn").onclick = async () => {
  const active = game;
  const resumeAfterSwitch = active && !active.paused &&
    (active.phase === "ready" || active.phase === "round");
  if (resumeAfterSwitch) active.pause(now());
  facing = facing === "user" ? "environment" : "user";
  await openCamera();
  if (resumeAfterSwitch && page === "session" && game === active && active.paused &&
      !document.hidden && camState === "ready") {
    active.resume(now());
    render();
  }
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
    ...options,
    config: gameConfig,
    rounds: $("rounds").value,
  });
  shownRound = 0;
  detailsOpen = false;
  revealUntil = 0;
  penaltyKey = "";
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
  pendingPoseIds = new Set(game.eligibleIds);
  let requireManual = true;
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
          annotate(body, "이름 확인 필요", "#555d69");
          return;
        }
        const eligible = game.eligibleIds.has(p.id);
        seen.add(p.id);
        let tag = p.name;
        if (!eligible) tag += " · 운동 중";
        else {
          const pass = posePass(body, game.mission);
          if (pass === true || pass === false) pendingPoseIds.delete(p.id);
          if (pass === false) {
            caught.add(p.id);
            tag += " · 미션 실패";
          }
          if (pass === null) {
            unclear++;
            tag += " · 자세 확인 필요";
          }
          if (pass === true) tag += " · 성공";
        }
        annotate(body, tag, p.color);
      });
      const canJudgeAbsence = bodies.length > 0 && unknown === 0;
      if (canJudgeAbsence) {
        for (const id of game.eligibleIds) {
          if (!seen.has(id)) {
            caught.add(id);
            pendingPoseIds.delete(id);
          }
        }
      }
      requireManual = unknown > 0 || pendingPoseIds.size > 0;
      evidence =
        "사람 " + bodies.length + "명 감지 · 이름 " + seen.size + "명 확인.";
      if (unknown || unclear)
        evidence +=
          " 이름 미확인 " +
          unknown +
          "명, 자세 확인 필요 " +
          unclear +
          "명.";
      if (canJudgeAbsence)
        evidence += " 화면에 없는 참가자도 벌칙 대상입니다.";
      if (requireManual)
        evidence += " 진행자가 사진과 이름을 확인한 뒤 벌칙 대상을 체크하고 확정하세요.";
    } catch {
      caught.clear();
      pendingPoseIds = new Set(game.eligibleIds);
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
  const key = [game.round, ...game.caughtIds, game.manual, game.paused, pendingPoseIds.size].join("|");
  if (lastReview === key) return;
  lastReview = key;
  $("evidence").textContent = evidence;
  $("judgePromptLabel").textContent = game.mode === "pose"
    ? "미션 자세를 못 한 사람을 체크하세요" : "걸린 사람을 색상으로 찾아 체크하세요";
  $("judgeTag").textContent = snapshotReady ? "📸 CAPTURED" : "사진 없음 · 현장 판정";
  const count = game.caughtIds.size;
  $("spinRouletteBtn").textContent = "🎲 걸린 사람 벌칙 뽑기 (" + count + "명)";
  $("spinRouletteBtn").disabled = !count || game.paused;
  $("allSurvivedBtn").disabled = game.paused;
  renderUI(game.players.map(p => {
    const selected = game.caughtIds.has(p.id);
    const eligible = game.eligibleIds.has(p.id);
    const pending = game.mode === "pose" && pendingPoseIds.has(p.id);
    return h("button", {
      key: p.id, type: "button", class: "p-select-btn" + (selected ? " caught" : ""),
      disabled: !eligible || game.paused, "aria-pressed": selected,
      onClick: () => {
        if (game.mode === "pose") pendingPoseIds.delete(p.id);
        game.toggle(p.id);
        render();
      },
    }, h("span", {class: "p-select-left"}, colorDot(p), p.name),
    h("small", null, !eligible ? "운동 중" : pending ? "확인 필요" : selected ? "🚨 벌칙" : "통과"));
  }), $("judgePlayerGrid"));
}
function colorDot(p) {
  return h("span", {class: "p-dot", style: {background: p.color}});
}
function drawPlayers(t) {
  const key = game.players.map(p => [p.id, p.caughtCount, p.penalty && left(p.penalty.endsAt, t)].join(":")).join("|");
  if (lastBench === key) return;
  lastBench = key;
  renderUI(game.players.map(p => h("div", {class: "row", key: p.id},
    colorDot(p), h("div", {class: "grow"}, h("strong", null, p.name),
      h("small", null, p.penalty ? p.penalty.exercise.name + " · " + p.penalty.exercise.desc :
        "플레이 가능 · 적발 " + p.caughtCount + "회")),
    p.penalty && h("span", {class: "timer"}, left(p.penalty.endsAt, t) + "초"),
  )), $("players"));
}
function stopReel() {
  clearInterval(reelTimer);
  reelTimer = null;
}
function noticeAssignments(t) {
  if (shownRound === game.roundsPlayed) return;
  shownRound = game.roundsPlayed;
  stopReel();
  detailsOpen = false;
  revealUntil = 0;
  if (!game.players.some(p => p.penalty?.round === shownRound)) return;
  revealUntil = t + 1450;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  reelTimer = setInterval(() => {
    const time = now();
    if (page !== "session" || !game || scene !== "penalty" || time >= revealUntil - 650) stopReel();
    if (page === "session" && game && scene === "penalty") drawPenalties(time);
  }, 80);
}
function drawPenalties(t) {
  const active = game.players.filter(p => p.penalty);
  if (!active.length) return;
  const timeLeft = Math.min(...active.map(p => left(p.penalty.endsAt, t)));
  const tick = reelTimer === null || t >= revealUntil - 650 ? -1 : Math.floor(t / 80);
  const blocked = ["draining", "waiting"].includes(game.phase);
  const key = [game.phase, tick, ...active.map(p => p.id + ":" + left(p.penalty.endsAt, t))].join("|");
  if (penaltyKey === key) return;
  penaltyKey = key;
  $("workoutSecBadge").textContent = game.penaltySeconds;
  renderUI(h("span", null, timeLeft), $("workoutTimerVal"));
  $("penaltyNotice").textContent = tick >= 0 ? "🎲 벌칙 룰렛이 돌아갑니다!"
    : game.phase === "draining" ? "마지막 운동이 끝나면 생존 순위가 열립니다."
    : game.phase === "waiting" ? "전원 운동 중 · 첫 타이머가 끝나면 다음 라운드를 시작합니다."
    : "🚨 벌칙 배정 완료! 다른 참가자는 다음 라운드를 진행합니다.";
  $("completePenaltyBtn").textContent = blocked ? "운동 종료 후 자동 진행" : "진행 중인 라운드 보기";
  $("completePenaltyBtn").disabled = blocked;
  renderUI(active.map((p, i) => {
    const entry = p.penalty;
    const spinning = tick >= 0 && entry.round === shownRound;
    const ex = spinning ? game.exercises[(tick + i) % game.exercises.length] : entry.exercise;
    return h("article", {class: "penalty-card", key: p.id},
      h("div", {class: "penalty-head"}, h("strong", {class: "name-line"}, colorDot(p),
        p.name + " (" + colorName(p.color) + ")"), h("span", {class: "meta-pill"}, ex.cat)),
      h("div", {class: "exercise-title"}, ex.name, " ", h("span", {class: "exercise-time"},
        left(entry.endsAt, t) + "초")),
      h("div", {class: "ex-meta"}, h("span", {class: "meta-pill kcal"}, "🔥 약 " + ex.kcal + " kcal"),
        h("span", {class: "meta-pill"}, "⚡ 활동량 +" + ex.pts + " pts")),
      h("p", {class: "exercise-desc"}, ex.desc),
    );
  }), $("penaltyList"));
}
function showResults() {
  sessionId++;
  stopReel();
  releaseScreen();
  cleanCamera();
  live.dispose();
  watch = finishing = null;
  eraseFrame();
  detector?.close();
  detector = null;
  modelState = "off";
  for (const p of [...game.players, ...people]) p.signature = null;
  $("roundBadge").textContent = "RANKING";
  $("totalTeamKcal").textContent = game.players.reduce((sum, p) => sum + p.totalKcal, 0) + " kcal";
  $("totalTeamActivity").textContent = "총 활동량 " + game.players.reduce((sum, p) => sum + p.totalPts, 0) + " pts";
  const sorted = [...game.players].sort((a, b) => a.caughtCount - b.caughtCount);
  let rank = 1;
  renderUI(sorted.map((p, index) => {
    if (index && p.caughtCount !== sorted[index - 1].caughtCount) rank = index + 1;
    const log = p.history.map(e => e.exercise.name + "(" + e.exercise.kcal + "kcal)").join(", ");
    return h("div", {class: "rank-item", key: p.id},
      h("div", {class: "rank-left"}, h("span", {class: "rank-num" + (rank === 1 ? " top1" : ""),
        "aria-label": rank + "위"}, ["🥇","🥈","🥉"][rank-1] || String(rank)),
        h("div", null, h("strong", {class: "name-line"}, colorDot(p), p.name),
          h("div", {class: "rank-log"}, log || "벌칙 없음"))),
      h("div", {class: "rank-stats"}, h("strong", {class: p.caughtCount ? "status-caught" : "status-clear"},
        p.caughtCount + "회 적발"),
        h("div", {class: "rank-energy"}, "🔥 " + p.totalKcal + " kcal · " + p.totalPts + "pts")),
    );
  }), $("summaryList"));
  openPage("results");
}
function renderGame(t) {
  syncWatch();
  if (game.phase === "analyzing") {
    if (game.mode === "hide") void finishHideRound();
    else analyzePose();
  }
  if (game.phase === "summary") { showResults(); return; }
  noticeAssignments(t);
  const phase = game.phase;
  const ready = phase === "ready", playing = phase === "round", analyzing = phase === "analyzing";
  const reviewing = phase === "review", waiting = phase === "waiting", draining = phase === "draining";
  const exercising = game.players.some(p => p.penalty);
  if (reviewing || analyzing || !exercising) { detailsOpen = false; revealUntil = 0; }
  const penalty = exercising && (waiting || draining || detailsOpen || t < revealUntil);
  showScreen(reviewing ? "judge" : penalty ? "penalty" : "camera");
  const layout = [phase, game.round, game.paused, manual, scene].join("|");
  if (layout !== lastLayout) {
    lastLayout = layout;
    lastReview = "";
    if (ready || playing) { snapshotReady = false; evidence = ""; }
    if (draining && camState !== "off") cleanCamera();
    $("roundBadge").textContent = "ROUND " + game.round + (game.rounds ? " / " + game.rounds : "");
    $("missionBanner").textContent = game.paused ? "일시 정지" : ready ? "숨을 준비!"
      : analyzing ? "포착된 이름 확인 중" : game.mode === "pose" ? poses[game.mission] : "🫥 카메라 밖으로 숨으세요!";
    $("missionBanner").style.background = game.mode === "pose" ? "#1B64F2" : "#E31837";
    $("scanStatus").textContent = game.paused ? "PAUSE" : ready ? "READY" : manual ? "수동 판정" :
      game.mode === "pose" ? "POSE RUSH" : "HIDE MODE";
    $("cameraHint").textContent = ready ? "0초부터 숨기 감시를 시작합니다"
      : game.mode === "pose" ? "0초에 자세를 촬영합니다"
      : manual ? "라운드 종료 후 화면에 보인 이름을 체크하세요" : "연속 포착된 이름은 라운드 끝까지 유지됩니다";
    $("enroll").hidden = true;
    $("bench").hidden = false;
    $("end").hidden = draining;
    $("pause").hidden = draining || analyzing;
    $("pause").textContent = game.paused ? "게임 재개" : "일시 정지";
    $("skipTimerBtn").hidden = !playing || game.paused;
    if (reviewing) {
      const image = $("snapshotImg");
      if (snapshotReady && !image.hasAttribute("src")) image.src = shot.toDataURL("image/jpeg", .85);
      image.hidden = !snapshotReady;
    } else $("snapshotImg").removeAttribute("src");
  }
  $("viewPenalties").hidden = !exercising || reviewing || analyzing || penalty;
  if (penalty) drawPenalties(t);
  let remaining = game.deadline === null ? "" : left(game.deadline, t);
  if (game.paused && game.remainingOnPause !== null) remaining = Math.ceil(game.remainingOnPause / 1000);
  $("timerNum").textContent = ready || playing ? remaining : "";
  drawLiveMarks();
  if (reviewing) {
    drawReview();
    $("hold").hidden = game.manual || game.paused;
    $("reviewClock").textContent = game.paused ? "일시 정지" : game.manual ? "직접 확정" : remaining + "초 후 자동 확정";
  }
  drawPlayers(t);
}
function render() {
  if (page !== "session") return;
  if (game) {
    renderGame(now());
    if (page !== "session") return;
  } else {
    showScreen("camera");
    renderPrep();
  }
  video.hidden = camState !== "ready";
  const message = $("frameMessage");
  message.hidden = !video.hidden;
  message.textContent = manual ? "수동 판정 모드" : camState === "pending" ? "카메라 권한을 선택하세요" : "카메라 영상이 없습니다";
  const recovery = !game || game.paused;
  $("flipCamBtn").hidden = camState !== "ready";
  $("retry").hidden = !recovery || (camState !== "error" && modelState !== "error" && !game?.paused);
  $("manual").textContent = manual ? "자동 판정 사용" : "수동 판정 사용";
  $("manual").hidden = !recovery || Boolean(game && manual && !game.players.every(p => p.signature));
  $("status").textContent = note || (!game && modelState === "loading" && !manual
    ? "기기에서 인식 모델을 준비하고 있습니다." : modelFailure ? "이번 판정은 직접 확인해 주세요." : "");
}
function advance() {
  if (!game || page !== "session") return;
  game.tick(now());
  render();
}
$("spinRouletteBtn").onclick = () => {
  game.confirm(now());
  render();
};
$("allSurvivedBtn").onclick = () => {
  // 진행자가 사진과 현장을 보고 모두 성공한 것으로 판정을 바로잡을 수 있다.
  for (const id of [...game.caughtIds]) game.toggle(id);
  game.confirm(now());
  render();
};
$("viewPenalties").onclick = () => {
  detailsOpen = true;
  render();
};
$("completePenaltyBtn").onclick = () => {
  detailsOpen = false;
  revealUntil = 0;
  stopReel();
  render();
};
$("hold").onclick = () => {
  game.holdReview();
  render();
};
$("skipTimerBtn").onclick = () => {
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
$("restartBtn").onclick = () => {
  dispose();
  game = null;
  note = "";
  openPage("lobby");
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
