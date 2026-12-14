//! Tier-0 Post-Quantum Sample-then-Correct Multi-Surface Fuzzy Extractor.
//!
//! Supports 2 surfaces (Dual Palms) or 4 surfaces (Full Hands: Dual Palms +
//! Dual Back-of-Knuckles — 8 PIP joints) in one unified binary `.palm` format.
//!
//! Primitives:
//!   - Inner ECC:  Binary Golay [23, 12, 7] (corrects <= 3 errors per 23-bit block)
//!   - PRF/KDF:    NIST SP 800-185 KMAC256 + SHAKE256 PRNG
//!   - Passphrase: Argon2id (v0x13, wiped working memory)
//!   - AEAD:       XChaCha20-Poly1305 (256-bit key, 192-bit random nonce)

use argon2::{Algorithm, Argon2, Block, Params, Version};
use chacha20poly1305::XChaCha20Poly1305;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use tiny_keccak::{Hasher, Kmac, Shake, Xof};
use zeroize::Zeroizing;

use crate::golay::{self, BLOCK_LEN};
use crate::palm::{
    BITS_PER_SURFACE, ROI_LEN, alignment_schedule, extract_from_roi, warp_knuckle_variant,
    warp_roi_variant,
};

const MAGIC: &[u8; 8] = b"PALMRDR2";
const DOMAIN_LOCKER: &[u8] = b"palm-reader/locker/v2";
const DOMAIN_STORY: &[u8] = b"palm-reader/story/v2";
const DOMAIN_COMBINE: &[u8] = b"palm-reader/combine/v2";
const AAD_OUTER_VMK: &[u8] = b"palm-reader/vmk/v2";
const AAD_SECRET_MSG: &[u8] = b"palm-reader/secret/v2";

const ARGON2_M_KIB: u32 = 32 * 1024;
const ARGON2_T: u32 = 2;
const ARGON2_P: u32 = 1;

const CONFIDENCE_KEEP_RATIO: f32 = 0.65;
pub const MAX_SURFACES: usize = 4;

struct ShakeRng {
    xof: Shake,
}

impl ShakeRng {
    fn new(seed: &[u8; 32]) -> Self {
        let mut xof = Shake::v256();
        xof.update(b"palm-reader/rng/v2");
        xof.update(seed);
        Self { xof }
    }

    fn fill(&mut self, dst: &mut [u8]) {
        self.xof.squeeze(dst);
    }

    fn next_u32(&mut self) -> u32 {
        let mut b = [0u8; 4];
        self.fill(&mut b);
        u32::from_le_bytes(b)
    }

    fn sample_subset(&mut self, pool: &[u16], k: usize, scratch: &mut Vec<u16>) -> Vec<u16> {
        scratch.clear();
        scratch.extend_from_slice(pool);
        let n = scratch.len();
        for i in 0..k {
            let rem = (n - i) as u32;
            let j = i + (self.next_u32() % rem) as usize;
            scratch.swap(i, j);
        }
        scratch[..k].to_vec()
    }
}

fn kmac256(key: &[u8], custom: &[u8], msg1: &[u8], msg2: &[u8]) -> [u8; 32] {
    let mut kmac = Kmac::v256(key, custom);
    kmac.update(msg1);
    if !msg2.is_empty() {
        kmac.update(msg2);
    }
    let mut out = [0u8; 32];
    kmac.finalize(&mut out);
    out
}

fn combine_surface_keys(keys: &[Zeroizing<[u8; 32]>]) -> Zeroizing<[u8; 32]> {
    let mut kmac = Kmac::v256(&*keys[0], DOMAIN_COMBINE);
    for k in &keys[1..] {
        kmac.update(&**k);
    }
    let mut out = Zeroizing::new([0u8; 32]);
    kmac.finalize(&mut *out);
    out
}

fn derive_story_key(story: &[u8], salt: &[u8; 16]) -> Result<Zeroizing<[u8; 32]>, ()> {
    let params = Params::new(ARGON2_M_KIB, ARGON2_T, ARGON2_P, Some(32)).map_err(|_| ())?;
    let mut blocks = Zeroizing::new(vec![Block::new(); params.block_count()]);
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut raw = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into_with_memory(story, salt, &mut raw[..], &mut blocks)
        .map_err(|_| ())?;
    Ok(Zeroizing::new(kmac256(&*raw, DOMAIN_STORY, salt, &[])))
}

struct Locker {
    indices: Vec<u16>,
    syndromes: Vec<u16>,
    salt: [u8; 32],
    nonce: [u8; 24],
    ct: [u8; 48],
}

struct SurfaceSlot {
    /// 0 = palm, 1 = knuckle mosaic
    kind: u8,
    blocks: usize,
    lockers: Vec<Locker>,
}

pub struct MultiSurfaceEnvelope {
    pub num_surfaces: u8, // 2 = Dual Palms, 4 = Full Hands (Palms + Knuckles)
    pub blocks: u8,
    pub lockers: u16,
    pub poses: u8,
    pub has_story: bool,
    pub story_salt: [u8; 16],
    pub outer_nonce: [u8; 24],
    pub wrapped_vmk: [u8; 48],
    pub secret_nonce: [u8; 24],
    pub secret_ct: Vec<u8>,
    surfaces: Vec<SurfaceSlot>,
}

fn locker_aad(surface_idx: u8, kind: u8, idx: u32, syndromes: &[u16], salt: &[u8; 32]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(16 + 2 + 4 + syndromes.len() * 2 + 32);
    aad.extend_from_slice(b"palm-reader/lkr2");
    aad.push(surface_idx);
    aad.push(kind);
    aad.extend_from_slice(&idx.to_be_bytes());
    for &s in syndromes {
        aad.extend_from_slice(&s.to_le_bytes());
    }
    aad.extend_from_slice(salt);
    aad
}

fn pack_blocks_bytes(words: &[u32]) -> Vec<u8> {
    let total_bits = words.len() * BLOCK_LEN;
    let mut out = vec![0u8; total_bits.div_ceil(8)];
    let mut bit_pos = 0usize;
    for &w in words {
        for b in 0..BLOCK_LEN {
            if ((w >> b) & 1) != 0 {
                out[bit_pos >> 3] |= 1 << (bit_pos & 7);
            }
            bit_pos += 1;
        }
    }
    out
}

fn confidence_pool(conf: &[f32; BITS_PER_SURFACE], k: usize) -> Vec<u16> {
    let mut order: Vec<usize> = (0..BITS_PER_SURFACE).collect();
    order.sort_by(|&a, &b| conf[a].total_cmp(&conf[b]));
    let keep = ((BITS_PER_SURFACE as f32) * CONFIDENCE_KEEP_RATIO).round() as usize;
    let pool_size = keep.max(k + 16).min(BITS_PER_SURFACE);
    order[(BITS_PER_SURFACE - pool_size)..]
        .iter()
        .map(|&i| i as u16)
        .collect()
}

fn enroll_one_surface(
    surface_idx: u8,
    kind: u8,
    poses: &[([u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE])],
    sub_key: &[u8; 32],
    story_key: Option<&[u8; 32]>,
    blocks: usize,
    num_lockers: usize,
    rng: &mut ShakeRng,
) -> Result<SurfaceSlot, ()> {
    let k = blocks * BLOCK_LEN;
    let pools: Vec<Vec<u16>> = poses.iter().map(|(_, c)| confidence_pool(c, k)).collect();
    let mut scratch = Vec::with_capacity(BITS_PER_SURFACE);
    let mut lockers = Vec::with_capacity(num_lockers);
    let mut words = vec![0u32; blocks];
    let mut syns = vec![0u16; blocks];

    for j in 0..num_lockers {
        let p_idx = j % poses.len();
        let bits = &poses[p_idx].0;
        let indices = rng.sample_subset(&pools[p_idx], k, &mut scratch);

        for b in 0..blocks {
            let mut w = 0u32;
            let base = b * BLOCK_LEN;
            for bit in 0..BLOCK_LEN {
                if bits[indices[base + bit] as usize] != 0 {
                    w |= 1u32 << bit;
                }
            }
            words[b] = w;
            syns[b] = golay::syndrome(w);
        }

        let mut salt = [0u8; 32];
        let mut nonce = [0u8; 24];
        rng.fill(&mut salt);
        rng.fill(&mut nonce);

        let packed = pack_blocks_bytes(&words);
        let key = Zeroizing::new(kmac256(
            &salt,
            DOMAIN_LOCKER,
            &packed,
            story_key.map(|s| &s[..]).unwrap_or(&[]),
        ));
        let aad = locker_aad(surface_idx, kind, j as u32, &syns, &salt);
        let cipher = XChaCha20Poly1305::new((&*key).into());
        let ct_vec = cipher
            .encrypt((&nonce).into(), Payload { msg: sub_key, aad: &aad })
            .map_err(|_| ())?;
        let mut ct = [0u8; 48];
        ct.copy_from_slice(&ct_vec);

        lockers.push(Locker {
            indices,
            syndromes: syns.clone(),
            salt,
            nonce,
            ct,
        });
    }

    Ok(SurfaceSlot { kind, blocks, lockers })
}

fn recover_one_surface(
    surface_idx: u8,
    slot: &SurfaceSlot,
    raw_bits: &[u8; BITS_PER_SURFACE],
    mean_roi: &[u8; ROI_LEN],
    story_key: Option<&[u8; 32]>,
) -> (Option<Zeroizing<[u8; 32]>>, u32) {
    let mut words = vec![0u32; slot.blocks];
    let mut checks = 0u32;
    let is_knuckle = slot.kind == 1;

    let mut try_bits = |cand_bits: &[u8; BITS_PER_SURFACE]| -> Option<Zeroizing<[u8; 32]>> {
        for (j, lkr) in slot.lockers.iter().enumerate() {
            checks += 1;
            for b in 0..slot.blocks {
                let mut w = 0u32;
                let base = b * BLOCK_LEN;
                for bit in 0..BLOCK_LEN {
                    if cand_bits[lkr.indices[base + bit] as usize] != 0 {
                        w |= 1u32 << bit;
                    }
                }
                words[b] = golay::correct(w, lkr.syndromes[b]);
            }
            let packed = pack_blocks_bytes(&words);
            let key = Zeroizing::new(kmac256(
                &lkr.salt,
                DOMAIN_LOCKER,
                &packed,
                story_key.map(|s| &s[..]).unwrap_or(&[]),
            ));
            let aad = locker_aad(surface_idx, slot.kind, j as u32, &lkr.syndromes, &lkr.salt);
            let cipher = XChaCha20Poly1305::new((&*key).into());
            if let Ok(pt) = cipher.decrypt((&lkr.nonce).into(), Payload { msg: &lkr.ct, aad: &aad })
                && pt.len() == 32
            {
                let mut out = Zeroizing::new([0u8; 32]);
                out.copy_from_slice(&pt);
                return Some(out);
            }
        }
        None
    };

    if let Some(hit) = try_bits(raw_bits) {
        return (Some(hit), checks);
    }

    let schedule = alignment_schedule();
    for &(dx, dy, ang, sy) in &schedule {
        let warped = if is_knuckle {
            warp_knuckle_variant(mean_roi, dx, dy, ang, sy)
        } else {
            warp_roi_variant(mean_roi, dx, dy, ang, sy)
        };
        let (cand_bits, _) = extract_from_roi(&warped, is_knuckle);
        if let Some(hit) = try_bits(&cand_bits) {
            return (Some(hit), checks);
        }
    }

    (None, checks)
}

/// Enroll a 32-byte VMK (+ optional secret message) across 2 (Dual Palms) or 4 (Full Hands) surfaces.
/// `surface_poses` has length `num_surfaces` (2 or 4); each entry holds `num_poses` of `(bits, conf)`.
/// Surface order: [0: Left Palm, 1: Right Palm, (optional) 2: Left Knuckles, 3: Right Knuckles].
pub fn enroll_multi_surface(
    rng_seed: &[u8; 32],
    surface_poses: &[Vec<([u8; BITS_PER_SURFACE], [f32; BITS_PER_SURFACE])>],
    blocks: usize,
    num_lockers: usize,
    story: &[u8],
    vmk: &[u8; 32],
    secret_msg: &[u8],
) -> Result<MultiSurfaceEnvelope, ()> {
    let n_surf = surface_poses.len();
    if (n_surf != 2 && n_surf != 4) || blocks == 0 || blocks > 8 {
        return Err(());
    }
    let num_poses = surface_poses[0].len();
    if num_poses == 0 || surface_poses.iter().any(|p| p.len() != num_poses) {
        return Err(());
    }

    let mut rng = ShakeRng::new(rng_seed);
    let has_story = !story.is_empty();
    let mut story_salt = [0u8; 16];
    let story_key = if has_story {
        rng.fill(&mut story_salt);
        Some(derive_story_key(story, &story_salt)?)
    } else {
        None
    };

    let mut sub_keys = Vec::with_capacity(n_surf);
    let mut surfaces = Vec::with_capacity(n_surf);
    for (s_idx, poses) in surface_poses.iter().enumerate() {
        let mut sk = Zeroizing::new([0u8; 32]);
        rng.fill(&mut *sk);
        let kind = if s_idx >= 2 { 1u8 } else { 0u8 };
        let sk_story = if s_idx == 0 { story_key.as_deref() } else { None };
        let slot = enroll_one_surface(s_idx as u8, kind, poses, &sk, sk_story, blocks, num_lockers, &mut rng)?;
        sub_keys.push(sk);
        surfaces.push(slot);
    }

    let wrap_key = combine_surface_keys(&sub_keys);
    let mut outer_nonce = [0u8; 24];
    rng.fill(&mut outer_nonce);
    let wrapped_vec = XChaCha20Poly1305::new((&*wrap_key).into())
        .encrypt((&outer_nonce).into(), Payload { msg: vmk, aad: AAD_OUTER_VMK })
        .map_err(|_| ())?;
    let mut wrapped_vmk = [0u8; 48];
    wrapped_vmk.copy_from_slice(&wrapped_vec);

    let mut secret_nonce = [0u8; 24];
    rng.fill(&mut secret_nonce);
    let secret_ct = XChaCha20Poly1305::new(vmk.into())
        .encrypt((&secret_nonce).into(), Payload { msg: secret_msg, aad: AAD_SECRET_MSG })
        .map_err(|_| ())?;

    Ok(MultiSurfaceEnvelope {
        num_surfaces: n_surf as u8,
        blocks: blocks as u8,
        lockers: num_lockers as u16,
        poses: num_poses as u8,
        has_story,
        story_salt,
        outer_nonce,
        wrapped_vmk,
        secret_nonce,
        secret_ct,
        surfaces,
    })
}

pub struct MultiRecoveryOutcome {
    pub ok: bool,
    pub vmk: Zeroizing<[u8; 32]>,
    pub secret_msg: Vec<u8>,
    /// Bitmask of which surfaces matched (bit 0=LP, 1=RP, 2=LK, 3=RK).
    pub matched_mask: u32,
    pub checks: [u32; MAX_SURFACES],
}

/// Recover VMK + secret message across all surfaces in `env`.
/// Tests every surface independently so UI can report exact per-surface match diagnostics!
pub fn recover_multi_surface(
    env: &MultiSurfaceEnvelope,
    surface_inputs: &[([u8; BITS_PER_SURFACE], [u8; ROI_LEN])],
    story: &[u8],
) -> MultiRecoveryOutcome {
    let mut outcome = MultiRecoveryOutcome {
        ok: false,
        vmk: Zeroizing::new([0u8; 32]),
        secret_msg: Vec::new(),
        matched_mask: 0,
        checks: [0u32; MAX_SURFACES],
    };

    if surface_inputs.len() != env.surfaces.len() {
        return outcome;
    }

    let story_key = if env.has_story {
        if story.is_empty() {
            return outcome;
        }
        match derive_story_key(story, &env.story_salt) {
            Ok(k) => Some(k),
            Err(_) => return outcome,
        }
    } else {
        None
    };

    let mut recovered_keys: Vec<Option<Zeroizing<[u8; 32]>>> = Vec::with_capacity(env.surfaces.len());
    for (s_idx, (slot, (bits, roi))) in env.surfaces.iter().zip(surface_inputs.iter()).enumerate() {
        let sk_story = if s_idx == 0 { story_key.as_deref() } else { None };
        let (maybe_k, chks) = recover_one_surface(s_idx as u8, slot, bits, roi, sk_story);
        outcome.checks[s_idx] = chks;
        if maybe_k.is_some() {
            outcome.matched_mask |= 1u32 << s_idx;
        }
        recovered_keys.push(maybe_k);
    }

    if recovered_keys.iter().any(|k| k.is_none()) {
        return outcome;
    }

    let keys: Vec<Zeroizing<[u8; 32]>> = recovered_keys.into_iter().flatten().collect();
    let wrap_key = combine_surface_keys(&keys);

    let Ok(vmk_vec) = XChaCha20Poly1305::new((&*wrap_key).into()).decrypt(
        (&env.outer_nonce).into(),
        Payload { msg: &env.wrapped_vmk, aad: AAD_OUTER_VMK },
    ) else {
        return outcome;
    };
    if vmk_vec.len() != 32 {
        return outcome;
    }
    outcome.vmk.copy_from_slice(&vmk_vec);

    let Ok(secret_msg) = XChaCha20Poly1305::new((&*outcome.vmk).into()).decrypt(
        (&env.secret_nonce).into(),
        Payload { msg: &env.secret_ct, aad: AAD_SECRET_MSG },
    ) else {
        return outcome;
    };

    outcome.secret_msg = secret_msg;
    outcome.ok = true;
    outcome
}

impl MultiSurfaceEnvelope {
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.surfaces.len() * 260 * 1024);
        out.extend_from_slice(MAGIC);
        out.push(self.num_surfaces);
        out.push(self.blocks);
        out.extend_from_slice(&self.lockers.to_le_bytes());
        out.push(self.poses);
        out.push(if self.has_story { 1 } else { 0 });
        out.extend_from_slice(&self.story_salt);
        out.extend_from_slice(&self.outer_nonce);
        out.extend_from_slice(&self.wrapped_vmk);
        out.extend_from_slice(&self.secret_nonce);
        out.extend_from_slice(&(self.secret_ct.len() as u32).to_le_bytes());
        out.extend_from_slice(&self.secret_ct);

        for slot in &self.surfaces {
            out.push(slot.kind);
            for lkr in &slot.lockers {
                for &idx in &lkr.indices {
                    out.extend_from_slice(&idx.to_le_bytes());
                }
                for &syn in &lkr.syndromes {
                    out.extend_from_slice(&syn.to_le_bytes());
                }
                out.extend_from_slice(&lkr.salt);
                out.extend_from_slice(&lkr.nonce);
                out.extend_from_slice(&lkr.ct);
            }
        }
        out
    }

    pub fn from_bytes(data: &[u8]) -> Result<Self, ()> {
        let mut pos = 0usize;
        let take = |pos: &mut usize, n: usize| -> Result<&[u8], ()> {
            if *pos + n > data.len() {
                return Err(());
            }
            let s = &data[*pos..(*pos + n)];
            *pos += n;
            Ok(s)
        };

        if take(&mut pos, 8)? != MAGIC {
            return Err(());
        }
        let num_surfaces = take(&mut pos, 1)?[0];
        let blocks = take(&mut pos, 1)?[0];
        let lockers = u16::from_le_bytes(take(&mut pos, 2)?.try_into().map_err(|_| ())?);
        let poses = take(&mut pos, 1)?[0];
        let has_story = take(&mut pos, 1)?[0] != 0;
        if (num_surfaces != 2 && num_surfaces != 4) || blocks == 0 || blocks > 8 || lockers == 0 || lockers > 4096 {
            return Err(());
        }

        let story_salt: [u8; 16] = take(&mut pos, 16)?.try_into().map_err(|_| ())?;
        let outer_nonce: [u8; 24] = take(&mut pos, 24)?.try_into().map_err(|_| ())?;
        let wrapped_vmk: [u8; 48] = take(&mut pos, 48)?.try_into().map_err(|_| ())?;
        let secret_nonce: [u8; 24] = take(&mut pos, 24)?.try_into().map_err(|_| ())?;
        let secret_len = u32::from_le_bytes(take(&mut pos, 4)?.try_into().map_err(|_| ())?) as usize;
        if secret_len > 65536 {
            return Err(());
        }
        let secret_ct = take(&mut pos, secret_len)?.to_vec();

        let b = blocks as usize;
        let k = b * BLOCK_LEN;
        let l = lockers as usize;

        let mut surfaces = Vec::with_capacity(num_surfaces as usize);
        for _ in 0..num_surfaces {
            let kind = take(&mut pos, 1)?[0];
            let mut vec = Vec::with_capacity(l);
            for _ in 0..l {
                let mut indices = Vec::with_capacity(k);
                for _ in 0..k {
                    let v = u16::from_le_bytes(take(&mut pos, 2)?.try_into().map_err(|_| ())?);
                    if (v as usize) >= BITS_PER_SURFACE {
                        return Err(());
                    }
                    indices.push(v);
                }
                let mut syndromes = Vec::with_capacity(b);
                for _ in 0..b {
                    let s = u16::from_le_bytes(take(&mut pos, 2)?.try_into().map_err(|_| ())?);
                    if s >= 2048 {
                        return Err(());
                    }
                    syndromes.push(s);
                }
                let salt: [u8; 32] = take(&mut pos, 32)?.try_into().map_err(|_| ())?;
                let nonce: [u8; 24] = take(&mut pos, 24)?.try_into().map_err(|_| ())?;
                let ct: [u8; 48] = take(&mut pos, 48)?.try_into().map_err(|_| ())?;
                vec.push(Locker { indices, syndromes, salt, nonce, ct });
            }
            surfaces.push(SurfaceSlot { kind, blocks: b, lockers: vec });
        }

        Ok(Self {
            num_surfaces,
            blocks,
            lockers,
            poses,
            has_story,
            story_salt,
            outer_nonce,
            wrapped_vmk,
            secret_nonce,
            secret_ct,
            surfaces,
        })
    }
}
