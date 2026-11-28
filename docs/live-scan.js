import { createDetector, identify } from "./vision.js";

const SAMPLE_INTERVAL = 250;
const MAX_STREAK_GAP = 1600;
const FRAME_LIMIT = 640;

// MediaPipe's WASM loader uses importScripts. A classic dedicated worker
// imports this same local module so its detector can share the snapshot code.
export async function runLiveWorker() {
  const detector = await createDetector();
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  self.onmessage = ({ data: { bitmap, players } }) => {
    try {
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
      self.postMessage({ ids: identify(detector.scan(canvas), players) });
    } catch {
      self.postMessage({ failed: true });
    } finally {
      bitmap.close();
    }
  };
  self.postMessage({ ready: true });
}

function decodedCount(video) {
  return video.getVideoPlaybackQuality?.().totalVideoFrames ?? video.webkitDecodedFrameCount;
}

export class LiveScan {
  constructor() {
    this.frame = document.createElement("canvas");
    this.ctx = this.frame.getContext("2d", { willReadFrequently: true });
    this.generation = 0;
    this.caught = new Set();
    this.lastSeen = new Set();
    this.samples = 0;
  }

  get caughtIds() { return new Set(this.caught); }

  prepare() {
    if (this.worker || this.noWorker || typeof Worker === "undefined" ||
        typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") return;
    const bootstrap = "import(" + JSON.stringify(import.meta.url) +
      ").then(m => m.runLiveWorker()).catch(() => self.postMessage({failed:true}))";
    const url = URL.createObjectURL(new Blob([bootstrap], { type: "text/javascript" }));
    try {
      const worker = new Worker(url);
      this.worker = worker;
      this.workerTimer = setTimeout(() => this.dropWorker(), 12000);
      worker.onerror = worker.onmessageerror = () => {
        if (worker === this.worker) this.dropWorker();
      };
      worker.onmessage = ({ data }) => {
        if (worker !== this.worker) return;
        clearTimeout(this.workerTimer);
        if (data.ready) this.ready = true;
        else if (data.failed) this.dropWorker();
        else {
          const job = this.job;
          this.job = null;
          job?.resolve(data.ids);
        }
      };
    } catch {
      this.noWorker = true;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  dropWorker() {
    clearTimeout(this.workerTimer);
    this.noWorker = true;
    this.ready = false;
    this.worker?.terminate();
    this.worker = null;
    this.job?.reject(new Error("영상 분석 작업을 다시 연결합니다."));
    this.job = null;
  }

  start(options, { preserve = false } = {}) {
    this.stop();
    if (!preserve) {
      this.caught.clear();
      this.samples = 0;
    }
    this.options = options;
    this.source = options.video.srcObject;
    this.lastFrame = decodedCount(options.video);
    this.previousTime = -Infinity;
    this.prepare();
    this.schedule(this.generation, 0);
  }

  cancelScheduled() {
    clearTimeout(this.next);
    if (this.frameRequest != null) this.options?.video.cancelVideoFrameCallback?.(this.frameRequest);
    this.frameRequest = null;
  }

  stop() {
    ++this.generation;
    this.cancelScheduled();
    this.finishing = false;
    this.options = null;
    this.source = null;
    this.lastSeen.clear();
    return this.caughtIds;
  }

  async finish() {
    const generation = this.generation;
    this.finishing = true;
    this.cancelScheduled();
    if (this.inFlight?.generation === generation) {
      let timeout;
      try {
        await Promise.race([
          this.inFlight.done,
          new Promise(resolve => { timeout = setTimeout(resolve, 1200); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (this.generation === generation) this.stop();
  }

  dispose() {
    this.stop();
    this.dropWorker();
    this.noWorker = false;
    this.caught.clear();
    this.samples = 0;
    this.frame.width = this.frame.height = 1;
  }

  current(generation) {
    return generation === this.generation && this.options?.active() &&
      this.options.video.srcObject === this.source;
  }

  canSample(generation) {
    return !this.finishing && this.current(generation) && (this.options.canSample?.() ?? true);
  }

  schedule(generation, delay) {
    this.next = setTimeout(() => {
      if (!this.canSample(generation)) return;
      const video = this.options.video;
      if (typeof video.requestVideoFrameCallback === "function") {
        this.frameRequest = video.requestVideoFrameCallback((_, metadata) => {
          this.frameRequest = null;
          const serial = metadata.presentedFrames ?? metadata.mediaTime;
          this.sample(generation, serial);
        });
      } else {
        const serial = decodedCount(video);
        if (!Number.isFinite(serial)) {
          this.emit([], [], performance.now(), "이 브라우저에서 새 카메라 프레임을 확인할 수 없습니다.");
          return;
        }
        this.sample(generation, serial);
      }
    }, delay);
  }

  async workerIds(players) {
    const worker = this.worker;
    const bitmap = await createImageBitmap(this.frame);
    if (this.worker !== worker || !this.ready) {
      bitmap.close();
      throw new Error("영상 분석 작업이 종료되었습니다.");
    }
    return new Promise((resolve, reject) => {
      this.job = { resolve, reject };
      this.workerTimer = setTimeout(() => this.dropWorker(), 3500);
      try {
        worker.postMessage({ bitmap, players }, [bitmap]);
      } catch {
        bitmap.close();
        this.dropWorker();
      }
    });
  }

  emit(newIds, seenIds, frameAt, error = null, backend = null, inferenceMs = 0, unknownSeen = false) {
    this.options?.onUpdate?.({
      newIds: new Set(newIds), seenIds: new Set(seenIds), caughtIds: this.caughtIds,
      samples: this.samples, frameAt, error, backend, inferenceMs, unknownSeen
    });
  }

  async sample(generation, serial) {
    if (!this.canSample(generation)) return;
    const { video, players, detector, eligible } = this.options;
    if (this.busy || video.readyState < 2 || !video.videoWidth ||
        !Number.isFinite(serial) || serial === this.lastFrame) {
      this.schedule(generation, 80);
      return;
    }
    this.lastFrame = serial;
    const width = video.videoWidth, height = video.videoHeight;
    const scale = Math.min(1, FRAME_LIMIT / Math.max(width, height));
    const w = Math.round(width*scale), h = Math.round(height*scale);
    const frameAt = performance.now();
    const eligibleAtCapture = new Set(eligible());
    let backend = "main";
    this.busy = true;
    let complete;
    this.inFlight = { generation, done: new Promise(resolve => { complete = resolve; }) };
    try {
      if (w !== this.frame.width || h !== this.frame.height) {
        this.frame.width = w; this.frame.height = h;
      }
      this.ctx.drawImage(video, 0, 0, w, h);
      let ids;
      if (this.ready) {
        try {
          ids = await this.workerIds(players.map(({id, signature}) => ({id, signature})));
          backend = "worker";
        } catch {
          if (!this.current(generation)) return;
          this.dropWorker();
        }
      }
      if (!ids) ids = identify(detector.scan(this.frame), players);
      if (!this.current(generation)) return;
      const eligibleNow = eligible();
      const seen = new Set(ids.filter(id => id != null && eligibleAtCapture.has(id) && eligibleNow.has(id)));
      const added = [];
      if (frameAt - this.previousTime <= MAX_STREAK_GAP) {
        for (const id of seen) {
          if (this.lastSeen.has(id) && !this.caught.has(id)) {
            this.caught.add(id);
            added.push(id);
          }
        }
      }
      this.lastSeen = seen;
      this.previousTime = frameAt;
      this.samples++;
      this.emit(added, seen, frameAt, null, backend, performance.now() - frameAt, ids.some(id => id == null));
    } catch {
      if (this.current(generation)) {
        this.lastSeen.clear();
        this.emit([], [], frameAt, "실시간 인식을 처리하지 못했습니다. 촬영 결과를 확인하세요.");
      }
    } finally {
      this.busy = false;
      this.inFlight = null;
      complete();
      if (this.canSample(generation)) {
        const cost = performance.now() - frameAt;
        const delay = backend === "main" ? Math.max(SAMPLE_INTERVAL, cost*2) :
          Math.max(40, SAMPLE_INTERVAL - cost);
        this.schedule(generation, Math.min(delay, 1000));
      }
    }
  }
}
