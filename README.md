# Palm Reader

**A key in your hands.** An experiment in biometric self-custody.

Could you recover a wallet without keeping a secret copy of its recovery phrase? Palm Reader tests a smaller question. Given two slightly different readings of your hands, can you recover a random 256-bit test key using a `.palm` helper file?

**Use test data only.** Keep the file private. Never enter a real recovery phrase or use the result for funds. This demo has no wallet integration.

## Try the experiment

The repository includes the prebuilt WebAssembly module. From the repository root, run

```sh
python3 -m http.server 8443 --bind 127.0.0.1 --directory web
```

Open [Palm Reader on localhost](http://127.0.0.1:8443).

1. Choose **Begin scan** and allow camera access. Use even light and follow the guides. By default, desktop captures both hands together and mobile captures one at a time. Options include palms only, a second angle, a passphrase and a test message.
2. Save the `.palm` file. The pattern and short code identify the key visually. **Reveal** shows the actual key in hexadecimal. **Copy** writes the hex key to the clipboard.
3. Choose **Test recovery** for a second scan, or use **Open .palm** to load a saved file. Recovery requires the original file, matching hands and any passphrase set during enrollment.
4. For the last enrollment in the same tab, compare the first pose of each surface with the recovery reading. The highlighted differences are raw feature bits. The app checks the recovered key separately, byte for byte.

## How it works

- **Capture.** MediaPipe Hand Landmarker locates the hands. The Rust/WASM module aligns regions of the palms and finger joints, normalizes lighting and pools bursts of frames into 300 feature bits per surface.
- **Binding.** The browser generates a fresh random key with Web Crypto. For each surface, the demo samples groups of features from the more reliable bits and creates 1,024 encrypted records. The `PALMRDR2` file includes the wrapped key, encrypted records, error-correction data and optional encrypted message.
- **Recovery.** A Web Worker runs Rust/WASM to try the new readings against the records using binary Golay [23,12,7] codes, KMAC256 and XChaCha20-Poly1305. Each surface must recover its part of the wrapping key. An optional passphrase adds an Argon2id step.

## Visual fingerprints

[`web/key-art.js`](web/key-art.js) implements a custom visual fingerprint inspired by [LifeHash](https://developer.blockchaincommons.com/lifehash/). It uses no library and produces its own images, which differ from LifeHash v2. A SHA-256 digest seeds a wrapping 16 × 16 board in Conway’s Game of Life. The renderer tracks when each cell was last alive until a state repeats or 96 generations pass. [The guilloché renderer](web/guilloche.js) maps the resulting 32 × 32 pattern onto a dial and samples it at three radii to bend the curves. The same digest selects one of twelve ink palettes and determines the position of the highlight. The caption shows the first eight digest bytes in hex.

The image and short code are recognition aids. The same-tab recovery check compares all 32 key bytes independently.

## Limits and privacy

A successful recovery demonstrates biometric key binding. The browser supplies the random key. The amount of unpredictable information in the hand measurements remains unknown. The feature count, key length and observed changes between two readings cannot establish that amount.

Open questions include reliability across devices and time, false matches, presentation attacks, and information leakage through one or more enrollments. A copy of the helper file allows offline guesses. Safe public replication and recovery from hands alone are research goals.

Scanning starts on request. The first scan fetches MediaPipe from jsDelivr and a model from Google. The app processes frames, files and keys in the browser. It stops the camera after capture or cancellation. To support comparisons, the tab retains the last enrollment, including the key, file and first-pose bits, in memory. **Clear session** or reload to discard that state. Downloads and clipboard copies remain under your control.

## Build and deploy

Run `./build.sh` with Rust and the `wasm32-unknown-unknown` target installed to run the Rust tests and rebuild `web/palm_reader.wasm`. Serve `web/` on HTTPS for camera access outside localhost. The existing Cloudflare configuration serves that directory.

The engraving is an SVG. IBM Plex Sans and Mono are served locally under the SIL Open Font License, with license files in `web/fonts/`.
