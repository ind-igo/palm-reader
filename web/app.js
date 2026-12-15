// palm-reader: a client-side fuzzy extractor that seals a 256-bit key to your palms and knuckles.
// Two-hand (desktop) and one-hand (mobile) capture produce the same PALMRDR2 .palm files.

import { createPlate, draw, sample } from "./guilloche.js";

const ROI_SIZE = 128;
const ROI_LEN = ROI_SIZE * ROI_SIZE; // 16,384
const BITS_PER_SURFACE = 300;
const BURST_FRAMES = 10;
const LOCKERS = 1024;

const IS_MOBILE =
  matchMedia("(pointer: coarse)").matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

const SURFACE_NAMES = ["Left palm", "Right palm", "Left knuckles", "Right knuckles"];

// Overlay colours on the camera view
const BRASS = "#C9A866";
const BONE = "#E8DFCF";
const MUTED = "rgba(232, 223, 207, 0.5)";

// DOM refs
const $ = (id) => document.getElementById(id);
const appEl = $("app");
const video = $("video");
const stageCanvas = $("stageCanvas");
const stageCtx = stageCanvas.getContext("2d", { willReadFrequently: true });
const eyebrow = $("eyebrow");
const home = { title: $("title").innerHTML, hint: $("hint").textContent, label: eyebrow.textContent };
const stageCueEl = $("stageCue");
const stageBarEl = $("stageBar");
const stageBarFill = stageBarEl.querySelector("i");
const torchBtn = $("torchBtn");
const flipCamBtn = $("flipCamBtn");
const titleEl = $("title");
const stepCountEl = $("stepCount");
const stepPipsEl = $("stepPips");
const hintEl = $("hint");
const stepsEl = $("steps");

// Surfaces 0..3: left palm, right palm, left knuckles, right knuckles
const tiles = [...document.querySelectorAll(".tile")].map((el) => {
  const ctx = el.querySelector("canvas").getContext("2d");
  return {
    el,
    ctx,
    imgData: ctx.createImageData(ROI_SIZE, ROI_SIZE),
    status: el.querySelector(".s"),
  };
});

const tabEnroll = $("tabEnroll");
const tabRecover = $("tabRecover");
const panelEnroll = $("panelEnroll");
const panelRecover = $("panelRecover");

const captureStyleEl = $("captureStyle");
const recoverCaptureStyleEl = $("recoverCaptureStyle");
const enrollSurfacesEl = $("enrollSurfaces");
const enrollSecretEl = $("enrollSecret");
const enrollStoryEl = $("enrollStory");
const enrollBlocksEl = $("enrollBlocks");
const enrollPosesEl = $("enrollPoses");
const soundEnabledEl = $("soundEnabled");
const recoverSoundEnabledEl = $("recoverSoundEnabled");
const enrollOptionsMeta = $("enrollOptionsMeta");
const recoverOptionsMeta = $("recoverOptionsMeta");

const startEnrollBtn = $("startEnrollBtn");
const cancelBtn = $("cancelBtn");
const downloadSlotBtn = $("downloadSlotBtn");
const goRecoverBtn = $("goRecoverBtn");

const slotDropzone = $("slotDropzone");
const slotStatusEl = $("slotStatus");
const loadSlotBtn = $("loadSlotBtn");
const slotFileInput = $("slotFileInput");
const recoverStoryWrap = $("recoverStoryWrap");
const recoverStoryEl = $("recoverStory");
const startRecoverBtn = $("startRecoverBtn");
const resultEl = $("result");
const keyEl = $("hexKey");
const revealBtn = $("revealKey");
const copyBtn = $("copyKey");
const comparison = $("comparison");
const recoverSecretEl = $("recoverSecret");

// Offscreen HD capture canvas + center-crop rect for portrait phone cameras
const workCanvas = document.createElement("canvas");
workCanvas.width = 1280;
workCanvas.height = 720;
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
const videoCrop = { sx: 0, sy: 0, sw: 1280, sh: 720, rawW: 0, rawH: 0 };

// App state
const WASM_URL = `./palm_reader.wasm?v=${Date.now()}`;
let wasm = null;
let cryptoWorker = null;
let workerReqId = 0;
const workerPending = new Map();
let handLandmarker = null;

// Persistent WASM scratch buffers for per-frame warping
let wasmFramePtr = 0;
let wasmFrameLen = 0;
let wasmRoiPtr = 0;
let wasmPalmQuadPtr = 0;
let wasmKnuckleQuadsPtr = 0;
let wasmJointsPtr = 0;

// Default to rear camera on mobile (sharper macro focus), front camera on desktop
let facingMode = IS_MOBILE ? "environment" : "user";
let stream = null;
let torchOn = false;

let activeSlotBytes = null;
let activeSlotMeta = null;
// Retain only the first pose of each surface for a same-tab comparison.
let enrollment = null;
let displayedKey = null;
let cameraFrame = 0;
let guideProgress = 0;
let mode = "enroll";

// Capture flow state machine:
//   "idle" | "starting" | "wait_step" | "pause_subpose" | "pause_step" | "wait_switch" | "busy"
let state = "idle";
let flowSeq = 0;
let pauseTimerId = null;
let lastPauseStep = null;
let switchSince = 0;
let switchSawClear = false;

// Each step covers one surface (or surface pair) and captures `poses` continuous angles:
//   Two-hand:  { mode: "two", side: "palms"|"knuckles", poses, label, hint, tiltHint }
//   One-hand:  { mode: "one", hand: "left"|"right", side: "palms"|"knuckles", surfaceIdx: 0..3, poses, label, hint, tiltHint }
let steps = [];
let stepIdx = 0;
let subPose = 0;

let readySince = null;
let prevCenters = null;
let burstLeftRois = [];
let burstRightRois = [];
let burstSingleRois = [];
let capturedSurfaces = [[], [], [], []];
// A tile stops showing the live feed once it holds a captured surface.
let tileLocked = [false, false, false, false];

// Subtle synthesized audio (watch-tick on snap, warm chord on unlock)
let audioCtx = null;

function primeAudio() {
  if (!soundEnabledEl.checked) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch {
    // Ignore audio unavailability
  }
}

function playSnap() {
  navigator.vibrate?.(15);
  if (!soundEnabledEl.checked || !audioCtx) return;
  try {
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(920, t);
    osc.frequency.exponentialRampToValueAtTime(420, t + 0.045);
    gain.gain.setValueAtTime(0.055, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.06);
  } catch {
    // Ignore
  }
}

function playUnlock() {
  navigator.vibrate?.([15, 45, 25]);
  if (!soundEnabledEl.checked || !audioCtx) return;
  try {
    const t = audioCtx.currentTime;
    [440, 659.25].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t + i * 0.075);
      gain.gain.setValueAtTime(0.0001, t + i * 0.075);
      gain.gain.linearRampToValueAtTime(0.045, t + i * 0.075 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.075 + 0.36);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t + i * 0.075);
      osc.stop(t + i * 0.075 + 0.38);
    });
  } catch {
    // Ignore
  }
}

function isOneHandMode(selectEl) {
  const val = selectEl.value;
  if (val === "one") return true;
  if (val === "two") return false;
  return IS_MOBILE;
}

function canNativeShareFile() {
  if (!IS_MOBILE || !navigator.canShare) return false;
  try {
    return navigator.canShare({ files: [new File([new Uint8Array(1)], "test.palm", { type: "application/octet-stream" })] });
  } catch {
    return false;
  }
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function formatHexGroups(hex) {
  return hex.replace(/(.{8})(?=.)/g, "$1 ");
}

function say(hint, title) {
  if (hintEl.textContent !== hint) hintEl.textContent = hint;
  if (title !== undefined) titleEl.textContent = title;
}

function setStageCue(text, tone = "") {
  if (!text) {
    stageCueEl.hidden = true;
    stageCueEl.removeAttribute("data-tone");
    return;
  }
  stageCueEl.hidden = false;
  if (stageCueEl.textContent !== text) stageCueEl.textContent = text;
  if (tone) stageCueEl.dataset.tone = tone;
  else stageCueEl.removeAttribute("data-tone");
}

function syncStageChrome() {
  const active = state !== "idle";
  stageBarEl.hidden = state !== "wait_step" && state !== "pause_subpose";
  if (!active) {
    setStageCue("");
    stageBarFill.style.transform = "scaleX(0)";
    stepCountEl.hidden = true;
  } else if (steps.length > 0 && stepIdx < steps.length) {
    stepCountEl.hidden = false;
    stepCountEl.textContent = `${stepIdx + 1}/${steps.length}`;
  } else {
    stepCountEl.hidden = true;
  }
}

// Grey ROI drawn on the palette: black maps to the well colour, white to bone.
function drawGrayRoi(tile, grayBytes) {
  const d = tile.imgData.data;
  for (let i = 0; i < ROI_LEN; i++) {
    const v = grayBytes[i] / 255;
    const j = i * 4;
    d[j] = 30 + v * 202;
    d[j + 1] = 7 + v * 216;
    d[j + 2] = 11 + v * 196;
    d[j + 3] = 255;
  }
  tile.ctx.putImageData(tile.imgData, 0, 0);
}

// --- WASM helpers ---
function wasmWriteBytes(bytes) {
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function ensureWasmFrameBuffers(byteLen) {
  if (!wasmRoiPtr) {
    wasmRoiPtr = wasm.alloc(ROI_LEN);
    wasmPalmQuadPtr = wasm.alloc(8 * 4);
    wasmKnuckleQuadsPtr = wasm.alloc(32 * 4);
    wasmJointsPtr = wasm.alloc(24 * 4);
  }
  if (wasmFrameLen !== byteLen) {
    if (wasmFramePtr) wasm.dealloc(wasmFramePtr, wasmFrameLen);
    wasmFramePtr = wasm.alloc(byteLen);
    wasmFrameLen = byteLen;
  }
}

function uploadFrameToWasm(rgbaBytes) {
  ensureWasmFrameBuffers(rgbaBytes.length);
  new Uint8Array(wasm.memory.buffer, wasmFramePtr, rgbaBytes.length).set(rgbaBytes);
  return wasmFramePtr;
}

function initWorker() {
  try {
    const worker = new Worker("./worker.js");
    worker.onmessage = (e) => {
      const { id, ok, result, error } = e.data;
      const pending = workerPending.get(id);
      if (!pending) return;
      workerPending.delete(id);
      if (ok) pending.resolve(result);
      else pending.reject(new Error(error || "Worker error"));
    };
    worker.onerror = (err) => {
      console.warn("Crypto worker error, falling back to main thread:", err);
      for (const [, p] of workerPending) p.reject(new Error("Worker crashed"));
      workerPending.clear();
      cryptoWorker = null;
    };
    cryptoWorker = worker;
    return callWorker("init", { wasmUrl: WASM_URL }).catch(() => {
      cryptoWorker = null;
    });
  } catch {
    cryptoWorker = null;
    return Promise.resolve();
  }
}

function callWorker(cmd, payload) {
  return new Promise((resolve, reject) => {
    const id = ++workerReqId;
    workerPending.set(id, { resolve, reject });
    cryptoWorker.postMessage({ id, cmd, wasmUrl: WASM_URL, ...payload });
  });
}

/**
 * Rotation-invariant 2D cross product: (index_mcp - wrist) x (little_mcp - wrist).
 * On mirrored front cam (facingMode === "user"):
 *   Left  Palm     => cross < 0   |  Left  Knuckles => cross > 0
 *   Right Palm     => cross > 0   |  Right Knuckles => cross < 0
 * On unmirrored rear cam (facingMode === "environment"), all signs invert!
 */
function handCross(lm, w, h) {
  const ax = (lm[5].x - lm[0].x) * w;
  const ay = (lm[5].y - lm[0].y) * h;
  const bx = (lm[17].x - lm[0].x) * w;
  const by = (lm[17].y - lm[0].y) * h;
  return ax * by - ay * bx;
}

function expectedCrossSign(hand, side) {
  let base = 1;
  if (hand === "left" && side === "palms") base = -1;
  else if (hand === "left" && side === "knuckles") base = 1;
  else if (hand === "right" && side === "palms") base = 1;
  else if (hand === "right" && side === "knuckles") base = -1;
  return facingMode === "user" ? base : -base;
}

function detectTwoHandOrientation(leftLm, rightLm, w, h) {
  const cl = handCross(leftLm, w, h);
  const cr = handCross(rightLm, w, h);
  const sign = facingMode === "user" ? 1 : -1;
  if (cl * sign < 0 && cr * sign > 0) return "palms";
  if (cl * sign > 0 && cr * sign < 0) return "knuckles";
  return "mixed";
}

function wasmWarpPalm(rgbaPtr, w, h, lm) {
  const idx = lm[5], lit = lm[17], wri = lm[0];
  const ok = wasm.warp_palm_frame(
    rgbaPtr, w, h,
    idx.x * w, idx.y * h,
    lit.x * w, lit.y * h,
    wri.x * w, wri.y * h,
    wasmRoiPtr, wasmPalmQuadPtr
  );
  if (!ok) return null;
  const roi = new Uint8Array(wasm.memory.buffer, wasmRoiPtr, ROI_LEN).slice();
  const quad = new Float32Array(wasm.memory.buffer, wasmPalmQuadPtr, 8).slice();
  const span = Math.hypot((lit.x - idx.x) * w, (lit.y - idx.y) * h);
  const minPalmSpan = Math.max(54, Math.min(w, h) * 0.11);
  return {
    kind: "palms",
    roi,
    quads: [quad],
    metric: span,
    okSize: span >= minPalmSpan,
    cx: 0.5 * (idx.x + lit.x) * w,
    cy: 0.5 * (idx.y + lit.y) * h,
    cross: handCross(lm, w, h),
    pts: [idx, lm[9], lm[13], lit, wri].map((p) => [p.x * w, p.y * h]),
  };
}

function wasmWarpKnuckles(rgbaPtr, w, h, lm) {
  const triples = [[5, 6, 7], [9, 10, 11], [13, 14, 15], [17, 18, 19]];
  const joints = new Float32Array(wasm.memory.buffer, wasmJointsPtr, 24);
  let minBone = Infinity;
  const pipPts = [];
  for (let f = 0; f < 4; f++) {
    const [m, p, d] = triples[f];
    const mx = lm[m].x * w, my = lm[m].y * h;
    const px = lm[p].x * w, py = lm[p].y * h;
    const dx = lm[d].x * w, dy = lm[d].y * h;
    joints[f * 6 + 0] = mx; joints[f * 6 + 1] = my;
    joints[f * 6 + 2] = px; joints[f * 6 + 3] = py;
    joints[f * 6 + 4] = dx; joints[f * 6 + 5] = dy;
    minBone = Math.min(minBone, Math.hypot(dx - mx, dy - my));
    pipPts.push([px, py]);
  }

  const ok = wasm.warp_knuckles_frame(rgbaPtr, w, h, wasmJointsPtr, wasmRoiPtr, wasmKnuckleQuadsPtr);
  if (!ok) return null;
  const roi = new Uint8Array(wasm.memory.buffer, wasmRoiPtr, ROI_LEN).slice();
  const quadsFlat = new Float32Array(wasm.memory.buffer, wasmKnuckleQuadsPtr, 32).slice();
  const minKnuckleBone = Math.max(20, Math.min(w, h) * 0.04);
  return {
    kind: "knuckles",
    roi,
    quads: [quadsFlat.slice(0, 8), quadsFlat.slice(8, 16), quadsFlat.slice(16, 24), quadsFlat.slice(24, 32)],
    metric: minBone,
    okSize: minBone >= minKnuckleBone,
    cx: 0.5 * (lm[5].x + lm[17].x) * w,
    cy: 0.5 * (lm[5].y + lm[17].y) * h,
    cross: handCross(lm, w, h),
    pts: pipPts,
  };
}

function wasmPoolBurst(rois, isKnuckle) {
  const n = rois.length;
  const flat = new Uint8Array(n * ROI_LEN);
  for (let i = 0; i < n; i++) flat.set(rois[i], i * ROI_LEN);
  const inPtr = wasmWriteBytes(flat);
  const meanPtr = wasm.alloc(ROI_LEN);
  const bitsPtr = wasm.alloc(BITS_PER_SURFACE);
  const confPtr = wasm.alloc(BITS_PER_SURFACE * 4);
  try {
    wasm.pool_surface_burst(inPtr, n, isKnuckle ? 1 : 0, meanPtr, bitsPtr, confPtr);
    return {
      meanRoi: new Uint8Array(wasm.memory.buffer, meanPtr, ROI_LEN).slice(),
      bits: new Uint8Array(wasm.memory.buffer, bitsPtr, BITS_PER_SURFACE).slice(),
      conf: new Float32Array(wasm.memory.buffer, confPtr, BITS_PER_SURFACE).slice(),
    };
  } finally {
    wasm.dealloc(inPtr, flat.length);
    wasm.dealloc(meanPtr, ROI_LEN);
    wasm.dealloc(bitsPtr, BITS_PER_SURFACE);
    wasm.dealloc(confPtr, BITS_PER_SURFACE * 4);
  }
}

async function runEnroll(surfacePoses, blocks, lockers, storyStr, secretStr) {
  if (cryptoWorker) {
    return callWorker("enroll", { surfacePoses, blocks, lockers, storyStr, secretStr });
  }
  const numSurfaces = surfacePoses.length;
  const numPoses = surfacePoses[0].length;
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const vmk = crypto.getRandomValues(new Uint8Array(32));
  const enc = new TextEncoder();
  const storyBytes = enc.encode(storyStr.trim());
  const secretBytes = enc.encode(secretStr);

  const totalEntries = numSurfaces * numPoses;
  const bitsFlat = new Uint8Array(totalEntries * BITS_PER_SURFACE);
  const confFlat = new Float32Array(totalEntries * BITS_PER_SURFACE);
  for (let s = 0; s < numSurfaces; s++) {
    for (let p = 0; p < numPoses; p++) {
      const off = (s * numPoses + p) * BITS_PER_SURFACE;
      bitsFlat.set(surfacePoses[s][p].bits, off);
      confFlat.set(surfacePoses[s][p].conf, off);
    }
  }

  const outCap = 2400 * 1024;
  const seedPtr = wasmWriteBytes(seed);
  const vmkPtr = wasmWriteBytes(vmk);
  const bitsPtr = wasmWriteBytes(bitsFlat);
  const confPtr = wasmWriteBytes(new Uint8Array(confFlat.buffer));
  const storyPtr = storyBytes.length ? wasmWriteBytes(storyBytes) : 0;
  const secretPtr = secretBytes.length ? wasmWriteBytes(secretBytes) : 0;
  const outPtr = wasm.alloc(outCap);

  try {
    const t0 = performance.now();
    const written = wasm.enroll_slot(
      seedPtr, bitsPtr, confPtr, numSurfaces, numPoses, blocks, lockers,
      storyPtr, storyBytes.length, vmkPtr, secretPtr, secretBytes.length, outPtr, outCap
    );
    const ms = performance.now() - t0;
    if (written <= 0) throw new Error(`WASM enroll failed (code ${written})`);
    return { slotBytes: new Uint8Array(wasm.memory.buffer, outPtr, written).slice(), vmk, ms };
  } finally {
    wasm.dealloc(seedPtr, 32);
    wasm.dealloc(vmkPtr, 32);
    wasm.dealloc(bitsPtr, bitsFlat.length);
    wasm.dealloc(confPtr, confFlat.byteLength);
    if (storyPtr) wasm.dealloc(storyPtr, storyBytes.length);
    if (secretPtr) wasm.dealloc(secretPtr, secretBytes.length);
    wasm.dealloc(outPtr, outCap);
  }
}

async function runRecover(slotBytes, surfacePools, storyStr) {
  if (cryptoWorker) {
    return callWorker("recover", { slotBytes, surfacePools, storyStr });
  }
  const numSurfaces = surfacePools.length;
  const storyBytes = new TextEncoder().encode(storyStr.trim());
  const secretCap = 8192;

  const bitsFlat = new Uint8Array(numSurfaces * BITS_PER_SURFACE);
  const roisFlat = new Uint8Array(numSurfaces * ROI_LEN);
  for (let s = 0; s < numSurfaces; s++) {
    bitsFlat.set(surfacePools[s].bits, s * BITS_PER_SURFACE);
    roisFlat.set(surfacePools[s].meanRoi, s * ROI_LEN);
  }

  const slotPtr = wasmWriteBytes(slotBytes);
  const bitsPtr = wasmWriteBytes(bitsFlat);
  const roisPtr = wasmWriteBytes(roisFlat);
  const storyPtr = storyBytes.length ? wasmWriteBytes(storyBytes) : 0;
  const outVmkPtr = wasm.alloc(32);
  const outSecretPtr = wasm.alloc(secretCap);
  const outStatsPtr = wasm.alloc(6 * 4);

  try {
    const t0 = performance.now();
    const rc = wasm.recover_slot(
      slotPtr, slotBytes.length, bitsPtr, roisPtr, numSurfaces,
      storyPtr, storyBytes.length, outVmkPtr, outSecretPtr, secretCap, outStatsPtr
    );
    const ms = performance.now() - t0;
    const stats = new Uint32Array(wasm.memory.buffer, outStatsPtr, 6).slice();
    const matchedMask = stats[0];
    const secretLen = stats[1];
    const checks = [stats[2], stats[3], stats[4], stats[5]];

    if (rc === 1) {
      const vmk = new Uint8Array(wasm.memory.buffer, outVmkPtr, 32).slice();
      const secretBytes = new Uint8Array(wasm.memory.buffer, outSecretPtr, secretLen).slice();
      return { ok: true, vmk, secretText: new TextDecoder().decode(secretBytes), matchedMask, checks, ms };
    }
    return { ok: false, invalid: rc < 0, matchedMask, checks, ms };
  } finally {
    wasm.dealloc(slotPtr, slotBytes.length);
    wasm.dealloc(bitsPtr, bitsFlat.length);
    wasm.dealloc(roisPtr, roisFlat.length);
    if (storyPtr) wasm.dealloc(storyPtr, storyBytes.length);
    wasm.dealloc(outVmkPtr, 32);
    wasm.dealloc(outSecretPtr, secretCap);
    wasm.dealloc(outStatsPtr, 6 * 4);
  }
}

function parseSlotHeader(bytes) {
  if (bytes.length < 130 || ![2, 4].includes(bytes[8]) || bytes[9] < 1 || bytes[9] > 8) return null;
  if (new TextDecoder().decode(bytes.slice(0, 8)) !== "PALMRDR2") return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PALMRDR2 fixed header, encrypted message and one kind byte per surface.
  const lockers = dv.getUint16(10, true);
  const messageSize = dv.getUint32(126, true);
  const lockerSize = 104 + bytes[9] * (23 * 2 + 2);
  if (!lockers || lockers > 4096 || messageSize > 65536 ||
      bytes.length !== 130 + messageSize + bytes[8] * (1 + lockers * lockerSize)) return null;
  return {
    numSurfaces: bytes[8],
    blocks: bytes[9],
    lockers,
    poses: bytes[12],
    hasStory: bytes[13] !== 0,
  };
}

function setActiveSlot(bytes, name) {
  const hdr = parseSlotHeader(bytes);
  activeSlotBytes = hdr ? bytes : null;
  activeSlotMeta = hdr;
  recoverStoryEl.value = "";
  recoverStoryWrap.hidden = !hdr?.hasStory;
  startRecoverBtn.disabled = !hdr;
  if (!hdr) {
    slotStatusEl.textContent = "Choose a valid .palm file from this version.";
    return;
  }
  const surfaces = hdr.numSurfaces === 4 ? "palms and knuckles" : "palms only";
  slotStatusEl.textContent = `${name} · ${Math.round(bytes.length / 1024)} KB · ${surfaces}`;
}

// --- Steps (continuous multi-pose per surface: 2 steps desktop, 4 steps mobile) ---
const TWO_HAND = {
  palms: {
    label: "Palms",
    cue: "Show both palms",
    hint: "Hold both hands up, palms flat and facing the camera.",
    tiltHint: "Tilt both palms slightly and hold still.",
  },
  knuckles: {
    label: "Knuckles",
    cue: "Show backs of both hands",
    hint: "Turn your hands over so your knuckles face the camera.",
    tiltHint: "Tilt your knuckles slightly and hold still.",
  },
};

// One-hand order needs only one switch of the phone: left palm, left knuckles, then the right hand.
const ONE_HAND = [
  {
    hand: "left", side: "palms", surfaceIdx: 0, label: "Left palm",
    cue: "Show your left palm",
    hint: "Hold the phone in your right hand and show your left palm.",
    tiltHint: "Tilt your left palm slightly and hold still.",
  },
  {
    hand: "left", side: "knuckles", surfaceIdx: 2, label: "Left knuckles",
    cue: "Show your left knuckles",
    hint: "Turn your left hand over so the knuckles face the camera.",
    tiltHint: "Tilt your left knuckles slightly and hold still.",
  },
  {
    hand: "right", side: "palms", surfaceIdx: 1, label: "Right palm",
    cue: "Show your right palm",
    hint: "Hold the phone in your left hand and show your right palm.",
    tiltHint: "Tilt your right palm slightly and hold still.",
  },
  {
    hand: "right", side: "knuckles", surfaceIdx: 3, label: "Right knuckles",
    cue: "Show your right knuckles",
    hint: "Turn your right hand over so the knuckles face the camera.",
    tiltHint: "Tilt your right knuckles slightly and hold still.",
  },
];

function buildEnrollSteps(oneHand, numSurfaces, numPoses) {
  const base = oneHand
    ? (numSurfaces === 4 ? ONE_HAND : [ONE_HAND[0], ONE_HAND[2]]).map((s) => ({ mode: "one", poses: numPoses, ...s }))
    : (numSurfaces === 4 ? ["palms", "knuckles"] : ["palms"]).map((side) => ({ mode: "two", side, poses: numPoses, ...TWO_HAND[side] }));
  return base;
}

function buildRecoverSteps(oneHand, numSurfaces) {
  return buildEnrollSteps(oneHand, numSurfaces, 1);
}

function stepHint(step) {
  return subPose > 0 ? step.tiltHint : step.hint;
}

function stepCue(step) {
  return subPose > 0 ? "Tilt slightly and hold" : step.cue;
}

function renderSteps(current) {
  stepsEl.innerHTML = steps
    .map((s, i) => {
      const st = i < current ? "done" : i === current ? "current" : "pending";
      const right = st === "done" ? "done" : st === "pending" && s.poses > 1 ? `${s.poses} angles` : "";
      return `<li data-state="${st}"><span class="n">${i + 1}</span><span>${s.label}</span><span class="s">${right}</span><span class="bar"><i></i></span></li>`;
    })
    .join("");

  stepPipsEl.innerHTML = steps
    .map((_, i) => {
      const st = i < current ? "done" : i === current ? "current" : "pending";
      return `<span data-state="${st}"><i></i></span>`;
    })
    .join("");
}

// Progress within the active continuous step (spans sub-poses smoothly 0 -> 1).
function setProgress(localFrac, label) {
  const step = steps[stepIdx];
  const totalPoses = step?.poses || 1;
  const overall = Math.min(1, (subPose + localFrac) / totalPoses);

  const li = stepsEl.children[stepIdx];
  if (li) {
    li.querySelector(".bar i").style.transform = `scaleX(${overall})`;
    const s = li.querySelector(".s");
    const statusText = totalPoses > 1 && label ? `${subPose + 1}/${totalPoses} · ${label}` : label;
    if (s.textContent !== statusText) s.textContent = statusText;
  }
  const pip = stepPipsEl.children[stepIdx];
  if (pip) {
    const fill = pip.querySelector("i");
    if (fill) fill.style.transform = `scaleX(${overall})`;
  }
  guideProgress = overall;
  stageBarFill.style.transform = `scaleX(${overall})`;
}

const posesNeeded = () => (mode === "recover" ? 1 : parseInt(enrollPosesEl.value, 10));

function clearTiles() {
  const need = posesNeeded();
  tiles.forEach((t, i) => {
    tileLocked[i] = false;
    t.ctx.clearRect(0, 0, ROI_SIZE, ROI_SIZE);
    t.imgData.data.fill(0);
    t.el.removeAttribute("data-new");
    t.el.removeAttribute("data-result");
    t.el.removeAttribute("data-hit");
    t.status.textContent = `0/${need}`;
  });
}

function captureTile(i, pool) {
  const t = tiles[i];
  drawGrayRoi(t, pool.meanRoi);
  tileLocked[i] = true;
  t.status.textContent = `${capturedSurfaces[i].length}/${posesNeeded()}`;
  t.el.removeAttribute("data-new");
  void t.el.offsetWidth; // restart the entrance animation
  t.el.setAttribute("data-new", "");
}

const fingerprintCanvas = $("keyFingerprint");
const fingerprintPlate = createPlate(fingerprintCanvas);
let copyTimer = 0;

function showFingerprint(digest) {
  draw(fingerprintPlate.master, sample(digest));
  fingerprintPlate.present();
  $("fingerprintCode").textContent = formatHexGroups(toHex(digest.subarray(0, 8)));
}

function revealKey(reveal) {
  revealBtn.textContent = reveal ? "Hide" : "Reveal";
  revealBtn.setAttribute("aria-expanded", String(reveal));
  keyEl.hidden = !reveal;
  keyEl.textContent = reveal ? formatHexGroups(toHex(displayedKey)) : "";
}

revealBtn.addEventListener("click", () => revealKey(keyEl.hidden));
copyBtn.addEventListener("click", async () => {
  const key = displayedKey;
  let copied = false;
  try {
    await navigator.clipboard.writeText(toHex(key));
    copied = true;
  } catch {
    // Manual selection remains available when clipboard permission is denied.
  }
  if (key !== displayedKey) return;
  if (!copied) revealKey(true);
  copyBtn.textContent = copied ? "Copied" : "Copy manually";
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { copyBtn.textContent = "Copy"; }, 1600);
});

function clearResult() {
  $("fingerprintCode").textContent = "";
  clearTimeout(copyTimer);
  displayedKey = null;
  keyEl.textContent = recoverSecretEl.textContent = "";
  copyBtn.textContent = "Copy";
  comparison.open = false;
  comparison.hidden = true;
  for (const canvas of [fingerprintCanvas, fingerprintPlate.master, $("originalBits"), $("newBits")]) {
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }
}

function firstReading(surfaces) {
  const bits = new Uint8Array(surfaces.length * BITS_PER_SURFACE);
  surfaces.forEach(([pose], i) => bits.set(pose.bits, i * BITS_PER_SURFACE));
  return bits;
}

function compareReadings(original, current) {
  const changes = original.map((bit, i) => bit ^ current[i]);
  const count = changes.reduce((total, bit) => total + bit, 0);
  for (const [canvas, bits] of [[$("originalBits"), original], [$("newBits"), current]]) {
    canvas.width = 40 * 16;
    canvas.height = bits.length / 40 * 16;
    const ctx = canvas.getContext("2d");
    ctx.strokeStyle = BONE;
    ctx.lineWidth = 2;
    bits.forEach((bit, i) => {
      const x = (i % 40) * 16 + 2;
      const y = Math.floor(i / 40) * 16 + 2;
      ctx.fillStyle = bit ? BRASS : "#632932";
      ctx.fillRect(x, y, 12, 12);
      if (changes[i]) ctx.strokeRect(x, y, 12, 12);
    });
  }
  $("compareLabel").textContent = `Compare readings · ${count} of ${original.length} feature bits changed`;
  comparison.hidden = false;
  return count;
}

function ringTiles(indices) {
  indices.forEach((i, n) => {
    tiles[i].el.style.setProperty("--i", n);
    tiles[i].el.setAttribute("data-hit", "");
  });
}

function liveTile(i, roi, active) {
  if (active || !tileLocked[i]) drawGrayRoi(tiles[i], roi);
}

function updateOptionsMeta() {
  const enrollParts = [];
  if (captureStyleEl.value === "one") enrollParts.push("one hand");
  else if (captureStyleEl.value === "two") enrollParts.push("two hands");
  if (enrollSurfacesEl.value === "2") enrollParts.push("palms only");
  if (enrollBlocksEl.value === "4") enrollParts.push("strict");
  if (enrollPosesEl.value === "1") enrollParts.push("1 angle");
  if (enrollStoryEl.value.trim()) enrollParts.push("passphrase");
  if (!soundEnabledEl.checked) enrollParts.push("muted");
  enrollOptionsMeta.textContent = enrollParts.join(" · ");

  const recParts = [];
  if (recoverCaptureStyleEl.value === "one") recParts.push("one hand");
  else if (recoverCaptureStyleEl.value === "two") recParts.push("two hands");
  if (!recoverSoundEnabledEl.checked) recParts.push("muted");
  recoverOptionsMeta.textContent = recParts.join(" · ");
}

// The presentation can change without modifying the capture state machine.
function showView(view) {
  const idle = ["home", "recover", "error", "miss"].includes(view);
  const done = view === "result";
  appEl.dataset.view = view;
  appEl.classList.toggle("is-unlocked", done);
  tabEnroll.hidden = view === "home" || (!idle && !done);
  tabRecover.hidden = view !== "home";
  panelEnroll.hidden = !idle || mode !== "enroll";
  panelRecover.hidden = !idle || mode !== "recover";
  cancelBtn.hidden = idle || done;
  $("resetBtn").hidden = !(idle || done) || !(enrollment || activeSlotBytes);
  resultEl.hidden = $("fingerprint").hidden = !done;
  stepsEl.hidden = stepPipsEl.hidden = view !== "scan";
  eyebrow.textContent = view === "home" ? home.label : mode === "recover" ? "Key recovery" : "Key enrollment";
  if (view !== "home") titleEl.focus({ preventScroll: true });
}

function showIdle() {
  if (mode === "enroll") {
    titleEl.innerHTML = home.title;
    say(home.hint);
    showView("home");
  } else {
    say(activeSlotBytes
      ? "Your .palm file is loaded. Scan the same hands you used to create it."
      : "Load your .palm file, then scan the same hands you used to create it.", "Recover your key");
    startRecoverBtn.disabled = !activeSlotBytes;
    showView("recover");
  }
  syncStageChrome();
  updateOptionsMeta();
}

function resetFlow() {
  clearTimeout(pauseTimerId);
  pauseTimerId = null;
  lastPauseStep = null;
  switchSince = 0;
  switchSawClear = false;
  flowSeq += 1;
  state = "idle";
  stepIdx = 0;
  subPose = 0;
  readySince = null;
  prevCenters = null;
  burstLeftRois = [];
  burstRightRois = [];
  burstSingleRois = [];
  capturedSurfaces = [[], [], [], []];
  guideProgress = 0;
  syncStageChrome();
}

captureStyleEl.addEventListener("change", () => {
  recoverCaptureStyleEl.value = captureStyleEl.value;
  updateOptionsMeta();
});
recoverCaptureStyleEl.addEventListener("change", () => {
  captureStyleEl.value = recoverCaptureStyleEl.value;
  updateOptionsMeta();
});
enrollSurfacesEl.addEventListener("change", updateOptionsMeta);
enrollPosesEl.addEventListener("change", updateOptionsMeta);
enrollBlocksEl.addEventListener("change", updateOptionsMeta);
enrollStoryEl.addEventListener("input", updateOptionsMeta);
soundEnabledEl.addEventListener("change", () => {
  recoverSoundEnabledEl.checked = soundEnabledEl.checked;
  updateOptionsMeta();
});
recoverSoundEnabledEl.addEventListener("change", () => {
  soundEnabledEl.checked = recoverSoundEnabledEl.checked;
  updateOptionsMeta();
});

function switchTab(tab) {
  resetFlow();
  stopCamera();
  clearResult();
  mode = tab;
  clearTiles();
  for (const options of document.querySelectorAll(".options")) options.open = false;
  showIdle();
}

tabEnroll.addEventListener("click", () => {
  switchTab("enroll");
  startEnrollBtn.focus({ preventScroll: true });
});
tabRecover.addEventListener("click", () => switchTab("recover"));
goRecoverBtn.addEventListener("click", () => {
  switchTab("recover");
  if (activeSlotMeta.hasStory) recoverStoryEl.focus();
  else beginFlow();
});
$("resetBtn").addEventListener("click", () => {
  enrollment = activeSlotBytes = activeSlotMeta = null;
  enrollSecretEl.value = enrollStoryEl.value = recoverStoryEl.value = "";
  recoverStoryWrap.hidden = true;
  slotStatusEl.textContent = "Drop your .palm file here or choose one.";
  tabEnroll.click();
});

function failFlow(err) {
  resetFlow();
  stopCamera();
  clearTiles();
  showView("error");
  const messages = {
    NotAllowedError: "Allow camera access in your browser settings and try again.",
    NotFoundError: "Connect a camera and try again.",
    NotReadableError: "Close other apps using your camera and try again.",
  };
  say(messages[err.name] || err.message, "Couldn’t start scan");
}

async function beginFlow() {
  if (state !== "idle") return;
  primeAudio();
  resetFlow();
  clearResult();
  clearTiles();
  const seq = flowSeq;
  state = "starting";
  const enroll = mode === "enroll";
  const n = enroll ? Number(enrollSurfacesEl.value) : activeSlotMeta.numSurfaces;
  tiles.forEach((tile, i) => { tile.el.hidden = i >= n; });
  steps = enroll
    ? buildEnrollSteps(isOneHandMode(captureStyleEl), n, Number(enrollPosesEl.value))
    : buildRecoverSteps(isOneHandMode(recoverCaptureStyleEl), n);
  showView("starting");
  say("Allow camera access to scan. Your images stay in this browser.", "Preparing camera");
  window.scrollTo({ top: 0, behavior: "instant" });
  try {
    await Promise.all([startCamera(false, seq).then(() => {
      if (seq === flowSeq) say("Camera ready. Loading the hand tracker…");
    }), prepareScanner()]);
    if (seq !== flowSeq) return;
    state = "wait_step";
    renderSteps(0);
    say(stepHint(steps[0]), steps[0].label);
    setStageCue(stepCue(steps[0]));
    syncStageChrome();
    showView("scan");
    refreshCameraCount(seq);
    tick();
  } catch (err) {
    if (seq === flowSeq) failFlow(err);
  }
}

startEnrollBtn.addEventListener("click", beginFlow);
startRecoverBtn.addEventListener("click", () => {
  if (!activeSlotBytes || !activeSlotMeta) return;
  if (activeSlotMeta.hasStory && !recoverStoryEl.value.trim()) {
    recoverStoryEl.focus();
    say("Enter the passphrase you set when you enrolled.");
    return;
  }
  beginFlow();
});
recoverStoryEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !startRecoverBtn.disabled) startRecoverBtn.click();
});
cancelBtn.addEventListener("click", () => switchTab(mode));
window.addEventListener("pagehide", () => {
  if (state !== "idle") switchTab(mode);
});

downloadSlotBtn.addEventListener("click", async () => {
  if (!activeSlotBytes) return;
  const fname = activeSlotMeta?.numSurfaces === 4 ? "full-hands.palm" : "dual-palms.palm";
  if (canNativeShareFile()) {
    try {
      const file = new File([activeSlotBytes], fname, { type: "application/octet-stream" });
      await navigator.share({ files: [file], title: fname });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }
  const blob = new Blob([activeSlotBytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fname;
  a.click();
  URL.revokeObjectURL(url);
});

async function loadSlotFile(file) {
  if (!file || state !== "idle") return;
  const seq = ++flowSeq;
  startRecoverBtn.disabled = true;
  try {
    // The largest supported PALMRDR2 envelope is less than 8 MiB.
    const bytes = file.size > 8 * 1024 * 1024 ? new Uint8Array() : new Uint8Array(await file.arrayBuffer());
    if (seq !== flowSeq) return;
    setActiveSlot(bytes, file.name);
  } catch {
    if (seq !== flowSeq) return;
    setActiveSlot(new Uint8Array(), file.name);
  }
  clearTiles();
  showIdle();
}

loadSlotBtn.addEventListener("click", () => slotFileInput.click());
slotFileInput.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = ""; // let the same file be chosen again
  await loadSlotFile(file);
});

slotDropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  slotDropzone.classList.add("is-drag");
});
slotDropzone.addEventListener("dragleave", () => {
  slotDropzone.classList.remove("is-drag");
});
slotDropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  slotDropzone.classList.remove("is-drag");
  const file = e.dataTransfer?.files?.[0];
  await loadSlotFile(file);
});

flipCamBtn.addEventListener("click", async () => {
  const seq = flowSeq;
  const prev = facingMode;
  flipCamBtn.disabled = true;
  facingMode = facingMode === "user" ? "environment" : "user";
  try {
    await startCamera(true, seq);
  } catch {
    if (seq !== flowSeq || state === "busy") return;
    facingMode = prev;
    try {
      await startCamera(false, seq);
    } catch (err) {
      if (seq === flowSeq) failFlow(err);
    }
  } finally {
    flipCamBtn.disabled = false;
  }
});

torchBtn.addEventListener("click", async () => {
  const track = stream?.getVideoTracks?.()[0];
  if (!track) return;
  const next = !torchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: next }] });
    torchOn = next;
    torchBtn.setAttribute("aria-pressed", String(torchOn));
  } catch (err) {
    console.warn("Torch toggle failed:", err);
  }
});

// --- Vision & Drawing Loop ---
let lastVideoTime = -1;

function syncVideoGeometry() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || (vw === videoCrop.rawW && vh === videoCrop.rawH)) return;
  videoCrop.rawW = vw;
  videoCrop.rawH = vh;
  if (vh > vw) {
    // Portrait mobile camera: center-crop cleanly to 4:3 so what's visible == 100% what's tracked
    videoCrop.sw = vw;
    videoCrop.sh = Math.round((vw * 3) / 4);
    videoCrop.sx = 0;
    videoCrop.sy = Math.round((vh - videoCrop.sh) / 2);
  } else {
    videoCrop.sx = 0;
    videoCrop.sy = 0;
    videoCrop.sw = vw;
    videoCrop.sh = vh;
  }
  workCanvas.width = videoCrop.sw;
  workCanvas.height = videoCrop.sh;
  stageCanvas.width = videoCrop.sw;
  stageCanvas.height = videoCrop.sh;
}

// Brand-matched hand silhouette vector (thumb on left by default; mirrored via expectedCrossSign)
const HAND_OUTLINE = new Path2D(
  "M19.5 40L19.5 36.5Q16.8 35 15.6 32.4L10.8 24.4A1.6 1.6 0 0 1 13.4 22.6L16.2 26.5L16.2 14.4A1.4 1.4 0 0 1 19 14.4L19 21.5L20.4 21.5L20.4 11.4A1.4 1.4 0 0 1 23.2 11.4L23.2 21.5L24.6 21.5L24.6 12.9A1.4 1.4 0 0 1 27.4 12.9L27.4 21.5L28.8 21.5L28.8 16.7A1.2 1.2 0 0 1 31.2 16.7L31.2 31Q31.2 35 28.6 36.5L28.6 40"
);
const PALM_CREASES = new Path2D(
  "M29.2 25.0Q24.8 25.6 20.2 24.4M18.8 27.2Q23.4 28.0 28.2 29.4M18.8 27.6Q22.4 30.8 22.8 34.8"
);
const KNUCKLE_MARKS = new Path2D(
  "M16.7 17.5H18.5M16.7 18.6H18.5" +
  "M20.9 15.6H22.7M20.9 16.7H22.7" +
  "M25.1 16.9H26.9M25.1 18.0H26.9" +
  "M29.2 19.6H30.8M29.2 20.6H30.8" +
  "M16.8 23.2Q17.6 22.4 18.4 23.2M21.0 22.8Q21.8 22.0 22.6 22.8M25.2 23.2Q26.0 22.4 26.8 23.2M29.2 24.0Q30.0 23.2 30.8 24.0"
);

function drawHandGuide(cx, cy, targetH, hand, side, { locked = false, tiltDeg = 0 } = {}) {
  const displayW = stageCanvas.clientWidth || stageCanvas.width;
  const pxScale = Math.max(1, stageCanvas.width / displayW);
  const s = targetH / 30;
  const mirrorX = expectedCrossSign(hand, side) < 0 ? -1 : 1;

  stageCtx.save();
  stageCtx.translate(cx, cy);
  if (state === "wait_step" || state === "pause_subpose") {
    const radius = Math.min(targetH * 0.6, stageCanvas.width * (steps[stepIdx].mode === "one" ? 0.46 : 0.21));
    stageCtx.lineWidth = pxScale;
    stageCtx.strokeStyle = "rgba(234,202,146,.55)";
    stageCtx.beginPath();
    stageCtx.arc(0, 0, radius, 0, Math.PI * 2);
    stageCtx.stroke();
    if (guideProgress > 0) {
      stageCtx.lineWidth = 3 * pxScale;
      stageCtx.strokeStyle = "#f4d18a";
      stageCtx.beginPath();
      stageCtx.arc(0, 0, radius, -Math.PI / 2, Math.PI * (guideProgress * 2 - 0.5));
      stageCtx.stroke();
    }
  }
  if (tiltDeg) {
    const angle = side === "knuckles" ? -tiltDeg : tiltDeg;
    stageCtx.rotate((angle * Math.PI) / 180);
  }
  stageCtx.scale(mirrorX * s, s);
  stageCtx.translate(-21.5, -25.5);

  stageCtx.lineCap = "round";
  stageCtx.lineJoin = "round";
  stageCtx.shadowColor = "rgba(30, 7, 11, 0.85)";
  stageCtx.shadowBlur = 4 * pxScale;

  stageCtx.strokeStyle = locked ? "rgba(201,168,102,.25)" : "rgba(234,202,146,.92)";
  stageCtx.lineWidth = (1.85 * pxScale) / s;
  stageCtx.stroke(HAND_OUTLINE);

  stageCtx.strokeStyle = locked ? "rgba(201,168,102,.22)" : BRASS;
  stageCtx.lineWidth = (1.3 * pxScale) / s;
  stageCtx.stroke(side === "knuckles" ? KNUCKLE_MARKS : PALM_CREASES);
  stageCtx.restore();
}

function drawOverlay(det, label, color) {
  const displayW = stageCanvas.clientWidth || stageCanvas.width;
  const scale = Math.max(1, stageCanvas.width / displayW);
  stageCtx.strokeStyle = color;
  stageCtx.lineWidth = (det.kind === "knuckles" ? 1.8 : 2.2) * scale;
  for (const q of det.quads) {
    stageCtx.beginPath();
    stageCtx.moveTo(q[0], q[1]);
    stageCtx.lineTo(q[2], q[3]);
    stageCtx.lineTo(q[4], q[5]);
    stageCtx.lineTo(q[6], q[7]);
    stageCtx.closePath();
    stageCtx.stroke();
  }
  stageCtx.fillStyle = color;
  const dotR = 3.0 * scale;
  for (const [px, py] of det.pts) {
    stageCtx.beginPath();
    stageCtx.arc(px, py, dotR, 0, Math.PI * 2);
    stageCtx.fill();
  }
  const firstQ = det.quads[0];
  const fontPx = Math.round(12 * scale);
  stageCtx.font = `${fontPx}px 'IBM Plex Mono', ui-monospace, monospace`;
  stageCtx.fillText(label, firstQ[0], Math.max(fontPx + 6, firstQ[1] - 6 * scale));
}

function tick() {
  cameraFrame = requestAnimationFrame(tick);
  if (!stream || video.readyState < 2 || !video.videoWidth) return;
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;

  syncVideoGeometry();
  const w = workCanvas.width;
  const h = workCanvas.height;

  workCtx.save();
  if (facingMode === "user") {
    workCtx.translate(w, 0);
    workCtx.scale(-1, 1);
  }
  workCtx.drawImage(video, videoCrop.sx, videoCrop.sy, videoCrop.sw, videoCrop.sh, 0, 0, w, h);
  workCtx.restore();

  stageCtx.drawImage(workCanvas, 0, 0, stageCanvas.width, stageCanvas.height);

  let res;
  try {
    res = handLandmarker.detectForVideo(workCanvas, performance.now());
  } catch {
    handLandmarker.close();
    handLandmarker = null;
    scannerReady = null;
    failFlow(new Error("Tracking stopped. Restart the scan to reload the hand tracker."));
    return;
  }
  const lms = res.landmarks || [];

  // Smart hand-switch gate: wait until the previous hand actually leaves frame (or 3.5s safety cap)
  if (state === "wait_switch") {
    const nextStep = steps[stepIdx];
    if (nextStep?.mode === "one") {
      drawHandGuide(w * 0.5, h * 0.45, Math.min(w, h) * 0.62, nextStep.hand, nextStep.side, { locked: false });
    }
    const elapsed = performance.now() - switchSince;
    if (elapsed >= 700 && lms.length === 0) switchSawClear = true;
    if ((switchSawClear && elapsed >= 1000) || elapsed >= 3500) {
      state = "wait_step";
      say(stepHint(nextStep), nextStep.label);
      setStageCue(stepCue(nextStep));
      syncStageChrome();
    }
    return;
  }

  const activeStep = state === "wait_step" ? steps[stepIdx] : null;
  const oneHandActive = activeStep
    ? activeStep.mode === "one"
    : (state === "pause_step" || state === "pause_subpose") && lastPauseStep
      ? lastPauseStep.mode === "one"
      : isOneHandMode(captureStyleEl);

  if (oneHandActive) {
    tickOneHand(lms, w, h, activeStep);
  } else {
    tickTwoHands(lms, w, h, activeStep);
  }
}

function holdProgress(elapsed, holdMs) {
  setProgress(0.6 * Math.min(1, elapsed / holdMs), "hold");
  say(subPose > 0 ? "Hold tilted angle…" : "Hold still.");
  setStageCue(subPose > 0 ? "Hold tilted angle…" : "Hold still…", "ready");
}

function burstProgress(n) {
  setProgress(0.6 + (0.4 * n) / BURST_FRAMES, `${n}/${BURST_FRAMES}`);
  const msg = `Capturing ${n} of ${BURST_FRAMES}`;
  say(`${msg}.`);
  setStageCue(msg, "ready");
}

function tickOneHand(lms, w, h, activeStep) {
  if (state === "pause_step" || state === "pause_subpose" || state === "busy") {
    const preview = state === "pause_subpose" ? lastPauseStep : state === "pause_step" ? steps[stepIdx] : null;
    if (preview) {
      drawHandGuide(w * 0.5, h * 0.45, Math.min(w, h) * 0.62, preview.hand, preview.side, {
        locked: false,
        tiltDeg: state === "pause_subpose" ? 16 : 0,
      });
    }
    return;
  }

  let bestLm = null;
  let bestSpan = 0;
  for (const lm of lms) {
    const sp = Math.hypot((lm[17].x - lm[5].x) * w, (lm[17].y - lm[5].y) * h);
    if (sp > bestSpan) {
      bestSpan = sp;
      bestLm = lm;
    }
  }

  const renderSide = activeStep ? activeStep.side : "palms";
  const renderHand = activeStep ? activeStep.hand : "left";
  const want = `${renderHand} ${renderSide === "knuckles" ? "knuckles" : "palm"}`;

  let det = null;
  if (bestLm) {
    const rgbaPtr = uploadFrameToWasm(workCtx.getImageData(0, 0, w, h).data);
    det = renderSide === "knuckles" ? wasmWarpKnuckles(rgbaPtr, w, h, bestLm) : wasmWarpPalm(rgbaPtr, w, h, bestLm);
  }

  let orientOk = true;
  if (det && activeStep) {
    const exp = expectedCrossSign(activeStep.hand, activeStep.side);
    orientOk = det.cross * exp > 0;
  }

  const idx = activeStep ? activeStep.surfaceIdx : 0;
  if (det) liveTile(idx, det.roi, !!activeStep);

  const maxJitter = Math.max(14, Math.min(w, h) * 0.032);
  let steady = false;
  if (det) {
    if (prevCenters) {
      steady = Math.hypot(det.cx - prevCenters.cx, det.cy - prevCenters.cy) < maxJitter;
    } else {
      steady = true;
    }
    prevCenters = { cx: det.cx, cy: det.cy };
  } else {
    prevCenters = null;
  }

  const isCapturing = state === "wait_step" && burstSingleRois.length > 0;
  if (state === "wait_step" && activeStep) {
    drawHandGuide(w * 0.5, h * 0.45, Math.min(w, h) * 0.62, activeStep.hand, activeStep.side, {
      locked: !!(det && det.okSize && orientOk),
      tiltDeg: subPose > 0 ? 16 : 0,
    });
  }
  if (det) {
    drawOverlay(det, want, isCapturing ? BONE : det.okSize && orientOk ? BRASS : MUTED);
  }

  if (state !== "wait_step" || !activeStep) return;

  const now = performance.now();
  const holdMs = 900;

  if (burstSingleRois.length > 0 && det && orientOk) {
    burstSingleRois.push(det.roi);
    burstProgress(burstSingleRois.length);
    if (burstSingleRois.length >= BURST_FRAMES) onOneHandBurstComplete(activeStep);
    return;
  }
  if (burstSingleRois.length) burstSingleRois = [];

  if (det && det.okSize && orientOk && steady) {
    if (readySince === null) readySince = now;
    const elapsed = now - readySince;
    holdProgress(elapsed, holdMs);
    if (elapsed >= holdMs) {
      burstSingleRois.push(det.roi);
    }
  } else {
    readySince = null;
    setProgress(0, "looking");
    if (!det) {
      say(stepHint(activeStep));
      setStageCue(stepCue(activeStep));
    } else if (!orientOk) {
      const msg = `Wrong side — show your ${want}.`;
      say(msg);
      setStageCue(msg, "warn");
    } else if (!det.okSize) {
      say("Move your hand a little closer.");
      setStageCue("Move your hand closer");
    } else {
      const msg = subPose > 0 ? "Tilt slightly and hold still." : "Hold still.";
      say(msg);
      setStageCue(subPose > 0 ? "Tilt slightly, hold still" : "Hold still");
    }
  }
}

function tickTwoHands(lms, w, h, activeStep) {
  if (state === "pause_step" || state === "pause_subpose" || state === "busy") {
    const preview = state === "pause_subpose" ? lastPauseStep : state === "pause_step" ? steps[stepIdx] : null;
    if (preview) {
      const gh = Math.min(w, h) * 0.58;
      const tilt = state === "pause_subpose" ? 16 : 0;
      drawHandGuide(w * 0.28, h * 0.46, gh, "left", preview.side, { tiltDeg: -tilt });
      drawHandGuide(w * 0.72, h * 0.46, gh, "right", preview.side, { tiltDeg: tilt });
    }
    return;
  }

  let leftLm = null, rightLm = null;
  if (lms.length >= 2) {
    const sorted = lms
      .slice(0, 2)
      .map((lm) => ({ lm, cx: 0.5 * (lm[5].x + lm[17].x) * w }))
      .sort((a, b) => a.cx - b.cx);
    leftLm = sorted[0].lm;
    rightLm = sorted[1].lm;
  } else if (lms.length === 1) {
    const cx = 0.5 * (lms[0][5].x + lms[0][17].x) * w;
    if (cx < w * 0.5) leftLm = lms[0];
    else rightLm = lms[0];
  }

  const detectedSide = leftLm && rightLm ? detectTwoHandOrientation(leftLm, rightLm, w, h) : "none";
  const renderMode = activeStep ? activeStep.side : detectedSide === "knuckles" ? "knuckles" : "palms";

  let leftDet = null, rightDet = null;
  if (leftLm || rightLm) {
    const rgbaPtr = uploadFrameToWasm(workCtx.getImageData(0, 0, w, h).data);
    const warpFn = renderMode === "knuckles" ? wasmWarpKnuckles : wasmWarpPalm;
    if (leftLm) leftDet = warpFn(rgbaPtr, w, h, leftLm);
    if (rightLm) rightDet = warpFn(rgbaPtr, w, h, rightLm);
  }

  const base = renderMode === "knuckles" ? 2 : 0;
  if (leftDet) liveTile(base, leftDet.roi, !!activeStep);
  if (rightDet) liveTile(base + 1, rightDet.roi, !!activeStep);

  const maxJitter = Math.max(14, Math.min(w, h) * 0.020);
  let steady = false;
  if (leftDet && rightDet) {
    if (prevCenters && prevCenters.lx !== undefined) {
      const jl = Math.hypot(leftDet.cx - prevCenters.lx, leftDet.cy - prevCenters.ly);
      const jr = Math.hypot(rightDet.cx - prevCenters.rx, rightDet.cy - prevCenters.ry);
      steady = Math.max(jl, jr) < maxJitter;
    } else {
      steady = true;
    }
    prevCenters = { lx: leftDet.cx, ly: leftDet.cy, rx: rightDet.cx, ry: rightDet.cy };
  } else {
    prevCenters = null;
  }

  const orientationOk = activeStep ? detectedSide === activeStep.side : true;
  const bothReady = leftDet && rightDet && leftDet.okSize && rightDet.okSize && orientationOk && steady;
  const isCapturingBurst = state === "wait_step" && burstLeftRois.length > 0;
  const noun = renderMode === "knuckles" ? "knuckles" : "palm";

  if (state === "wait_step" && activeStep) {
    const gh = Math.min(w, h) * 0.58;
    const tilt = subPose > 0 ? 16 : 0;
    drawHandGuide(w * 0.28, h * 0.46, gh, "left", activeStep.side, {
      locked: !!(leftDet && leftDet.okSize && orientationOk),
      tiltDeg: -tilt,
    });
    drawHandGuide(w * 0.72, h * 0.46, gh, "right", activeStep.side, {
      locked: !!(rightDet && rightDet.okSize && orientationOk),
      tiltDeg: tilt,
    });
  }

  if (leftDet) {
    drawOverlay(leftDet, `left ${noun}`, isCapturingBurst ? BONE : leftDet.okSize && orientationOk ? BRASS : MUTED);
  }
  if (rightDet) {
    drawOverlay(rightDet, `right ${noun}`, isCapturingBurst ? BONE : rightDet.okSize && orientationOk ? BRASS : MUTED);
  }

  if (state !== "wait_step" || !activeStep) return;

  const now = performance.now();
  const holdMs = 1150;

  if (burstLeftRois.length > 0 && leftDet && rightDet && orientationOk) {
    burstLeftRois.push(leftDet.roi);
    burstRightRois.push(rightDet.roi);
    burstProgress(burstLeftRois.length);
    if (burstLeftRois.length >= BURST_FRAMES) onTwoHandBurstComplete(activeStep);
    return;
  }
  if (burstLeftRois.length) {
    burstLeftRois = [];
    burstRightRois = [];
  }

  if (bothReady) {
    if (readySince === null) readySince = now;
    const elapsed = now - readySince;
    holdProgress(elapsed, holdMs);
    if (elapsed >= holdMs) {
      burstLeftRois.push(leftDet.roi);
      burstRightRois.push(rightDet.roi);
    }
  } else {
    readySince = null;
    setProgress(0, "looking");
    if (!leftDet || !rightDet) {
      say(stepHint(activeStep));
      setStageCue(stepCue(activeStep));
    } else if (!orientationOk) {
      const msg = activeStep.side === "knuckles"
        ? "Turn your hands over — knuckles toward camera."
        : "Turn your palms toward the camera.";
      say(msg);
      setStageCue(msg, "warn");
    } else if (!leftDet.okSize || !rightDet.okSize) {
      say("Move your hands a little closer.");
      setStageCue("Move your hands closer");
    } else {
      const msg = subPose > 0 ? "Tilt slightly and hold still." : "Hold still.";
      say(msg);
      setStageCue(subPose > 0 ? "Tilt slightly, hold still" : "Hold still");
    }
  }
}

function onOneHandBurstComplete(completedStep) {
  const isKnuckle = completedStep.side === "knuckles";
  const pool = wasmPoolBurst(burstSingleRois, isKnuckle);
  burstSingleRois = [];
  readySince = null;
  prevCenters = null;

  capturedSurfaces[completedStep.surfaceIdx].push(pool);
  captureTile(completedStep.surfaceIdx, pool);
  playSnap();
  advanceStep(completedStep);
}

function onTwoHandBurstComplete(completedStep) {
  const isKnuckle = completedStep.side === "knuckles";
  const leftPool = wasmPoolBurst(burstLeftRois, isKnuckle);
  const rightPool = wasmPoolBurst(burstRightRois, isKnuckle);
  burstLeftRois = [];
  burstRightRois = [];
  readySince = null;
  prevCenters = null;

  const base = isKnuckle ? 2 : 0;
  capturedSurfaces[base].push(leftPool);
  capturedSurfaces[base + 1].push(rightPool);
  captureTile(base, leftPool);
  captureTile(base + 1, rightPool);
  playSnap();
  advanceStep(completedStep);
}

function advanceStep(completedStep) {
  // Continuous second angle within the same step — no list jump, no flow break.
  if (subPose + 1 < completedStep.poses) {
    subPose += 1;
    state = "pause_subpose";
    lastPauseStep = completedStep;
    setProgress(0, "tilt");
    syncStageChrome();
    const msg = "Got it — tilt slightly for a second angle.";
    say(completedStep.tiltHint, completedStep.label);
    setStageCue(msg, "ready");
    clearTimeout(pauseTimerId);
    pauseTimerId = setTimeout(() => {
      pauseTimerId = null;
      if (state === "pause_subpose") {
        state = "wait_step";
        setStageCue(stepCue(completedStep));
        syncStageChrome();
      }
    }, 650);
    return;
  }

  subPose = 0;
  stepIdx += 1;
  guideProgress = 0;
  stageBarFill.style.transform = "scaleX(0)";
  if (stepIdx < steps.length) {
    const nextStep = steps[stepIdx];
    const switchedHand = nextStep.hand && completedStep.hand && nextStep.hand !== completedStep.hand;
    lastPauseStep = completedStep;
    renderSteps(stepIdx);

    if (switchedHand) {
      // Wait for the previous hand to leave the viewfinder while you swap which hand holds the phone.
      state = "wait_switch";
      switchSince = performance.now();
      switchSawClear = false;
      syncStageChrome();
      const msg = "Got it — switch which hand holds the phone.";
      say(msg, "Switch hands");
      setStageCue(msg, "ready");
      return;
    }

    state = "pause_step";
    syncStageChrome();
    const two = completedStep.mode === "two";
    const pauseMsg = two ? "Got it — turn your hands over." : "Got it — turn your hand over.";
    say(pauseMsg, "Turn over");
    setStageCue(pauseMsg, "ready");
    clearTimeout(pauseTimerId);
    pauseTimerId = setTimeout(() => {
      pauseTimerId = null;
      if (state === "pause_step") {
        state = "wait_step";
        say(stepHint(nextStep), nextStep.label);
        setStageCue(stepCue(nextStep));
        syncStageChrome();
      }
    }, 1350);
    return;
  }

  finishFlow();
}

function formatList(items) {
  if (items.length <= 1) return items[0] || "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

async function finishFlow() {
  const seq = flowSeq;
  const enroll = mode === "enroll";
  const n = enroll ? Number(enrollSurfacesEl.value) : activeSlotMeta.numSurfaces;
  const surfaces = capturedSurfaces.slice(0, n);
  const reading = firstReading(surfaces);
  state = "busy";
  stopCamera();
  renderSteps(steps.length);
  syncStageChrome();
  showView("busy");
  say(enroll ? "Binding a random 256-bit key to these readings." : "Checking your readings against the .palm file.",
    enroll ? "Creating your key" : "Checking your hands");

  try {
    const res = enroll
      ? await runEnroll(surfaces, Number(enrollBlocksEl.value), LOCKERS, enrollStoryEl.value, enrollSecretEl.value)
      : await runRecover(activeSlotBytes, surfaces.map(([pose]) => pose), recoverStoryEl.value);
    if (seq !== flowSeq) return;
    const missed = [];
    if (!enroll) {
      for (let i = 0; i < n; i++) {
        const hit = (res.matchedMask & (1 << i)) !== 0;
        tiles[i].el.dataset.result = hit ? "ok" : "miss";
        tiles[i].status.textContent = hit ? "matched" : "no match";
        if (!hit) missed.push(SURFACE_NAMES[i]);
      }
      if (!res.ok) {
        resetFlow();
        showView("miss");
        if (res.invalid) {
          say("The .palm file is damaged or from another version. Choose another file.", "Couldn’t read file");
        } else if (!missed.length) {
          say("The file could not be verified. Try a different copy.", "Recovery failed");
        } else {
          const hint = activeSlotMeta.hasStory ? "Check your passphrase and try again in even light." : "Try again in even light with your hands flat.";
          const reason = missed.length === n ? "No surfaces matched." : `${formatList(missed)} didn’t match.`;
          say(`${reason} ${hint}`, "Try another scan");
        }
        return;
      }
    }

    const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-256", res.vmk));
    if (seq !== flowSeq) return;
    resetFlow();
    if (enroll) {
      setActiveSlot(res.slotBytes, n === 4 ? "full-hands.palm" : "dual-palms.palm");
      enrollment = { file: res.slotBytes, reading, vmk: res.vmk };
      enrollStoryEl.value = enrollSecretEl.value = "";
      say("Your .palm file holds the encrypted key and recovery data. Keep it private. To test recovery, scan again" +
        (activeSlotMeta.hasStory ? " with your passphrase." : "."), "Your key is ready");
      $("resultMeta").textContent = `Bound in ${res.ms.toFixed(0)} ms · ${Math.round(res.slotBytes.length / 1024)} KB file`;
    } else {
      recoverStoryEl.value = "";
      const sameFile = enrollment && enrollment.file.length === activeSlotBytes.length &&
        (enrollment.file === activeSlotBytes || enrollment.file.every((b, i) => b === activeSlotBytes[i]));
      if (sameFile) {
        const changes = compareReadings(enrollment.reading, reading);
        const identical = res.vmk.every((b, i) => b === enrollment.vmk[i]);
        say(`${changes} of ${reading.length} feature bits changed. ` +
          (identical ? "All 256 key bits match the first scan." : "The key differs from the first scan."),
          identical ? "Same key recovered" : "Different key");
      } else {
        say("All required surfaces matched. This file has no enrollment reading in this tab to compare.", "Key recovered");
      }
      recoverSecretEl.textContent = res.secretText;
      $("resultMeta").textContent = `Recovered in ${res.ms.toFixed(0)} ms · ${res.checks.reduce((a, b) => a + b, 0).toLocaleString()} checks`;
    }
    displayedKey = res.vmk;
    recoverSecretEl.hidden = enroll || !res.secretText;
    downloadSlotBtn.textContent = canNativeShareFile() ? "Save .palm" : "Download .palm";
    goRecoverBtn.textContent = enroll ? "Test recovery" : "Scan again";
    showView("result");
    revealKey(false);
    showFingerprint(fingerprint);
    ringTiles(Array.from({ length: n }, (_, i) => i));
    playUnlock();
  } catch (err) {
    if (seq !== flowSeq) return;
    resetFlow();
    showView("error");
    say(err.message, enroll ? "Couldn’t create key" : "Recovery failed");
  }
}

async function refreshCameraCount(seq) {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (seq === flowSeq) flipCamBtn.hidden = devices.filter((d) => d.kind === "videoinput").length < 2;
  } catch {
    if (seq === flowSeq) flipCamBtn.hidden = true;
  }
}

function stopCamera() {
  cancelAnimationFrame(cameraFrame);
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
  stageCtx.clearRect(0, 0, stageCanvas.width, stageCanvas.height);
  workCtx.clearRect(0, 0, workCanvas.width, workCanvas.height);
  lastVideoTime = -1;
  flipCamBtn.hidden = torchBtn.hidden = true;
  setStageCue("");
}

async function startCamera(exactFacing, seq) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Use a browser with camera support over HTTPS or localhost.");
  }
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  torchOn = false;
  torchBtn.hidden = true;
  torchBtn.setAttribute("aria-pressed", "false");

  const videoConstraint = {
    facingMode: exactFacing ? { exact: facingMode } : facingMode,
    width: { ideal: 1280 },
    height: { ideal: 720 },
  };
  const requested = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
  if (seq !== flowSeq || state === "busy") {
    requested.getTracks().forEach((track) => track.stop());
    return;
  }
  stream = requested;
  const track = stream.getVideoTracks()[0];
  const actualFacing = track?.getSettings?.().facingMode;
  if (actualFacing === "user" || actualFacing === "environment") {
    facingMode = actualFacing;
  }
  const caps = track?.getCapabilities?.();
  if (caps?.torch) {
    torchBtn.hidden = false;
  }
  video.srcObject = stream;
  track.addEventListener("ended", () => {
    if (requested === stream) failFlow(new Error("Camera disconnected. Reconnect it and try again."));
  });
  await video.play();
  if (seq !== flowSeq) return;
  videoCrop.rawW = 0;
  videoCrop.rawH = 0;
  syncVideoGeometry();
}

// Load tracking and cryptography on demand. A canceled scan can reuse the
// in-flight initialization, but never its camera stream.
let scannerReady = null;
function prepareScanner() {
  if (!scannerReady) {
    scannerReady = loadScanner().catch((err) => {
      scannerReady = null;
      console.error(err);
      throw new Error("Couldn’t load the scanner. Check your connection and try again.");
    });
  }
  return scannerReady;
}

async function loadScanner() {
  const { FilesetResolver, HandLandmarker } = await import(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/+esm"
  );
  if (!wasm) {
    const resp = await fetch(WASM_URL);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} loading palm_reader.wasm`);
    const { instance } = await WebAssembly.instantiate(await resp.arrayBuffer(), {});
    wasm = instance.exports;
    await initWorker();
  }
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm"
  );
  handLandmarker = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate: "GPU",
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.45,
    minHandPresenceConfidence: 0.45,
    minTrackingConfidence: 0.45,
  });
}

showIdle();
