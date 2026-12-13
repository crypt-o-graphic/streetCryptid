//! The crypto iroh's QUIC runs on: ring, except packet protection, which is ESP-IDF's AES-128-GCM
//! (mbedTLS's, over the S3's AES hardware), and nothing but that one cipher suite.
//!
//! Measured on this board (`bench` at the console): ring's AES-128-GCM seals 0.35 MB/s, so a
//! 1.2 KB QUIC packet cost ~3.4 ms of the one runtime thread and ten clients saturated it. And
//! ring's ChaCha20-Poly1305 corrupts the heap here from its first seal, so it is never offered:
//! TLS 1.3 lets the client's preference win, and a peer that prefers ChaCha would have taken the
//! board down. Every rustls peer supports `TLS13_AES_128_GCM_SHA256`, and QUIC's Initial packets
//! use it whatever is negotiated.
//!
//! `provider()` checks the mbedTLS path against ring on a sample packet first and keeps ring's
//! AES (still without ChaCha) if they disagree.

use std::sync::{Arc, Mutex};

use esp_idf_svc::sys;
use rustls::crypto::cipher::{AeadKey, Iv, Nonce};
use rustls::crypto::CryptoProvider;
use rustls::quic;
use rustls::{CipherSuite, Error, SupportedCipherSuite, Tls13CipherSuite};

const TAG_LEN: usize = 16;
const MBEDTLS_GCM_ENCRYPT: i32 = 1;
const MBEDTLS_AES_ENCRYPT: i32 = 1;
const MBEDTLS_CIPHER_ID_AES: sys::mbedtls_cipher_id_t = 2;

struct Gcm(Box<sys::esp_gcm_context>);
// The context is only touched under the Mutex that owns it.
unsafe impl Send for Gcm {}

impl Gcm {
    fn new(key: &[u8]) -> Self {
        let mut ctx: Box<sys::esp_gcm_context> = Box::new(unsafe { std::mem::zeroed() });
        unsafe {
            sys::esp_aes_gcm_init(&mut *ctx);
            let rc = sys::esp_aes_gcm_setkey(&mut *ctx, MBEDTLS_CIPHER_ID_AES, key.as_ptr(), 128);
            assert_eq!(rc, 0, "mbedtls_gcm_setkey");
        }
        Self(ctx)
    }
}

impl Drop for Gcm {
    fn drop(&mut self) {
        unsafe { sys::esp_aes_gcm_free(&mut *self.0) };
    }
}

struct Aes(Box<sys::esp_aes_context>);
unsafe impl Send for Aes {}

impl Drop for Aes {
    fn drop(&mut self) {
        unsafe { sys::esp_aes_free(&mut *self.0) };
    }
}

pub struct PacketKey {
    gcm: Mutex<Gcm>,
    iv: Iv,
}

impl PacketKey {
    fn seal(&self, nonce: Nonce, header: &[u8], payload: &mut [u8]) -> Result<quic::Tag, Error> {
        let mut tag = [0u8; TAG_LEN];
        let mut gcm = self.gcm.lock().map_err(|_| Error::EncryptError)?;
        let rc = unsafe {
            sys::esp_aes_gcm_crypt_and_tag(
                &mut *gcm.0,
                MBEDTLS_GCM_ENCRYPT,
                payload.len(),
                nonce.0.as_ptr(),
                nonce.0.len(),
                header.as_ptr(),
                header.len(),
                payload.as_ptr(),
                payload.as_mut_ptr(),
                TAG_LEN,
                tag.as_mut_ptr(),
            )
        };
        if rc != 0 {
            return Err(Error::EncryptError);
        }
        Ok(quic::Tag::from(&tag[..]))
    }

    fn open<'a>(&self, nonce: Nonce, header: &[u8], payload: &'a mut [u8]) -> Result<&'a [u8], Error> {
        let Some(plain_len) = payload.len().checked_sub(TAG_LEN) else {
            return Err(Error::DecryptError);
        };
        // ESP-IDF's GCM cannot decrypt in place (`esp_aes_gcm_auth_decrypt`).
        let cipher = payload[..plain_len].to_vec();
        let (body, tag) = payload.split_at_mut(plain_len);
        let mut gcm = self.gcm.lock().map_err(|_| Error::DecryptError)?;
        let rc = unsafe {
            sys::esp_aes_gcm_auth_decrypt(
                &mut *gcm.0,
                body.len(),
                nonce.0.as_ptr(),
                nonce.0.len(),
                header.as_ptr(),
                header.len(),
                tag.as_ptr(),
                TAG_LEN,
                cipher.as_ptr(),
                body.as_mut_ptr(),
            )
        };
        if rc != 0 {
            return Err(Error::DecryptError);
        }
        Ok(&payload[..plain_len])
    }
}

impl quic::PacketKey for PacketKey {
    fn encrypt_in_place(&self, pn: u64, header: &[u8], payload: &mut [u8]) -> Result<quic::Tag, Error> {
        self.seal(Nonce::new(&self.iv, pn), header, payload)
    }

    fn encrypt_in_place_for_path(
        &self,
        path_id: u32,
        pn: u64,
        header: &[u8],
        payload: &mut [u8],
    ) -> Result<quic::Tag, Error> {
        self.seal(Nonce::for_path(path_id, &self.iv, pn), header, payload)
    }

    fn decrypt_in_place<'a>(&self, pn: u64, header: &[u8], payload: &'a mut [u8]) -> Result<&'a [u8], Error> {
        self.open(Nonce::new(&self.iv, pn), header, payload)
    }

    fn decrypt_in_place_for_path<'a>(
        &self,
        path_id: u32,
        pn: u64,
        header: &[u8],
        payload: &'a mut [u8],
    ) -> Result<&'a [u8], Error> {
        self.open(Nonce::for_path(path_id, &self.iv, pn), header, payload)
    }

    fn tag_len(&self) -> usize {
        TAG_LEN
    }

    // RFC 9001 §B.1, as ring's AES-128-GCM key states them.
    fn confidentiality_limit(&self) -> u64 {
        1 << 23
    }

    fn integrity_limit(&self) -> u64 {
        1 << 52
    }
}

pub struct HeaderProtectionKey(Mutex<Aes>);

impl HeaderProtectionKey {
    fn xor_in_place(&self, sample: &[u8], first: &mut u8, pn: &mut [u8], masked: bool) -> Result<(), Error> {
        let sample: &[u8; 16] = sample
            .get(..16)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| Error::General("sample of invalid length".into()))?;
        let mut mask = [0u8; 16];
        {
            let mut aes = self.0.lock().map_err(|_| Error::EncryptError)?;
            let rc = unsafe {
                sys::esp_aes_crypt_ecb(&mut *aes.0, MBEDTLS_AES_ENCRYPT, sample.as_ptr(), mask.as_mut_ptr())
            };
            if rc != 0 {
                return Err(Error::EncryptError);
            }
        }
        let (first_mask, pn_mask) = mask.split_first().unwrap();
        if pn.len() > 4 {
            return Err(Error::General("packet number too long".into()));
        }
        // RFC 9001 §5.4.1: four bits of a long header's first byte, five of a short one's.
        let bits = if *first & 0x80 == 0x80 { 0x0f } else { 0x1f };
        let first_plain = if masked { *first ^ (first_mask & bits) } else { *first };
        let pn_len = (first_plain & 0x03) as usize + 1;
        *first ^= first_mask & bits;
        for (dst, m) in pn.iter_mut().zip(pn_mask).take(pn_len) {
            *dst ^= m;
        }
        Ok(())
    }
}

impl quic::HeaderProtectionKey for HeaderProtectionKey {
    fn encrypt_in_place(&self, sample: &[u8], first: &mut u8, pn: &mut [u8]) -> Result<(), Error> {
        self.xor_in_place(sample, first, pn, false)
    }

    fn decrypt_in_place(&self, sample: &[u8], first: &mut u8, pn: &mut [u8]) -> Result<(), Error> {
        self.xor_in_place(sample, first, pn, true)
    }

    fn sample_len(&self) -> usize {
        16
    }
}

pub struct MbedAes128Gcm;

impl quic::Algorithm for MbedAes128Gcm {
    fn packet_key(&self, key: AeadKey, iv: Iv) -> Box<dyn quic::PacketKey> {
        Box::new(PacketKey { gcm: Mutex::new(Gcm::new(key.as_ref())), iv })
    }

    fn header_protection_key(&self, key: AeadKey) -> Box<dyn quic::HeaderProtectionKey> {
        let mut ctx: Box<sys::esp_aes_context> = Box::new(unsafe { std::mem::zeroed() });
        unsafe {
            sys::esp_aes_init(&mut *ctx);
            let rc = sys::esp_aes_setkey(&mut *ctx, key.as_ref().as_ptr(), 128);
            assert_eq!(rc, 0, "mbedtls_aes_setkey_enc");
        }
        Box::new(HeaderProtectionKey(Mutex::new(Aes(ctx))))
    }

    fn aead_key_len(&self) -> usize {
        16
    }
}

static MBED_AES128: MbedAes128Gcm = MbedAes128Gcm;

fn ring_aes128() -> &'static Tls13CipherSuite {
    match rustls::crypto::ring::cipher_suite::TLS13_AES_128_GCM_SHA256 {
        SupportedCipherSuite::Tls13(s) => s,
        _ => unreachable!("TLS13_AES_128_GCM_SHA256 is a TLS 1.3 suite"),
    }
}

/// ring's AES-128-GCM suite with mbedTLS packet protection.
fn hw_suite() -> &'static Tls13CipherSuite {
    let ring = ring_aes128();
    Box::leak(Box::new(Tls13CipherSuite {
        common: rustls::crypto::CipherSuiteCommon {
            suite: CipherSuite::TLS13_AES_128_GCM_SHA256,
            hash_provider: ring.common.hash_provider,
            confidentiality_limit: ring.common.confidentiality_limit,
        },
        hkdf_provider: ring.hkdf_provider,
        aead_alg: ring.aead_alg,
        quic: Some(&MBED_AES128),
    }))
}

/// QUIC Initial keys for a fixed connection id, built over `quic`: both implementations get the
/// same secrets this way, through rustls's public API.
fn initial_keys(quic: &'static dyn quic::Algorithm) -> quic::Keys {
    quic::Keys::initial(quic::Version::V1, ring_aes128(), quic, b"selftest", rustls::Side::Client)
}

/// Seal and open one packet with both implementations, and protect its header with both: they
/// must agree byte for byte, or the board would speak a QUIC nobody else does.
pub fn self_test() -> Result<(), &'static str> {
    let ring = initial_keys(ring_aes128().quic.ok_or("ring suite has no quic")?);
    let hw = initial_keys(&MBED_AES128);
    let header = b"short header bytes";
    let mut a: Vec<u8> = (0..1200u32).map(|i| i as u8).collect();
    let mut b = a.clone();
    let ta = ring.local.packet.encrypt_in_place(77, header, &mut a).map_err(|_| "ring seal")?;
    let tb = hw.local.packet.encrypt_in_place(77, header, &mut b).map_err(|_| "mbedtls seal")?;
    if a != b || ta.as_ref() != tb.as_ref() {
        return Err("ciphertexts differ");
    }
    // What we sealed must open with the PEER's view of the same direction.
    let ring_peer = quic::Keys::initial(
        quic::Version::V1,
        ring_aes128(),
        &MBED_AES128,
        b"selftest",
        rustls::Side::Server,
    );
    b.extend_from_slice(tb.as_ref());
    let plain = ring_peer
        .remote
        .packet
        .decrypt_in_place(77, header, &mut b)
        .map_err(|_| "mbedtls open")?;
    if plain.iter().enumerate().any(|(i, v)| *v != i as u8) {
        return Err("round trip differs");
    }
    let sample = [9u8; 16];
    let (mut fa, mut fb) = (0x41u8, 0x41u8);
    let (mut pa, mut pb) = ([1u8, 2, 3, 4], [1u8, 2, 3, 4]);
    ring.local.header.encrypt_in_place(&sample, &mut fa, &mut pa).map_err(|_| "ring hp")?;
    hw.local.header.encrypt_in_place(&sample, &mut fb, &mut pb).map_err(|_| "mbedtls hp")?;
    if fa != fb || pa != pb {
        return Err("header protection differs");
    }
    Ok(())
}

/// The provider for iroh's endpoint: AES-128-GCM only, in hardware when the self-test passes.
pub fn provider() -> Arc<CryptoProvider> {
    let suite = match self_test() {
        Ok(()) => {
            println!("QUIC packet protection: mbedTLS AES-128-GCM (hardware AES).");
            hw_suite()
        }
        Err(why) => {
            println!("QUIC packet protection: ring AES-128-GCM (mbedTLS self-test failed: {why}).");
            ring_aes128()
        }
    };
    let mut provider = rustls::crypto::ring::default_provider();
    provider.cipher_suites = vec![SupportedCipherSuite::Tls13(suite)];
    Arc::new(provider)
}

/// Seal throughput of the mbedTLS packet key, for the console's `bench`.
pub fn bench(len: usize) -> f64 {
    let key = initial_keys(&MBED_AES128).local.packet;
    let mut buf = vec![0u8; len];
    let rounds = (256 * 1024 / len).max(1) as u64;
    let t = std::time::Instant::now();
    for pn in 0..rounds {
        let _ = key.encrypt_in_place(pn, b"hdr", &mut buf);
    }
    (rounds as usize * len) as f64 / 1e6 / t.elapsed().as_secs_f64()
}
