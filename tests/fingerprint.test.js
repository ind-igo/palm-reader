import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fingerprintPixels, IMAGE_SIZE } from "../web/key-art.js";
import { paletteFor } from "../web/guilloche.js";

const sha256 = value => createHash("sha256").update(value).digest();

test("the twelve study keys have distinct, repeatable guilloché palettes", () => {
  const examples = [0, 2, 26, 9, 19, 20, 8, 4, 12, 10, 5, 7];
  const palettes = examples.map(n => paletteFor(sha256("Palm Reader " + n)));
  assert.equal(new Set(palettes.map(colors => colors.join())).size, 12);
  assert.deepEqual(palettes[7], ["#082635", "#29d7e1", "#bbfff1", "#ffaf69"]);
  assert.deepEqual(paletteFor(sha256("Palm Reader 4")), palettes[7]);
});

test("a saved key keeps the same underlying field across renderer changes", () => {
  const digest = sha256("Palm Reader 0");
  const pixels = fingerprintPixels(digest);
  assert.equal(IMAGE_SIZE, 32);
  assert.equal(pixels.length, IMAGE_SIZE ** 2 * 4);
  assert.equal(sha256(pixels).toString("hex"),
    "4158ed7223ae9f1b8cfc4ad968527720e3f51721302d44f47cef444a418547ba");
  assert.deepEqual(pixels, fingerprintPixels(sha256("Palm Reader 0")));
  assert.notDeepEqual(pixels, fingerprintPixels(sha256("Palm Reader 1")));
});

test("both symmetry modes produce opaque, rotationally symmetric pixels", () => {
  for (const mode of [0, 1]) {
    const digest = sha256("test");
    digest[1] = mode;
    const pixels = fingerprintPixels(digest);
    for (let i = 0; i < pixels.length; i += 4) {
      const opposite = pixels.length - i - 4;
      assert.equal(pixels[i + 3], 255);
      assert.deepEqual(pixels.subarray(i, i + 4), pixels.subarray(opposite, opposite + 4));
    }
  }
});

test("the input must be 32 bytes, including when the board is empty", () => {
  assert.throws(() => fingerprintPixels(new Uint8Array(31)), TypeError);
  assert.throws(() => fingerprintPixels("0".repeat(32)), TypeError);
  const empty = fingerprintPixels(new Uint8Array(32));
  assert.deepEqual([...empty.slice(0, 4)], [0x26, 0x0d, 0x1a, 255]);
});
