// Dedicated worker for heavy WASM operations (enroll_slot / recover_slot with Argon2id)
// so the live camera feed and UI animations never stall.

const BITS_PER_SURFACE = 300;
const ROI_SIZE = 128;
const ROI_LEN = ROI_SIZE * ROI_SIZE;

let wasmReady = null;

function loadWasm(wasmUrl) {
  if (!wasmReady) {
    wasmReady = (async () => {
      const resp = await fetch(wasmUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} loading palm_reader.wasm`);
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports;
    })();
  }
  return wasmReady;
}

function writeBytes(wasm, bytes) {
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function runEnroll(wasm, msg) {
  const { surfacePoses, blocks, lockers, storyStr, secretStr } = msg;
  const numSurfaces = surfacePoses.length;
  const numPoses = surfacePoses[0].length;
  const seed = self.crypto.getRandomValues(new Uint8Array(32));
  const vmk = self.crypto.getRandomValues(new Uint8Array(32));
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
  const seedPtr = writeBytes(wasm, seed);
  const vmkPtr = writeBytes(wasm, vmk);
  const bitsPtr = writeBytes(wasm, bitsFlat);
  const confPtr = writeBytes(wasm, new Uint8Array(confFlat.buffer));
  const storyPtr = storyBytes.length ? writeBytes(wasm, storyBytes) : 0;
  const secretPtr = secretBytes.length ? writeBytes(wasm, secretBytes) : 0;
  const outPtr = wasm.alloc(outCap);

  try {
    const t0 = performance.now();
    const written = wasm.enroll_slot(
      seedPtr, bitsPtr, confPtr, numSurfaces, numPoses, blocks, lockers,
      storyPtr, storyBytes.length, vmkPtr, secretPtr, secretBytes.length, outPtr, outCap
    );
    const ms = performance.now() - t0;
    if (written <= 0) throw new Error(`WASM enroll failed (code ${written})`);
    const slotBytes = new Uint8Array(wasm.memory.buffer, outPtr, written).slice();
    return { slotBytes, vmk, ms };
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

function runRecover(wasm, msg) {
  const { slotBytes, surfacePools, storyStr } = msg;
  const numSurfaces = surfacePools.length;
  const storyBytes = new TextEncoder().encode(storyStr.trim());
  const secretCap = 8192;

  const bitsFlat = new Uint8Array(numSurfaces * BITS_PER_SURFACE);
  const roisFlat = new Uint8Array(numSurfaces * ROI_LEN);
  for (let s = 0; s < numSurfaces; s++) {
    bitsFlat.set(surfacePools[s].bits, s * BITS_PER_SURFACE);
    roisFlat.set(surfacePools[s].meanRoi, s * ROI_LEN);
  }

  const slotPtr = writeBytes(wasm, slotBytes);
  const bitsPtr = writeBytes(wasm, bitsFlat);
  const roisPtr = writeBytes(wasm, roisFlat);
  const storyPtr = storyBytes.length ? writeBytes(wasm, storyBytes) : 0;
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

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.cmd === "init") {
      await loadWasm(msg.wasmUrl);
      self.postMessage({ id: msg.id, ok: true });
      return;
    }
    const wasm = await loadWasm(msg.wasmUrl);
    if (msg.cmd === "enroll") {
      const result = runEnroll(wasm, msg);
      self.postMessage(
        { id: msg.id, ok: true, result },
        [result.slotBytes.buffer, result.vmk.buffer]
      );
    } else if (msg.cmd === "recover") {
      const result = runRecover(wasm, msg);
      const transfer = result.vmk ? [result.vmk.buffer] : [];
      self.postMessage({ id: msg.id, ok: true, result }, transfer);
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err?.message || String(err) });
  }
};
