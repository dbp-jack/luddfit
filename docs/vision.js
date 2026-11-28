// Landmarks refer to the original camera frame, before any CSS mirroring.
const visible = (p, confidence = 0.55) =>
  p &&
  Number.isFinite(p.x) &&
  Number.isFinite(p.y) &&
  p.x >= 0 &&
  p.x <= 1 &&
  p.y >= 0 &&
  p.y <= 1 &&
  (p.visibility ?? 0) >= confidence;
const clamp = (n) => Math.max(0, Math.min(1, n));

function boundingBox(points) {
  const seen = points.filter((point) => visible(point, 0.45));
  if (seen.length < 3) return null;
  const xs = seen.map((p) => p.x),
    ys = seen.map((p) => p.y);
  const left = clamp(Math.min(...xs) - 0.025),
    top = clamp(Math.min(...ys) - 0.035);
  return {
    x: left,
    y: top,
    w: clamp(Math.max(...xs) + 0.025) - left,
    h: clamp(Math.max(...ys) + 0.035) - top,
  };
}

const linearRGB = Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});
const labCurve = (n) =>
  n > 216 / 24389 ? Math.cbrt(n) : n * (841 / 108) + 4 / 29;

function labPixel(r, g, b) {
  r = linearRGB[r];
  g = linearRGB[g];
  b = linearRGB[b];
  const x = labCurve((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = labCurve(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = labCurve((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function shirtSignature(points, pixels) {
  const anchors = [11, 12, 23, 24].map((index) => points[index]);
  if (!anchors.every((p) => visible(p, 0.45))) return null;
  const { width, height, data } = pixels;
  const [ls, rs, lh, rh] = anchors.map((p) => ({
    x: p.x * width,
    y: p.y * height,
  }));
  const shoulder = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 };
  const dx = (lh.x + rh.x) / 2 - shoulder.x,
    dy = (lh.y + rh.y) / 2 - shoulder.y;
  const length = Math.hypot(dx, dy);
  if (length < 16) return null;
  const nx = -dy / length,
    ny = dx / length;
  const span = (a, b) => Math.abs((a.x - b.x) * nx + (a.y - b.y) * ny);
  const shoulders = span(ls, rs),
    hips = span(lh, rh);
  // Project only reliably observed arms onto the image. A bent arm crossing
  // the chest can otherwise dominate the color of a side-view sleeveless top.
  const arms = [[11, 13, 0.14], [12, 14, 0.14], [13, 15, 0.11], [14, 16, 0.11]]
    .filter(([a, b]) => visible(points[a], 0.45) && visible(points[b], 0.45))
    .map(([a, b, radius]) => {
      const x = points[a].x * width, y = points[a].y * height;
      const dx = points[b].x * width - x, dy = points[b].y * height - y;
      return { x, y, dx, dy, norm: dx*dx + dy*dy, radius: radius*length };
    });
  const bands = [];
  for (const center of [0.26, 0.36, 0.46, 0.56, 0.66, 0.74]) {
    const colors = [];
    for (const offset of [-0.04, 0, 0.04]) {
      const t = center + offset;
      const radius = Math.max(length * 0.20, (shoulders * (1 - t) + hips * t) * 0.24);
      for (const col of [-1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.round(shoulder.x + dx*t + nx*radius*col);
        const y = Math.round(shoulder.y + dy*t + ny*radius*col);
        if (x < 0 || x >= width || y < 0 || y >= height) continue;
        if (arms.some(arm => {
          const px = x - arm.x, py = y - arm.y;
          const t = arm.norm ? clamp((px*arm.dx + py*arm.dy)/arm.norm) : 0;
          return Math.hypot(px - t*arm.dx, py - t*arm.dy) < arm.radius;
        })) continue;
        const i = (y*width + x)*4;
        colors.push(labPixel(data[i], data[i + 1], data[i + 2]));
      }
    }
    if (colors.length >= 10) {
      const median = [0, 1, 2].map(k => {
        const sorted = colors.map(color => color[k]).sort((a, b) => a-b);
        return sorted[Math.floor(sorted.length / 2)];
      });
      bands.push({ center: median, colors });
    }
  }

  // Find a recurring color across distinct heights. A waistband, exposed
  // midriff, logo or remaining elbow in a single band is insufficient.
  let strongest = [];
  for (const band of bands) {
    const support = bands.filter(other => colorDistance(band.center, other.center) <= 13);
    if (support.length > strongest.length) strongest = support;
  }
  if (strongest.length < 2) return null;
  const samples = strongest.flatMap(band => band.colors.filter(c => colorDistance(c, band.center) <= 13));
  if (samples.length < 12) return null;
  samples.sort((a, b) => a[0] - b[0]);
  return [0.25, 0.50, 0.75].map(q => samples[Math.floor((samples.length - 1)*q)]);
}

function colorDistance(a, b) {
  return Math.hypot(0.72*(a[0]-b[0]), a[1]-b[1], a[2]-b[2]);
}

// Distances are in CIELAB units. Lightness gets a lower weight to tolerate shadows.
function shirtDistance(a, b) {
  if (!a || !b) return Infinity;
  return (
    a.reduce(
      (total, v, i) =>
        total +
        colorDistance(v, b[i]),
      0,
    ) / a.length
  );
}

export function similarSignature(a, b) {
  return shirtDistance(a, b) < 11;
}

export function identify(bodies, players) {
  const identities = bodies.map(() => null);
  const enrolled = players.filter((player) => player.signature);
  const claims = new Map();
  bodies.forEach((body, index) => {
    if (!body.signature || !enrolled.length) return;
    const scores = enrolled
      .map((player) => ({
        player,
        cost: shirtDistance(body.signature, player.signature),
      }))
      .sort((a, b) => a.cost - b.cost);
    const first = scores[0],
      second = scores[1];
    if (first.cost > 18) return;
    if (
      second &&
      (second.cost - first.cost < 7 ||
        first.cost > second.cost * 0.72 ||
        similarSignature(first.player.signature, second.player.signature))
    )
      return;
    const group = claims.get(first.player.id) || [];
    group.push({ index, cost: first.cost });
    claims.set(first.player.id, group);
  });
  for (const [id, group] of claims) {
    group.sort((a, b) => a.cost - b.cost);
    if (group.length === 1 || group[1].cost - group[0].cost >= 8) {
      identities[group[0].index] = id;
    }
  }
  return identities;
}

function jointAngle(a, b, c) {
  const u = [a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0)];
  const v = [c.x - b.x, c.y - b.y, (c.z ?? 0) - (b.z ?? 0)];
  const lens = Math.hypot(...u) * Math.hypot(...v);
  if (lens < 0.0001) return NaN;
  const cos = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / lens;
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

export function posePass(body, mission) {
  const points = body.landmarks;
  if (!points) return null;
  if (mission === "arms") {
    if (!visible(points[11]) || !visible(points[12])) return null;
    const span = Math.hypot(
      (points[11].x - points[12].x) * body.aspect,
      points[11].y - points[12].y,
    );
    const margin = Math.max(0.015, 0.25 * span);
    let bothClear = true;
    for (const side of [0, 1]) {
      const shoulder = points[11 + side], elbow = points[13 + side], wrist = points[15 + side];
      if (visible(elbow) && elbow.y > shoulder.y + margin * 0.4) return false;
      if (!visible(elbow) || !visible(wrist, 0.45)) {
        bothClear = false;
        continue;
      }
      const upperArm = Math.hypot((shoulder.x - elbow.x) * body.aspect, shoulder.y - elbow.y);
      // Hands folded behind the head lift the elbows but barely lift the wrists above them.
      if (wrist.y >= shoulder.y - margin || elbow.y - wrist.y < upperArm * 0.2) return false;
      if (visible(points[0]) && wrist.y >= points[0].y) return false;
      if (!visible(wrist)) bothClear = false;
    }
    return bothClear ? true : null;
  }
  if (mission !== "squat" && mission !== "plank") return null;
  const sides = [0, 1]
    .map((offset) => {
      const ids = [11, 23, 25, 27].map((i) => i + offset);
      // Use the better observed side when one limb is obscured in profile.
      const score = Math.min(
        ...ids.map((i) => (visible(points[i]) ? points[i].visibility : 0)),
      );
      return { ids, score, offset };
    })
    .sort((a, b) => b.score - a.score);
  const side = sides[0];
  if (!side.score) return null;
  const [shoulder, hip, knee, ankle] = side.ids.map((i) => ({
    x: points[i].x * body.aspect,
    y: points[i].y,
  }));
  const length = Math.hypot(shoulder.x - hip.x, shoulder.y - hip.y);
  if (length < 0.03) return null;
  const world = side.ids.map((i) => body.worldLandmarks?.[i]);
  const metric = world.every((p) => p && [p.x, p.y, p.z].every(Number.isFinite))
    ? world
    : [shoulder, hip, knee, ankle];
  const kneeAngle = jointAngle(metric[1], metric[2], metric[3]);
  const hipAngle = jointAngle(metric[0], metric[1], metric[2]);
  if (!Number.isFinite(kneeAngle) || !Number.isFinite(hipAngle)) return null;
  if (mission === "squat") {
    // A lunge can look just like a squat on its front leg. Use the far leg
    // when visible, without requiring a side-on player's hidden ankle.
    const other = 1 - side.offset;
    const farHip = points[23 + other], farKnee = points[25 + other];
    if (visible(farHip) && visible(farKnee) && farKnee.y - farHip.y > length * 0.8) return false;
    if (sides[1].score) {
      const opposite = [23, 25, 27].map(i => {
        const p = points[i + other];
        return metric === world ? body.worldLandmarks[i + other] : { x: p.x * body.aspect, y: p.y };
      });
      if (opposite.every(Boolean)) {
        const farAngle = jointAngle(...opposite);
        // In a side lunge the extended knee stays much straighter than the loaded knee.
        if (Math.max(kneeAngle, farAngle) > 120 && Math.abs(kneeAngle - farAngle) > 35) return false;
      }
    }
    return (
      kneeAngle < 132 &&
      hipAngle < 142 &&
      hip.y > shoulder.y + length * 0.45 &&
      knee.y - hip.y < length * 0.77 &&
      ankle.y > hip.y
    );
  }
  const elbow = points[13 + side.offset],
    wrist = points[15 + side.offset];
  if (!visible(elbow) && !visible(wrist)) return null;
  // A straight body near horizontal, with at least one supporting arm below it.
  const supported = [elbow, wrist].some(
    (p) => visible(p) && p.y > shoulder.y + length * 0.19,
  );
  return (
    Math.abs(shoulder.y - hip.y) < length * 0.53 &&
    hipAngle > 147 &&
    kneeAngle > 146 &&
    supported
  );
}

// Compare corresponding joints rather than rectangle overlap: two players with
// outstretched arms can have overlapping boxes while their torsos are apart.
function sameBody(a, b) {
  const distances = [];
  for (const i of [0, 11, 12, 23, 24, 25, 26]) {
    const p = a.landmarks[i],
      q = b.landmarks[i];
    if (visible(p, 0.4) && visible(q, 0.4)) {
      distances.push(Math.hypot((p.x - q.x) * a.aspect, p.y - q.y));
    }
  }
  if (distances.length < 3) return false;
  const size = (body) => Math.max(body.box.w * body.aspect, body.box.h);
  const scale = Math.min(size(a), size(b));
  distances.sort((x, y) => x - y);
  const median = distances[Math.floor(distances.length / 2)];
  const colorsDiffer =
    a.signature && b.signature && shirtDistance(a.signature, b.signature) > 22;
  return median < scale * (colorsDiffer ? 0.055 : 0.13);
}

function overlapTiles(width, height) {
  const horizontal = width >= height;
  const w = horizontal ? Math.ceil(width * 0.61) : width;
  const h = horizontal ? height : Math.ceil(height * 0.61);
  return [
    { x: 0, y: 0, w, h },
    { x: width - w, y: height - h, w, h },
  ];
}

function framePoints(points, tile, width, height) {
  if (!tile) return points;
  return points.map((p) => ({
    ...p,
    x: (tile.x + p.x * tile.w) / width,
    y: (tile.y + p.y * tile.h) / height,
    z: (p.z * tile.w) / width,
    // A joint extrapolated outside a tile was not observed in that crop.
    visibility: visible(p, 0) ? p.visibility : 0,
  }));
}

export async function createDetector() {
  const { FilesetResolver, PoseLandmarker } = await import(
    "./vendor/mediapipe/vision_bundle.mjs"
  );
  const asset = (name) =>
    new URL("./vendor/mediapipe/" + name, import.meta.url).href;
  const wasm = await FilesetResolver.forVisionTasks(asset("wasm"));
  const model = await PoseLandmarker.createFromOptions(wasm, {
    baseOptions: {
      modelAssetPath: asset("pose_landmarker_lite.task"),
      delegate: "CPU",
    },
    runningMode: "IMAGE",
    numPoses: 8,
    outputSegmentationMasks: false,
  });
  const crop = typeof document === "undefined"
    ? new OffscreenCanvas(1, 1)
    : document.createElement("canvas");
  const cropContext = crop.getContext("2d");
  return {
    scan(canvas) {
      const { width, height } = canvas;
      if (!width || !height) throw new Error("촬영된 화면이 없습니다.");
      const bodies = [];
      let pixels;
      function collect(input, tile) {
        const result = model.detect(input);
        try {
          result.landmarks.forEach((points, i) => {
            const landmarks = framePoints(points, tile, width, height);
            const box = boundingBox(landmarks);
            if (!box) return;
            pixels ??= canvas
              .getContext("2d")
              .getImageData(0, 0, width, height);
            const body = {
              box,
              signature: shirtSignature(landmarks, pixels),
              landmarks,
              worldLandmarks: result.worldLandmarks[i],
              aspect: width / height,
            };
            const duplicate = bodies.findIndex((other) =>
              sameBody(other, body),
            );
            if (duplicate < 0) {
              bodies.push(body);
            } else if (!bodies[duplicate].signature && body.signature) {
              bodies[duplicate] = body;
            }
          });
        } finally {
          result.close();
        }
      }
      collect(canvas, null);
      // A still frame gets at most two extra passes. The overlap lets a person
      // near the seam be seen whole. Both passes sample shirt pixels in the
      // original frame at its original resolution.
      for (const tile of overlapTiles(width, height)) {
        if (bodies.length >= 8) break;
        const scale = Math.min(1, 640 / Math.max(tile.w, tile.h));
        crop.width = Math.max(1, Math.round(tile.w * scale));
        crop.height = Math.max(1, Math.round(tile.h * scale));
        cropContext.drawImage(
          canvas,
          tile.x,
          tile.y,
          tile.w,
          tile.h,
          0,
          0,
          crop.width,
          crop.height,
        );
        collect(crop, tile);
      }
      return bodies;
    },
    close() {
      model.close();
    },
  };
}
