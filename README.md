# palm-reader

**Your hands. Zero servers. One 256-bit post-quantum key.**

A 100% client-side browser + Rust/WASM demo of a **Full-Hands Post-Quantum Fuzzy Extractor** (both palms + back of 8 finger knuckles). No biometric image or key ever leaves your browser.

## How it works
1. **MediaPipe HandLandmarker (WASM)** tracks your hands live in the browser — supporting both two-hand desktop capture and one-hand sequential mobile capture (`Left palm → Left knuckles → Right palm → Right knuckles`) with continuous 2-angle scanning.
2. **Pure Rust → `palm_reader.wasm` (`134 KB`)**:
   - **Palms:** Rigid knuckle-anchored Tongji pure-flesh `128×128` ROI + Single-Scale Retinex + 300-bit **Orthogonal Ordinal Code**.
   - **Back of knuckles (PIP joints):** 2D self-aligning 4-finger mosaic + per-quadrant Retinex + phase-invariant **Complex Gabor Magnitude**.
3. **Post-Quantum Sample-then-Correct (off-thread Web Worker)** seals a random 256-bit key (+ optional secret message & `Argon2id` passphrase) into a portable public `.palm` (`PALMRDR2`) helper file using **Binary Golay `[23, 12, 7]`** + **NIST `KMAC256`** + **`XChaCha20-Poly1305`** (zero ECC, zero lattices).

## Build & Run

```bash
# Compile Rust -> web/palm_reader.wasm (and run unit tests)
./build.sh

# Serve the static web demo locally
python3 -m http.server 8443 --directory web
# Open http://localhost:8443
```

## Deploy

`web/` is a self-contained static site (including the prebuilt `palm_reader.wasm`) ready for Cloudflare Pages or any static host over HTTPS.
