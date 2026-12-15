// Palm Reader's own LifeHash-inspired visual fingerprint. Only pass a SHA-256
// digest here. The pattern is a recognition aid, never used to compare keys.
const SIDE = 16;
const LIMIT = 96;
export const IMAGE_SIZE = SIDE * 2;

// From dormant cells to the most recently active. Keep the order stable so
// fingerprints stay recognizable when people reopen an older .palm file.
const PALETTES = [
  [0x260d1a, 0x72233a, 0xca5960, 0xefaa65, 0xffedc2],
  [0x121e2c, 0x1a4955, 0x348878, 0x98c3a0, 0xffdf9c],
  [0x231331, 0x51335f, 0x99608a, 0xef9b84, 0xffe8c5],
  [0x231011, 0x743720, 0xc47c3c, 0xe1b76e, 0xfff0d2],
  [0x141831, 0x334673, 0x5c82a5, 0xb1cecd, 0xffe6ae],
  [0x1a2023, 0x414838, 0x849150, 0xd0b761, 0xffedbf],
];

function evolve(board, next) {
  // Wrap both axes, so every cell has eight neighbors, including the corners.
  for (let y = 0; y < SIDE; y++) {
    const above = ((y + SIDE - 1) % SIDE) * SIDE;
    const row = y * SIDE;
    const below = ((y + 1) % SIDE) * SIDE;
    for (let x = 0; x < SIDE; x++) {
      const left = (x + SIDE - 1) % SIDE;
      const right = (x + 1) % SIDE;
      const neighbors =
        board[above + left] + board[above + x] + board[above + right] +
        board[row + left] + board[row + right] +
        board[below + left] + board[below + x] + board[below + right];
      next[row + x] = Number(neighbors === 3 || (neighbors === 2 && board[row + x]));
    }
  }
}

function lifeHistory(digest) {
  let board = Uint8Array.from({ length: SIDE * SIDE }, (_, i) =>
    (digest[i >> 3] >> (7 - i % 8)) & 1
  );
  let next = new Uint8Array(board.length);
  const lastAlive = new Uint8Array(board.length);
  const seen = new Set();
  for (let generation = 1; generation <= LIMIT; generation++) {
    const state = String.fromCharCode(...board);
    if (seen.has(state)) break;
    seen.add(state);
    for (let i = 0; i < board.length; i++) {
      if (board[i]) lastAlive[i] = generation;
    }
    evolve(board, next);
    [board, next] = [next, board];
  }
  return lastAlive;
}

function gradient(palette, t) {
  const position = t * (palette.length - 1);
  const index = Math.min(Math.floor(position), palette.length - 2);
  return [16, 8, 0].map(shift => {
    const low = (palette[index] >> shift) & 255;
    const high = (palette[index + 1] >> shift) & 255;
    return Math.round(low + (high - low) * (position - index));
  });
}

export function fingerprintPixels(digest) {
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    throw new TypeError("Expected a 32-byte SHA-256 digest");
  }
  const history = lifeHistory(digest);
  const peak = Math.max(1, ...history);
  const palette = PALETTES[digest[0] % PALETTES.length];
  const rotate = digest[1] & 1;
  const invert = digest[2] & 1;
  const pixels = new Uint8ClampedArray(IMAGE_SIZE * IMAGE_SIZE * 4);

  for (let i = 0; i < history.length; i++) {
    const value = history[i] / peak;
    const color = [...gradient(palette, invert ? 1 - value : value), 255];
    const x = i % SIDE;
    const y = Math.floor(i / SIDE);
    const oppositeX = IMAGE_SIZE - 1 - x;
    const oppositeY = IMAGE_SIZE - 1 - y;
    const put = (col, row) => pixels.set(color, (row * IMAGE_SIZE + col) * 4);
    put(x, y);
    put(oppositeX, oppositeY);
    if (rotate) {
      put(oppositeY, x);
      put(y, oppositeX);
    } else {
      put(oppositeX, y);
      put(x, oppositeY);
    }
  }
  return pixels;
}
