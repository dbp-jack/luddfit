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
    // A front-facing straight leg can acquire a spurious bend in the model's
    // estimated depth. Check both real image projections, while retaining a
    // clearly folded knee in depth when the squat points toward the camera.
    const straightInImage = sides.filter(s => s.score).every(s => {
      const [s1, h, k, a] = s.ids.map(i => ({ x: points[i].x * body.aspect, y: points[i].y }));
      return jointAngle(h, k, a) > 165 && jointAngle(s1, h, k) > 150 &&
        k.y - h.y > 0.30 * Math.hypot(s1.x - h.x, s1.y - h.y);
    });
    if (straightInImage && kneeAngle > 115) return false;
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
  return median < scale * 0.11;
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
      function collect(input, tile) {
        const result = model.detect(input);
        try {
          result.landmarks.forEach((points, i) => {
            const landmarks = framePoints(points, tile, width, height);
            const box = boundingBox(landmarks);
            if (!box) return;
            const body = {
              box,
              landmarks,
              worldLandmarks: result.worldLandmarks[i],
              aspect: width / height,
            };
            const duplicate = bodies.findIndex((other) =>
              sameBody(other, body),
            );
            if (duplicate < 0) {
              bodies.push(body);
            } else {
              const jointCount = b => b.landmarks.filter(p => visible(p)).length;
              if (jointCount(body) > jointCount(bodies[duplicate]) + 3) bodies[duplicate] = body;
            }
          });
        } finally {
          result.close();
        }
      }
      collect(canvas, null);
      // A still frame gets at most two extra passes. The overlap lets a person
      // near the seam be seen whole. All landmarks are mapped to the original frame.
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
