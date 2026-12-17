# Palm Reader

[![Palm Reader. A gold engraving of a hand with a keyhole in the palm.](web/share.png)](https://palm-reader.indigo.foo/)

**Can two scans of your hands recover the same key?** Palm Reader is a biometric experiment that runs in your browser. The first scan pairs a random 256-bit test key with your hand readings in a `.palm` file. The second tries to recover that key from the file.

**[Try Palm Reader ↗](https://palm-reader.indigo.foo/)**

Keep your `.palm` file private. Never use Palm Reader for real funds or seed phrases. Recovery can fail even with the same hands. The file reveals information about your readings and lets anyone with a copy test guesses offline.

## Try the experiment

1. Choose **Begin scan** and follow the camera guides. Use even light and keep your fingers relaxed. You can choose **Palms only** under **Options**.
2. Choose **Test recovery** to scan again. If you set a test passphrase, enter it again.
3. If recovery works, the app checks all 256 key bits. Open **Compare readings** to see which hand measurements changed.

To try again later, save the file and choose **Open .palm**. Comparing readings requires the original scan in the same tab.

## How it works

A slight change in light or angle can change a reading. The scanner looks for reliable features in your palms and knuckles. It uses those readings to encrypt the test key and stores the encrypted key and error-correction data in the file. A fresh scan must match closely enough on every surface you included.

This is **biometric key binding**. The key’s length tells us how many random bits the browser generated. We haven’t established how much security the hand readings provide once someone has the file.

<details>
<summary>Scanner and cryptography</summary>

MediaPipe locates your hands. [Rust compiled to WebAssembly](src/palm.rs) aligns each region and combines ten frames into 300 feature bits per surface at each angle. The [binding code](src/fuzzy.rs) samples groups of reliable features to create 1,024 encrypted records per surface. Recovery uses binary Golay codes for error correction, KMAC256 for key derivation and XChaCha20-Poly1305 for authenticated encryption. An optional test passphrase adds an Argon2id step.

</details>

<details>
<summary>Visual fingerprints</summary>

The [fingerprint generator](web/key-art.js) uses a SHA-256 hash of the key to seed a grid in Conway’s Game of Life. The [guilloché renderer](web/guilloche.js) turns the history of the cells into curves and selects one of twelve palettes. The short code shows the first eight bytes of the hash in hexadecimal.

The design takes inspiration from [LifeHash](https://developer.blockchaincommons.com/lifehash/). The image helps you recognize a key. The app checks the complete key separately.

</details>

## Privacy

The first scan downloads MediaPipe and its model from jsDelivr and Google. The browser processes scans, keys and files locally. The file contains no photos. This tab keeps the last test key, file and first readings in memory for comparison. Choose **Clear session** or reload to discard them. Downloads and clipboard copies remain.

## Run locally

The WebAssembly module is included. From the repository root, run

```sh
python3 -m http.server 8443 --bind 127.0.0.1 --directory web
```

Open [Palm Reader on localhost](http://127.0.0.1:8443). Camera access outside localhost requires HTTPS.

- Run `./build.sh` with Rust and the `wasm32-unknown-unknown` target to test the Rust code and rebuild `web/palm_reader.wasm`.
- Run `node --test tests/*.js` with Node 22 or later to test the visual fingerprints.

[MIT license](LICENSE). IBM Plex Sans and Mono are bundled under the SIL Open Font License. See [web/fonts](web/fonts/).
