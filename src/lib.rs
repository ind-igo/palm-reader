//! `palm-reader` WASM entrypoints — clean zero-glue C-ABI for browser JS.
//! Supports both 2-surface (Dual Palms) and 4-surface (Full Hands: Palms + Back-of-Knuckles).

pub mod fuzzy;
pub mod golay;
pub mod palm;

use std::slice;

use fuzzy::{MultiSurfaceEnvelope, enroll_multi_surface, recover_multi_surface};
use palm::{
    BITS_PER_SURFACE, ROI_LEN, pool_rois, warp_knuckles_mosaic_rgba, warp_palm_roi_rgba,
};

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            let _ = Vec::from_raw_parts(ptr, 0, len);
        }
    }
}

/// Warp one central palm from RGBA8 using 3 MediaPipe landmarks (5=index_mcp, 17=pinky_mcp, 0=wrist).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn warp_palm_frame(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    idx_x: f32,
    idx_y: f32,
    lit_x: f32,
    lit_y: f32,
    wri_x: f32,
    wri_y: f32,
    out_roi_ptr: *mut u8,
    out_quad_ptr: *mut f32,
) -> i32 {
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, width * height * 4) };
    let Some((roi, quad)) =
        warp_palm_roi_rgba(rgba, width, height, idx_x, idx_y, lit_x, lit_y, wri_x, wri_y)
    else {
        return 0;
    };
    unsafe {
        slice::from_raw_parts_mut(out_roi_ptr, ROI_LEN).copy_from_slice(&roi);
        if !out_quad_ptr.is_null() {
            slice::from_raw_parts_mut(out_quad_ptr, 8).copy_from_slice(&quad);
        }
    }
    1
}

/// Warp a 2x2 dorsal Finger-Knuckle-Print mosaic (128x128) from 4 fingers' [MCP, PIP, DIP] coords.
/// `joints_ptr` points to 24 f32s: 4 fingers x (mcp_x, mcp_y, pip_x, pip_y, dip_x, dip_y).
/// `out_quads_ptr` receives 32 f32s (4 quads x 8 coords) for live HUD overlay.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn warp_knuckles_frame(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    joints_ptr: *const f32,
    out_roi_ptr: *mut u8,
    out_quads_ptr: *mut f32,
) -> i32 {
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, width * height * 4) };
    let joints_slice = unsafe { slice::from_raw_parts(joints_ptr, 24) };
    let joints: [f32; 24] = match joints_slice.try_into() {
        Ok(j) => j,
        Err(_) => return 0,
    };
    let Some((mosaic, quads)) = warp_knuckles_mosaic_rgba(rgba, width, height, &joints) else {
        return 0;
    };
    unsafe {
        slice::from_raw_parts_mut(out_roi_ptr, ROI_LEN).copy_from_slice(&mosaic);
        if !out_quads_ptr.is_null() {
            slice::from_raw_parts_mut(out_quads_ptr, 32).copy_from_slice(&quads);
        }
    }
    1
}

/// Temporally pool `num_frames` aligned 128x128 ROIs (is_knuckle: 0=palm, 1=knuckles mosaic).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pool_surface_burst(
    rois_ptr: *const u8,
    num_frames: usize,
    is_knuckle: u32,
    out_mean_roi_ptr: *mut u8,
    out_bits_ptr: *mut u8,
    out_conf_ptr: *mut f32,
) -> i32 {
    if num_frames == 0 {
        return 0;
    }
    let raw = unsafe { slice::from_raw_parts(rois_ptr, num_frames * ROI_LEN) };
    let mut rois = Vec::with_capacity(num_frames);
    for i in 0..num_frames {
        let mut arr = [0u8; ROI_LEN];
        arr.copy_from_slice(&raw[i * ROI_LEN..(i + 1) * ROI_LEN]);
        rois.push(arr);
    }
    let (mean_roi, bits, conf) = pool_rois(&rois, is_knuckle != 0);
    unsafe {
        slice::from_raw_parts_mut(out_mean_roi_ptr, ROI_LEN).copy_from_slice(&mean_roi);
        slice::from_raw_parts_mut(out_bits_ptr, BITS_PER_SURFACE).copy_from_slice(&bits);
        slice::from_raw_parts_mut(out_conf_ptr, BITS_PER_SURFACE).copy_from_slice(&conf);
    }
    1
}

/// Enroll a 32-byte VMK (+ optional secret message) across `num_surfaces` (2 or 4) x `num_poses`.
/// Layout of `bits_ptr`: `[surface_0_pose_0 .. surface_0_pose_{P-1}, surface_1_pose_0 ..]` (each 300 bytes).
/// Layout of `conf_ptr`: same layout (each 300 f32s).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn enroll_slot(
    rng_seed_ptr: *const u8,
    bits_ptr: *const u8,
    conf_ptr: *const f32,
    num_surfaces: usize,
    num_poses: usize,
    blocks: usize,
    num_lockers: usize,
    story_ptr: *const u8,
    story_len: usize,
    vmk_ptr: *const u8,
    secret_ptr: *const u8,
    secret_len: usize,
    out_buf_ptr: *mut u8,
    out_cap: usize,
) -> i32 {
    if (num_surfaces != 2 && num_surfaces != 4) || num_poses == 0 || num_poses > 4 {
        return -1;
    }
    let seed: [u8; 32] = match unsafe { slice::from_raw_parts(rng_seed_ptr, 32) }.try_into() {
        Ok(s) => s,
        Err(_) => return -2,
    };
    let vmk: [u8; 32] = match unsafe { slice::from_raw_parts(vmk_ptr, 32) }.try_into() {
        Ok(v) => v,
        Err(_) => return -3,
    };
    let story = if story_len > 0 && !story_ptr.is_null() {
        unsafe { slice::from_raw_parts(story_ptr, story_len) }
    } else {
        &[]
    };
    let secret = if secret_len > 0 && !secret_ptr.is_null() {
        unsafe { slice::from_raw_parts(secret_ptr, secret_len) }
    } else {
        &[]
    };

    let total_entries = num_surfaces * num_poses;
    let bits_all = unsafe { slice::from_raw_parts(bits_ptr, total_entries * BITS_PER_SURFACE) };
    let conf_all = unsafe { slice::from_raw_parts(conf_ptr, total_entries * BITS_PER_SURFACE) };

    let mut surface_poses = Vec::with_capacity(num_surfaces);
    for s in 0..num_surfaces {
        let mut poses = Vec::with_capacity(num_poses);
        for p in 0..num_poses {
            let idx = (s * num_poses + p) * BITS_PER_SURFACE;
            let mut b = [0u8; BITS_PER_SURFACE];
            let mut c = [0.0f32; BITS_PER_SURFACE];
            b.copy_from_slice(&bits_all[idx..idx + BITS_PER_SURFACE]);
            c.copy_from_slice(&conf_all[idx..idx + BITS_PER_SURFACE]);
            poses.push((b, c));
        }
        surface_poses.push(poses);
    }

    let Ok(env) = enroll_multi_surface(&seed, &surface_poses, blocks, num_lockers, story, &vmk, secret) else {
        return -4;
    };
    let bytes = env.to_bytes();
    if bytes.len() > out_cap {
        return -5;
    }
    unsafe {
        slice::from_raw_parts_mut(out_buf_ptr, bytes.len()).copy_from_slice(&bytes);
    }
    bytes.len() as i32
}

/// Recover VMK + secret message across `num_surfaces` (2 or 4).
/// `bits_ptr`: `num_surfaces * 300` bytes; `rois_ptr`: `num_surfaces * 16384` bytes.
/// `out_stats_ptr` (6 u32s): `[matched_mask, secret_len, chk0, chk1, chk2, chk3]`.
/// Returns 1 on exact match, 0 on mismatch, -1 on invalid slot.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn recover_slot(
    slot_ptr: *const u8,
    slot_len: usize,
    bits_ptr: *const u8,
    rois_ptr: *const u8,
    num_surfaces: usize,
    story_ptr: *const u8,
    story_len: usize,
    out_vmk_ptr: *mut u8,
    out_secret_ptr: *mut u8,
    out_secret_cap: usize,
    out_stats_ptr: *mut u32,
) -> i32 {
    let slot_bytes = unsafe { slice::from_raw_parts(slot_ptr, slot_len) };
    let Ok(env) = MultiSurfaceEnvelope::from_bytes(slot_bytes) else {
        return -1;
    };
    if num_surfaces != env.num_surfaces as usize {
        return -2;
    }

    let bits_all = unsafe { slice::from_raw_parts(bits_ptr, num_surfaces * BITS_PER_SURFACE) };
    let rois_all = unsafe { slice::from_raw_parts(rois_ptr, num_surfaces * ROI_LEN) };
    let mut inputs = Vec::with_capacity(num_surfaces);
    for s in 0..num_surfaces {
        let mut b = [0u8; BITS_PER_SURFACE];
        let mut r = [0u8; ROI_LEN];
        b.copy_from_slice(&bits_all[s * BITS_PER_SURFACE..(s + 1) * BITS_PER_SURFACE]);
        r.copy_from_slice(&rois_all[s * ROI_LEN..(s + 1) * ROI_LEN]);
        inputs.push((b, r));
    }

    let story = if story_len > 0 && !story_ptr.is_null() {
        unsafe { slice::from_raw_parts(story_ptr, story_len) }
    } else {
        &[]
    };

    let outcome = recover_multi_surface(&env, &inputs, story);
    let stats = unsafe { slice::from_raw_parts_mut(out_stats_ptr, 6) };
    stats[0] = outcome.matched_mask;
    stats[2] = outcome.checks[0];
    stats[3] = outcome.checks[1];
    stats[4] = outcome.checks[2];
    stats[5] = outcome.checks[3];

    if outcome.ok {
        let copy_len = outcome.secret_msg.len().min(out_secret_cap);
        stats[1] = copy_len as u32;
        unsafe {
            slice::from_raw_parts_mut(out_vmk_ptr, 32).copy_from_slice(&*outcome.vmk);
            if copy_len > 0 && !out_secret_ptr.is_null() {
                slice::from_raw_parts_mut(out_secret_ptr, copy_len)
                    .copy_from_slice(&outcome.secret_msg[..copy_len]);
            }
        }
        1
    } else {
        stats[1] = 0;
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_bits(seed: u8) -> ([u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE]) {
        let mut bits = [0u8; BITS_PER_SURFACE];
        let mut conf = [0.0f32; BITS_PER_SURFACE];
        let mut x: u32 = 0x1234_5678 ^ ((seed as u32) << 16);
        for i in 0..BITS_PER_SURFACE {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            bits[i] = (x & 1) as u8;
            conf[i] = ((x >> 8) & 0xFF) as f32 / 255.0;
        }
        (bits, conf)
    }

    #[test]
    fn four_surface_full_hands_enroll_recover_and_impostor_reject() {
        let s0 = synthetic_bits(1);
        let s1 = synthetic_bits(2);
        let s2 = synthetic_bits(3);
        let s3 = synthetic_bits(4);
        let imp = synthetic_bits(99);
        let vmk = [0xCDu8; 32];
        let seed = [0x19u8; 32];
        let msg = b"palms + 8 knuckles unlocked this!";

        let env = enroll_multi_surface(
            &seed,
            &[vec![s0, s0], vec![s1, s1], vec![s2, s2], vec![s3, s3]],
            3,
            512,
            b"",
            &vmk,
            msg,
        )
        .expect("4-surface enroll must succeed");

        let raw = env.to_bytes();
        let parsed = MultiSurfaceEnvelope::from_bytes(&raw).expect("binary roundtrip");
        assert_eq!(parsed.num_surfaces, 4);

        let flip = |mut b: [u8; BITS_PER_SURFACE]| {
            for i in (0..BITS_PER_SURFACE).step_by(6) {
                b[i] ^= 1;
            }
            b
        };
        let dummy = [128u8; ROI_LEN];
        let out = recover_multi_surface(
            &parsed,
            &[(flip(s0.0), dummy), (flip(s1.0), dummy), (flip(s2.0), dummy), (flip(s3.0), dummy)],
            b"",
        );
        assert!(out.ok);
        assert_eq!(out.matched_mask, 0b1111);
        assert_eq!(*out.vmk, vmk);
        assert_eq!(out.secret_msg, msg);

        // If right knuckles are an impostor, recovery MUST fail and report mask 0b0111!
        let bad = recover_multi_surface(
            &parsed,
            &[(flip(s0.0), dummy), (flip(s1.0), dummy), (flip(s2.0), dummy), (imp.0, dummy)],
            b"",
        );
        assert!(!bad.ok);
        assert_eq!(bad.matched_mask, 0b0111);
    }
}
