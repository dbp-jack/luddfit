import { createDetector } from "./vision.js";

const SAMPLE_INTERVAL = 200;
const FRAME_LIMIT = 640;

// MediaPipe's WASM loader uses importScripts. A classic dedicated worker
// imports this same local module so its detector can share the snapshot code.
export async function runLiveWorker() {
  const detector = await createDetector();
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext("2d");
  self.onmessage = ({ data: { bitmap } }) => {
    try {
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
      self.postMessage({ bodies: detector.scan(canvas) });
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
    this.ctx = this.frame.getContext("2d");
    this.generation = 0;
  }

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
          job?.resolve(data.bodies);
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

  start(options) {
    this.stop();
    this.options = options;
    this.source = options.video.srcObject;
    this.lastFrame = decodedCount(options.video);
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
    this.options = null;
    this.source = null;
  }

  async drain() {
    if (this.inFlight?.generation === this.generation) {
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
  }

  dispose() {
    this.stop();
    this.dropWorker();
    this.noWorker = false;
    this.frame.width = this.frame.height = 1;
  }

  current(generation) {
    return generation === this.generation && this.options && (this.options.active?.() ?? true) &&
      this.options.video.srcObject === this.source;
  }

  schedule(generation, delay) {
    this.next = setTimeout(() => {
      if (!this.current(generation)) return;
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
          this.options.onFrame({ bodies: [], frameAt: performance.now(), error: "새 카메라 프레임을 확인할 수 없습니다." });
          return;
        }
        this.sample(generation, serial);
      }
    }, delay);
  }

  async workerBodies() {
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
        worker.postMessage({ bitmap }, [bitmap]);
      } catch {
        bitmap.close();
        this.dropWorker();
      }
    });
  }

  async sample(generation, serial) {
    if (!this.current(generation)) return;
    const { video, detector, onFrame } = this.options;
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
    let backend = "main";
    this.busy = true;
    let complete;
    this.inFlight = { generation, done: new Promise(resolve => { complete = resolve; }) };
    try {
      if (w !== this.frame.width || h !== this.frame.height) {
        this.frame.width = w; this.frame.height = h;
      }
      this.ctx.drawImage(video, 0, 0, w, h);
      let bodies;
      if (this.ready) {
        try {
          bodies = await this.workerBodies();
          backend = "worker";
        } catch {
          if (!this.current(generation)) return;
          this.dropWorker();
        }
      }
      if (!bodies) bodies = detector.scan(this.frame);
      if (this.current(generation)) {
        onFrame({ bodies, frameAt, backend, inferenceMs: performance.now() - frameAt, error: null });
      }
    } catch {
      if (this.current(generation)) {
        onFrame({ bodies: [], frameAt, backend, error: "이 프레임의 사람 위치를 확인할 수 없습니다." });
      }
    } finally {
      this.busy = false;
      this.inFlight = null;
      complete();
      if (this.current(generation)) {
        const cost = performance.now() - frameAt;
        const delay = backend === "main" ? Math.max(70, SAMPLE_INTERVAL - cost, cost * 0.65) :
          Math.max(40, SAMPLE_INTERVAL - cost);
        this.schedule(generation, Math.min(delay, 1000));
      }
    }
  }
}
