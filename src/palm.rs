//! Pure-Rust palm + dorsal finger-knuckle ROI alignment, Single-Scale Retinex,
//! and 6-orientation Orthogonal Ordinal Code extractor (wasm32-unknown-unknown clean).

use std::f32::consts::PI;
use std::sync::OnceLock;

pub const ROI_SIZE: usize = 128;
pub const ROI_LEN: usize = ROI_SIZE * ROI_SIZE; // 16,384 bytes
pub const GRID_SIZE: usize = 10; // 10x10 = 100 cells x 3 orthogonal pairs = 300 bits
pub const BITS_PER_SURFACE: usize = GRID_SIZE * GRID_SIZE * 3; // 300 bits
pub const BITS_PER_PALM: usize = BITS_PER_SURFACE;

const QUAD_SIZE: usize = 64;
const QUAD_LEN: usize = QUAD_SIZE * QUAD_SIZE; // 4,096 bytes per finger knuckle

const MARGIN: f32 = 8.0;
const COARSE_R: i32 = 10; // 21x21 kernel (palm principal lines)
const COARSE_K: usize = (2 * COARSE_R + 1) as usize;
const FINE_R: i32 = 7; // 15x15 kernel (palm secondary creases + knuckle coarse)
const FINE_K: usize = (2 * FINE_R + 1) as usize;
const KNUCKLE_R: i32 = 8; // 17x17 complex Gabor (sigma=3.0, lambda=9.5) for phase-invariant FKP
const KNUCKLE_K: usize = (2 * KNUCKLE_R + 1) as usize;
const KNUCKLE_RAW_SIZE: usize = 96;
const KNUCKLE_RAW_LEN: usize = KNUCKLE_RAW_SIZE * KNUCKLE_RAW_SIZE;

struct GaborBank {
    coarse: [[f32; COARSE_K * COARSE_K]; 6],
    fine: [[f32; FINE_K * FINE_K]; 6],
    /// Phase-invariant complex Gabor pair (real + imaginary) tuned for dorsal knuckle creases.
    knuckle_re: [[f32; KNUCKLE_K * KNUCKLE_K]; 6],
    knuckle_im: [[f32; KNUCKLE_K * KNUCKLE_K]; 6],
    /// Precomputed 1D Gaussian weights for 128x128 Retinex (sigma = 16.0, r = 28).
    gauss_128: Vec<f32>,
    /// Precomputed 1D Gaussian weights for 64x64 knuckle Retinex (sigma = 6.0, r = 12).
    gauss_64: Vec<f32>,
}

static BANK: OnceLock<GaborBank> = OnceLock::new();

fn bank() -> &'static GaborBank {
    BANK.get_or_init(build_bank)
}

fn make_gabor_kernel<const N: usize>(radius: i32, sigma: f32, theta: f32, lambd: f32, psi: f32) -> [f32; N] {
    let k = (2 * radius + 1) as usize;
    debug_assert_eq!(k * k, N);
    let mut buf = [0.0f32; N];
    let gamma = 0.8f32;
    let cos_t = theta.cos();
    let sin_t = theta.sin();
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    let mut sum = 0.0f32;

    for dy in -radius..=radius {
        for dx in -radius..=radius {
            let x = dx as f32;
            let y = dy as f32;
            let xr = x * cos_t + y * sin_t;
            let yr = -x * sin_t + y * cos_t;
            let env = (-(xr * xr + gamma * gamma * yr * yr) * inv_2s2).exp();
            let val = env * (2.0 * PI * xr / lambd + psi).cos();
            let idx = (dy + radius) as usize * k + (dx + radius) as usize;
            buf[idx] = val;
            sum += val;
        }
    }
    let mean = sum / (N as f32);
    let mut norm2 = 0.0f32;
    for v in &mut buf {
        *v -= mean;
        norm2 += *v * *v;
    }
    let inv_norm = 1.0 / (norm2.sqrt() + 1e-8);
    for v in &mut buf {
        *v *= inv_norm;
    }
    buf
}

fn make_gauss_1d(radius: i32, sigma: f32) -> Vec<f32> {
    let mut g = Vec::with_capacity((2 * radius + 1) as usize);
    let mut s = 0.0f32;
    for d in -radius..=radius {
        let v = (-(d as f32 * d as f32) / (2.0 * sigma * sigma)).exp();
        g.push(v);
        s += v;
    }
    for v in &mut g {
        *v /= s;
    }
    g
}

fn build_bank() -> GaborBank {
    let mut coarse = [[0.0f32; COARSE_K * COARSE_K]; 6];
    let mut fine = [[0.0f32; FINE_K * FINE_K]; 6];
    let mut knuckle_re = [[0.0f32; KNUCKLE_K * KNUCKLE_K]; 6];
    let mut knuckle_im = [[0.0f32; KNUCKLE_K * KNUCKLE_K]; 6];
    for k in 0..6 {
        let theta = (k as f32) * PI / 6.0;
        coarse[k] = make_gabor_kernel::<{ COARSE_K * COARSE_K }>(COARSE_R, 3.8, theta, 12.5, 0.0);
        fine[k] = make_gabor_kernel::<{ FINE_K * FINE_K }>(FINE_R, 2.6, theta, 8.5, 0.0);
        knuckle_re[k] = make_gabor_kernel::<{ KNUCKLE_K * KNUCKLE_K }>(KNUCKLE_R, 3.0, theta, 9.5, 0.0);
        knuckle_im[k] = make_gabor_kernel::<{ KNUCKLE_K * KNUCKLE_K }>(KNUCKLE_R, 3.0, theta, 9.5, PI * 0.5);
    }

    GaborBank {
        coarse,
        fine,
        knuckle_re,
        knuckle_im,
        gauss_128: make_gauss_1d(28, 16.0),
        gauss_64: make_gauss_1d(12, 6.0),
    }
}

/// Bilinear sample of grayscale luminance from an RGBA8 frame.
#[inline]
fn sample_rgba_luma(rgba: &[u8], width: usize, height: usize, x: f32, y: f32) -> f32 {
    let max_x = (width - 1) as f32;
    let max_y = (height - 1) as f32;
    let cx = x.clamp(0.0, max_x);
    let cy = y.clamp(0.0, max_y);
    let x0 = cx.floor() as usize;
    let y0 = cy.floor() as usize;
    let x1 = (x0 + 1).min(width - 1);
    let y1 = (y0 + 1).min(height - 1);
    let fx = cx - x0 as f32;
    let fy = cy - y0 as f32;

    let luma = |px: usize, py: usize| -> f32 {
        let i = (py * width + px) * 4;
        0.299 * rgba[i] as f32 + 0.587 * rgba[i + 1] as f32 + 0.114 * rgba[i + 2] as f32
    };

    let v00 = luma(x0, y0);
    let v10 = luma(x1, y0);
    let v01 = luma(x0, y1);
    let v11 = luma(x1, y1);
    let top = v00 + fx * (v10 - v00);
    let bot = v01 + fx * (v11 - v01);
    top + fy * (bot - top)
}

#[inline]
fn sample_square(buf: &[u8], side: usize, x: f32, y: f32) -> u8 {
    let max_c = (side - 1) as f32;
    let cx = x.clamp(0.0, max_c);
    let cy = y.clamp(0.0, max_c);
    let x0 = cx.floor() as usize;
    let y0 = cy.floor() as usize;
    let x1 = (x0 + 1).min(side - 1);
    let y1 = (y0 + 1).min(side - 1);
    let fx = cx - x0 as f32;
    let fy = cy - y0 as f32;

    let v00 = buf[y0 * side + x0] as f32;
    let v10 = buf[y0 * side + x1] as f32;
    let v01 = buf[y1 * side + x0] as f32;
    let v11 = buf[y1 * side + x1] as f32;
    let top = v00 + fx * (v10 - v00);
    let bot = v01 + fx * (v11 - v01);
    (top + fy * (bot - top)).clamp(0.0, 255.0) as u8
}

/// Generic Single-Scale Retinex normalization on a square `side x side` float image.
fn retinex_square(raw_gray: &[f32], side: usize, gauss: &[f32]) -> Vec<u8> {
    let len = side * side;
    let r = (gauss.len() / 2) as i32;

    let mut log_img = vec![0.0f32; len];
    for i in 0..len {
        log_img[i] = (raw_gray[i] + 1.0).ln();
    }

    let mut tmp = vec![0.0f32; len];
    for y in 0..side {
        let row = y * side;
        for x in 0..side {
            let mut acc = 0.0f32;
            for (k_i, &w) in gauss.iter().enumerate() {
                let sx = (x as i32 + k_i as i32 - r).clamp(0, (side - 1) as i32) as usize;
                acc += log_img[row + sx] * w;
            }
            tmp[row + x] = acc;
        }
    }

    let mut refl = vec![0.0f32; len];
    let mut sum = 0.0f32;
    for y in 0..side {
        for x in 0..side {
            let mut acc = 0.0f32;
            for (k_i, &w) in gauss.iter().enumerate() {
                let sy = (y as i32 + k_i as i32 - r).clamp(0, (side - 1) as i32) as usize;
                acc += tmp[sy * side + x] * w;
            }
            let v = log_img[y * side + x] - acc;
            refl[y * side + x] = v;
            sum += v;
        }
    }

    let mu = sum / (len as f32);
    let mut var = 0.0f32;
    for &v in &refl {
        let d = v - mu;
        var += d * d;
    }
    let sd = (var / (len as f32)).sqrt() + 1e-6;

    let mut scaled = vec![0.0f32; len];
    for i in 0..len {
        let n = (0.5 + 0.17 * (refl[i] - mu) / sd).clamp(0.0, 1.0);
        scaled[i] = n * 255.0;
    }

    let mut out = vec![0u8; len];
    for y in 0..side {
        for x in 0..side {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(side - 1);
            let ym = y.saturating_sub(1);
            let yp = (y + 1).min(side - 1);
            let v = (scaled[ym * side + xm]
                + 2.0 * scaled[ym * side + x]
                + scaled[ym * side + xp]
                + 2.0 * scaled[y * side + xm]
                + 4.0 * scaled[y * side + x]
                + 2.0 * scaled[y * side + xp]
                + scaled[yp * side + xm]
                + 2.0 * scaled[yp * side + x]
                + scaled[yp * side + xp])
                * (1.0 / 16.0);
            out[y * side + x] = v.clamp(0.0, 255.0) as u8;
        }
    }
    out
}

pub fn retinex_normalize(raw_gray: &[f32; ROI_LEN]) -> [u8; ROI_LEN] {
    let v = retinex_square(raw_gray, ROI_SIZE, &bank().gauss_128);
    let mut out = [0u8; ROI_LEN];
    out.copy_from_slice(&v);
    out
}

/// Extract rigid knuckle-locked pure-flesh Tongji 128x128 Retinex palm ROI from an RGBA frame.
pub fn warp_palm_roi_rgba(
    rgba: &[u8],
    width: usize,
    height: usize,
    idx_x: f32,
    idx_y: f32,
    lit_x: f32,
    lit_y: f32,
    wri_x: f32,
    wri_y: f32,
) -> Option<([u8; ROI_LEN], [f32; 8])> {
    let vx = lit_x - idx_x;
    let vy = lit_y - idx_y;
    let span = (vx * vx + vy * vy).sqrt();
    if span < 30.0 {
        return None;
    }

    let ux = vx / span;
    let uy = vy / span;
    let mut nx = -uy;
    let mut ny = ux;
    let mid_x = 0.5 * (idx_x + lit_x);
    let mid_y = 0.5 * (idx_y + lit_y);
    if nx * (wri_x - mid_x) + ny * (wri_y - mid_y) < 0.0 {
        nx = -nx;
        ny = -ny;
    }

    let scale = 0.836 * span / (ROI_SIZE as f32);
    let origin_x = idx_x + 0.082 * span * ux + 0.090 * span * nx;
    let origin_y = idx_y + 0.082 * span * uy + 0.090 * span * ny;

    let mut raw = [0.0f32; ROI_LEN];
    for dy in 0..ROI_SIZE {
        let fy = dy as f32 * scale;
        let row_ox = origin_x + fy * nx;
        let row_oy = origin_y + fy * ny;
        let row = dy * ROI_SIZE;
        for dx in 0..ROI_SIZE {
            let fx = dx as f32 * scale;
            raw[row + dx] = sample_rgba_luma(rgba, width, height, row_ox + fx * ux, row_oy + fx * uy);
        }
    }

    let roi = retinex_normalize(&raw);

    let s_full = 0.836 * span;
    let corners = [
        origin_x,
        origin_y,
        origin_x + s_full * ux,
        origin_y + s_full * uy,
        origin_x + s_full * ux + s_full * nx,
        origin_y + s_full * uy + s_full * ny,
        origin_x + s_full * nx,
        origin_y + s_full * ny,
    ];
    Some((roi, corners))
}

/// Extract a 2D self-aligned 2x2 dorsal Finger-Knuckle-Print (FKP) mosaic (`128x128`)
/// from the 4 PIP joints (Index, Middle, Ring, Pinky) of one hand.
///
/// For each finger:
///   1. Warps a generous 96x96 search strip along the finger's bone axis `MCP -> DIP`.
///   2. Auto-centers horizontally on the lowest `|dI/dx|` pure-skin core (eliminating
///      all inter-finger gaps and room-background edges!).
///   3. Auto-centers vertically on the PIP knuckle's own horizontal crease band.
///   4. Retinex-normalizes the resulting 64x64 pure-knuckle patch and tiles into 128x128.
pub fn warp_knuckles_mosaic_rgba(
    rgba: &[u8],
    width: usize,
    height: usize,
    joints: &[f32; 24],
) -> Option<([u8; ROI_LEN], [f32; 32])> {
    let mut mosaic = [0u8; ROI_LEN];
    let mut quads = [0.0f32; 32];
    let g64 = &bank().gauss_64;

    let crop_w: usize = 24;
    let crop_h: usize = 48;
    let hw: usize = crop_w / 2;
    let hh: usize = crop_h / 2;

    for f in 0..4 {
        let base = f * 6;
        let mcp_x = joints[base];
        let mcp_y = joints[base + 1];
        let pip_x = joints[base + 2];
        let pip_y = joints[base + 3];
        let dip_x = joints[base + 4];
        let dip_y = joints[base + 5];

        let bx = dip_x - mcp_x;
        let by = dip_y - mcp_y;
        let bone_len = (bx * bx + by * by).sqrt();
        if bone_len < 22.0 {
            return None;
        }
        let ly = bx / bone_len;
        let lyy = by / bone_len;
        let wx = -lyy;
        let wy = ly;

        // Step 1: Generous 96x96 search patch (half_w=0.24*L, half_h=0.36*L)
        let search_hw = 0.24 * bone_len;
        let search_hh = 0.36 * bone_len;
        let mut raw96 = [0.0f32; KNUCKLE_RAW_LEN];
        for py in 0..KNUCKLE_RAW_SIZE {
            let v = (py as f32 / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
            let cy = pip_x + v * search_hh * ly;
            let cyy = pip_y + v * search_hh * lyy;
            let row = py * KNUCKLE_RAW_SIZE;
            for px in 0..KNUCKLE_RAW_SIZE {
                let u = (px as f32 / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
                raw96[row + px] = sample_rgba_luma(rgba, width, height, cy + u * search_hw * wx, cyy + u * search_hw * wy);
            }
        }

        // Step 2: Horizontal self-centering -> minimize |dI/dx| across y in [20..76]
        let mut col_edge = [0.0f32; KNUCKLE_RAW_SIZE];
        for y in 20..76 {
            let row = y * KNUCKLE_RAW_SIZE;
            for x in 1..(KNUCKLE_RAW_SIZE - 1) {
                col_edge[x] += (raw96[row + x + 1] - raw96[row + x - 1]).abs();
            }
        }
        for v in &mut col_edge {
            *v /= 56.0;
        }
        let mut best_cx: usize = 48;
        let mut best_cost = f32::MAX;
        for cx in 30..66 {
            let mut mean_e = 0.0f32;
            for x in (cx - hw)..(cx + hw) {
                mean_e += col_edge[x];
            }
            mean_e /= crop_w as f32;
            let cost = mean_e + 0.12 * (cx as f32 - 48.0).abs();
            if cost < best_cost {
                best_cost = cost;
                best_cx = cx;
            }
        }

        // Step 3: Vertical self-centering on PIP horizontal crease band inside pure finger strip
        let mut row_score = [0.0f32; KNUCKLE_RAW_SIZE];
        let mut strip_mean = 0.0f32;
        for y in 0..KNUCKLE_RAW_SIZE {
            for x in (best_cx - hw)..(best_cx + hw) {
                strip_mean += raw96[y * KNUCKLE_RAW_SIZE + x];
            }
        }
        strip_mean /= (KNUCKLE_RAW_SIZE * crop_w) as f32;

        for y in 1..(KNUCKLE_RAW_SIZE - 1) {
            let mut acc = 0.0f32;
            for x in (best_cx - hw)..(best_cx + hw) {
                let gy = (raw96[(y + 1) * KNUCKLE_RAW_SIZE + x] - raw96[(y - 1) * KNUCKLE_RAW_SIZE + x]).abs();
                let dark = (strip_mean - raw96[y * KNUCKLE_RAW_SIZE + x]).max(0.0);
                acc += 0.6 * gy + 0.4 * dark;
            }
            row_score[y] = acc / (crop_w as f32);
        }

        let mut best_cy: usize = 48;
        let mut best_y_score = -1.0f32;
        for cy in 28..68 {
            // Smooth 11px vertical window + Gaussian prior around y=48
            let mut s = 0.0f32;
            for d in -5i32..=5 {
                let yy = (cy as i32 + d).clamp(0, (KNUCKLE_RAW_SIZE - 1) as i32) as usize;
                s += row_score[yy];
            }
            let dy = (cy as f32 - 48.0) / 14.0;
            let weighted = s * (-0.5 * dy * dy).exp();
            if weighted > best_y_score {
                best_y_score = weighted;
                best_cy = cy;
            }
        }

        // Step 4: Bilinearly resample the self-aligned [crop_w x crop_h] core to 64x64 + Retinex
        let x0 = (best_cx - hw) as f32;
        let y0 = best_cy.saturating_sub(hh).min(KNUCKLE_RAW_SIZE - crop_h) as f32;
        let mut quad_raw = [0.0f32; QUAD_LEN];
        for py in 0..QUAD_SIZE {
            let sy = y0 + (py as f32 / (QUAD_SIZE - 1) as f32) * (crop_h - 1) as f32;
            let sy0 = sy.floor() as usize;
            let sy1 = (sy0 + 1).min(KNUCKLE_RAW_SIZE - 1);
            let fy = sy - sy0 as f32;
            let dst_row = py * QUAD_SIZE;
            for px in 0..QUAD_SIZE {
                let sx = x0 + (px as f32 / (QUAD_SIZE - 1) as f32) * (crop_w - 1) as f32;
                let sx0 = sx.floor() as usize;
                let sx1 = (sx0 + 1).min(KNUCKLE_RAW_SIZE - 1);
                let fx = sx - sx0 as f32;
                let v00 = raw96[sy0 * KNUCKLE_RAW_SIZE + sx0];
                let v10 = raw96[sy0 * KNUCKLE_RAW_SIZE + sx1];
                let v01 = raw96[sy1 * KNUCKLE_RAW_SIZE + sx0];
                let v11 = raw96[sy1 * KNUCKLE_RAW_SIZE + sx1];
                let top = v00 + fx * (v10 - v00);
                let bot = v01 + fx * (v11 - v01);
                quad_raw[dst_row + px] = top + fy * (bot - top);
            }
        }

        let norm = retinex_square(&quad_raw, QUAD_SIZE, g64);

        let qx = (f % 2) * QUAD_SIZE;
        let qy = (f / 2) * QUAD_SIZE;
        for py in 0..QUAD_SIZE {
            let dst = (qy + py) * ROI_SIZE + qx;
            let src = py * QUAD_SIZE;
            mosaic[dst..dst + QUAD_SIZE].copy_from_slice(&norm[src..src + QUAD_SIZE]);
        }

        // Project the exact self-aligned pure-skin box back onto the webcam frame for live HUD
        let u0 = (x0 / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
        let u1 = ((x0 + (crop_w - 1) as f32) / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
        let v0 = (y0 / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
        let v1 = ((y0 + (crop_h - 1) as f32) / (KNUCKLE_RAW_SIZE - 1) as f32) * 2.0 - 1.0;
        let qb = f * 8;
        let cs = [(u0, v0), (u1, v0), (u1, v1), (u0, v1)];
        for (ci, &(u, v)) in cs.iter().enumerate() {
            quads[qb + ci * 2] = pip_x + u * search_hw * wx + v * search_hh * ly;
            quads[qb + ci * 2 + 1] = pip_y + u * search_hw * wy + v * search_hh * lyy;
        }
    }

    Some((mosaic, quads))
}

/// Evaluate 6-orientation pooled Gabor responses on a 128x128 palm ROI (`10x10` grid).
pub fn compute_palm_grid(roi: &[u8; ROI_LEN]) -> [[f32; GRID_SIZE * GRID_SIZE]; 6] {
    let b = bank();
    let mut img = [0.0f32; ROI_LEN];
    for i in 0..ROI_LEN {
        img[i] = roi[i] as f32 * (1.0 / 255.0);
    }

    let inner_span = (ROI_SIZE as f32) - 2.0 * MARGIN;
    let cell_step = inner_span / (GRID_SIZE as f32);
    let mut grid = [[0.0f32; GRID_SIZE * GRID_SIZE]; 6];

    for gy in 0..GRID_SIZE {
        for gx in 0..GRID_SIZE {
            let cell_idx = gy * GRID_SIZE + gx;
            let mut acc = [0.0f32; 6];
            for sy in 0..2 {
                let py = (MARGIN + (gy as f32 + 0.25 + 0.5 * sy as f32) * cell_step).round() as i32;
                for sx in 0..2 {
                    let px = (MARGIN + (gx as f32 + 0.25 + 0.5 * sx as f32) * cell_step).round() as i32;

                    for k in 0..6 {
                        let kc = &b.coarse[k];
                        let mut vc = 0.0f32;
                        let mut ki = 0usize;
                        for dy in -COARSE_R..=COARSE_R {
                            let ry = (py + dy).clamp(0, (ROI_SIZE - 1) as i32) as usize * ROI_SIZE;
                            for dx in -COARSE_R..=COARSE_R {
                                let rx = (px + dx).clamp(0, (ROI_SIZE - 1) as i32) as usize;
                                vc += img[ry + rx] * kc[ki];
                                ki += 1;
                            }
                        }

                        let kf = &b.fine[k];
                        let mut vf = 0.0f32;
                        let mut fi = 0usize;
                        for dy in -FINE_R..=FINE_R {
                            let ry = (py + dy).clamp(0, (ROI_SIZE - 1) as i32) as usize * ROI_SIZE;
                            for dx in -FINE_R..=FINE_R {
                                let rx = (px + dx).clamp(0, (ROI_SIZE - 1) as i32) as usize;
                                vf += img[ry + rx] * kf[fi];
                                fi += 1;
                            }
                        }

                        acc[k] += 0.75 * vc + 0.25 * vf;
                    }
                }
            }
            for k in 0..6 {
                grid[k][cell_idx] = acc[k] * 0.25;
            }
        }
    }
    grid
}

/// Evaluate 6-orientation PHASE-INVARIANT Complex Gabor Magnitude on a 2x2 knuckle mosaic
/// (`4 x [5x5]` = `10x10` grid), strictly clamped inside each 64x64 finger quadrant!
/// Using `sqrt(G_re^2 + G_im^2)` eliminates half-wavelength sign flips on horizontal knuckle bars.
pub fn compute_knuckle_grid(mosaic: &[u8; ROI_LEN]) -> [[f32; GRID_SIZE * GRID_SIZE]; 6] {
    let b = bank();
    let mut grid = [[0.0f32; GRID_SIZE * GRID_SIZE]; 6];
    let q_margin = 5.0f32;
    let q_span = (QUAD_SIZE as f32) - 2.0 * q_margin;
    let cell_step = q_span / 5.0;

    let mut quad_f = [0.0f32; QUAD_LEN];

    for f in 0..4 {
        let qx = (f % 2) * QUAD_SIZE;
        let qy = (f / 2) * QUAD_SIZE;
        for py in 0..QUAD_SIZE {
            let src = (qy + py) * ROI_SIZE + qx;
            let dst = py * QUAD_SIZE;
            for px in 0..QUAD_SIZE {
                quad_f[dst + px] = mosaic[src + px] as f32 * (1.0 / 255.0);
            }
        }

        let gx_off = (f % 2) * 5;
        let gy_off = (f / 2) * 5;

        for ly in 0..5 {
            for lx in 0..5 {
                let cell_idx = (gy_off + ly) * GRID_SIZE + (gx_off + lx);
                let mut acc = [0.0f32; 6];
                for sy in 0..2 {
                    let py = (q_margin + (ly as f32 + 0.25 + 0.5 * sy as f32) * cell_step).round() as i32;
                    for sx in 0..2 {
                        let px = (q_margin + (lx as f32 + 0.25 + 0.5 * sx as f32) * cell_step).round() as i32;

                        for k in 0..6 {
                            let kre = &b.knuckle_re[k];
                            let kim = &b.knuckle_im[k];
                            let mut vre = 0.0f32;
                            let mut vim = 0.0f32;
                            let mut ki = 0usize;
                            for dy in -KNUCKLE_R..=KNUCKLE_R {
                                let ry = (py + dy).clamp(0, (QUAD_SIZE - 1) as i32) as usize * QUAD_SIZE;
                                for dx in -KNUCKLE_R..=KNUCKLE_R {
                                    let rx = (px + dx).clamp(0, (QUAD_SIZE - 1) as i32) as usize;
                                    let pix = quad_f[ry + rx];
                                    vre += pix * kre[ki];
                                    vim += pix * kim[ki];
                                    ki += 1;
                                }
                            }
                            acc[k] += (vre * vre + vim * vim).sqrt();
                        }
                    }
                }
                for k in 0..6 {
                    // Negate magnitude so binarize_grid (`diff < 0` => `mag[k] > mag[k+3]`) stays unified!
                    grid[k][cell_idx] = -acc[k] * 0.25;
                }
            }
        }
    }
    grid
}

/// Binarize 6-orientation grid responses into 300-bit Orthogonal Ordinal Code + confidence.
pub fn binarize_grid(grid: &[[f32; GRID_SIZE * GRID_SIZE]; 6]) -> ([u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE]) {
    let mut bits = [0u8; BITS_PER_SURFACE];
    let mut conf = [0.0f32; BITS_PER_SURFACE];
    let n = GRID_SIZE * GRID_SIZE;
    for k in 0..3 {
        let offset = k * n;
        for i in 0..n {
            let diff = grid[k][i] - grid[k + 3][i];
            bits[offset + i] = if diff < 0.0 { 1 } else { 0 };
            conf[offset + i] = diff.abs();
        }
    }
    (bits, conf)
}

pub fn extract_from_roi(roi: &[u8; ROI_LEN], is_knuckle: bool) -> ([u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE]) {
    let grid = if is_knuckle {
        compute_knuckle_grid(roi)
    } else {
        compute_palm_grid(roi)
    };
    binarize_grid(&grid)
}

/// Temporally pool multiple aligned 128x128 ROIs (palm or knuckle mosaic).
pub fn pool_rois(
    rois: &[[u8; ROI_LEN]],
    is_knuckle: bool,
) -> ([u8; ROI_LEN], [u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE]) {
    let count = rois.len().max(1);
    let mut grid_sum = [[0.0f32; GRID_SIZE * GRID_SIZE]; 6];
    let mut roi_sum = [0u32; ROI_LEN];

    for roi in rois {
        let g = if is_knuckle {
            compute_knuckle_grid(roi)
        } else {
            compute_palm_grid(roi)
        };
        for k in 0..6 {
            for i in 0..(GRID_SIZE * GRID_SIZE) {
                grid_sum[k][i] += g[k][i];
            }
        }
        for i in 0..ROI_LEN {
            roi_sum[i] += roi[i] as u32;
        }
    }

    let inv = 1.0 / (count as f32);
    for k in 0..6 {
        for i in 0..(GRID_SIZE * GRID_SIZE) {
            grid_sum[k][i] *= inv;
        }
    }
    let mut mean_roi = [0u8; ROI_LEN];
    for i in 0..ROI_LEN {
        mean_roi[i] = (roi_sum[i] / count as u32) as u8;
    }

    let (bits, conf) = binarize_grid(&grid_sum);
    (mean_roi, bits, conf)
}

/// Warp a 128x128 palm ROI by (dx, dy, angle_deg, y_scale).
pub fn warp_roi_variant(roi: &[u8; ROI_LEN], dx: f32, dy: f32, angle_deg: f32, y_scale: f32) -> [u8; ROI_LEN] {
    let cx = ROI_SIZE as f32 * 0.5;
    let cy = ROI_SIZE as f32 * 0.5;
    let rad = -angle_deg * PI / 180.0;
    let cos_a = rad.cos();
    let sin_a = rad.sin();
    let inv_sy = 1.0 / y_scale;

    let mut out = [0u8; ROI_LEN];
    for y in 0..ROI_SIZE {
        let ty = (y as f32 - dy - cy) * inv_sy;
        let row = y * ROI_SIZE;
        for x in 0..ROI_SIZE {
            let tx = x as f32 - dx - cx;
            let sx = cx + tx * cos_a - ty * sin_a;
            let sy = cy + tx * sin_a + ty * cos_a;
            out[row + x] = sample_square(roi, ROI_SIZE, sx, sy);
        }
    }
    out
}

/// Warp each 64x64 finger quadrant of a knuckle mosaic independently (zero seam bleed!).
pub fn warp_knuckle_variant(mosaic: &[u8; ROI_LEN], dx: f32, dy: f32, angle_deg: f32, y_scale: f32) -> [u8; ROI_LEN] {
    let cx = QUAD_SIZE as f32 * 0.5;
    let cy = QUAD_SIZE as f32 * 0.5;
    let rad = -angle_deg * PI / 180.0;
    let cos_a = rad.cos();
    let sin_a = rad.sin();
    let inv_sy = 1.0 / y_scale;

    // Scale shifts down by 0.5 since each finger quadrant is 64x64
    let qdx = dx * 0.5;
    let qdy = dy * 0.5;

    let mut out = [0u8; ROI_LEN];
    let mut quad = [0u8; QUAD_LEN];

    for f in 0..4 {
        let qx = (f % 2) * QUAD_SIZE;
        let qy = (f / 2) * QUAD_SIZE;
        for py in 0..QUAD_SIZE {
            let src = (qy + py) * ROI_SIZE + qx;
            quad[py * QUAD_SIZE..(py + 1) * QUAD_SIZE].copy_from_slice(&mosaic[src..src + QUAD_SIZE]);
        }

        for y in 0..QUAD_SIZE {
            let ty = (y as f32 - qdy - cy) * inv_sy;
            let dst_row = (qy + y) * ROI_SIZE + qx;
            for x in 0..QUAD_SIZE {
                let tx = x as f32 - qdx - cx;
                let sx = cx + tx * cos_a - ty * sin_a;
                let sy = cy + tx * sin_a + ty * cos_a;
                out[dst_row + x] = sample_square(&quad, QUAD_SIZE, sx, sy);
            }
        }
    }
    out
}

/// Ordered (dx, dy, angle_deg, y_scale) alignment search schedule.
pub fn alignment_schedule() -> Vec<(f32, f32, f32, f32)> {
    let shifts = [-12.0f32, -6.0, 0.0, 6.0, 12.0];
    let angles = [-6.0f32, 0.0, 6.0];

    let mut pass1: Vec<(f32, f32, f32, f32)> = Vec::new();
    for &dx in &shifts {
        for &dy in &shifts {
            if dx.abs() + dy.abs() <= 18.0 {
                for &ang in &angles {
                    if dx == 0.0 && dy == 0.0 && ang == 0.0 {
                        continue;
                    }
                    pass1.push((dx, dy, ang, 1.0));
                }
            }
        }
    }
    pass1.sort_by(|a, b| {
        let da = a.0.abs() + a.1.abs() + a.2.abs();
        let db = b.0.abs() + b.1.abs() + b.2.abs();
        da.total_cmp(&db)
    });

    let coarse = [-10.0f32, 0.0, 10.0];
    for &sy in &[0.88f32, 1.12] {
        let mut extra: Vec<(f32, f32, f32, f32)> = Vec::new();
        for &dx in &coarse {
            for &dy in &coarse {
                if dx.abs() + dy.abs() <= 10.0 {
                    for &ang in &angles {
                        extra.push((dx, dy, ang, sy));
                    }
                }
            }
        }
        extra.sort_by(|a, b| {
            let da = a.0.abs() + a.1.abs() + a.2.abs();
            let db = b.0.abs() + b.1.abs() + b.2.abs();
            da.total_cmp(&db)
        });
        pass1.extend(extra);
    }
    pass1
}
