//! The relay's TLS certificate check, done once per chain instead of once per connection.
//!
//! A relay connection is a TLS handshake whose certificate chain webpki verifies from scratch:
//! two or three ECDSA signatures, P-384 for Let's Encrypt's E-series intermediates, in ring's
//! portable bignum code. On this core that was a third of the runtime's CPU under load
//! (`prof`: `verify_server_cert` → `p384_point_mul`), because a relay that drops is redialled
//! and iroh-relay starts every dial with an empty TLS session cache (`Resumption::default()`
//! in its `MaybeTlsStreamBuilder::connect`), so nothing is ever resumed.
//!
//! The same chain bytes for the same name verify the same way, so a chain that verified is
//! remembered for `TTL` and accepted again without the signature work. What stays per
//! connection is everything that proves the peer holds the key: the TLS 1.3 CertificateVerify
//! signature is checked on every handshake, by the inner verifier.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error, SignatureScheme};

/// How long a verified chain is trusted without verifying it again. Short against a
/// certificate's life, so an expiry or a revocation is noticed within the hour.
const TTL_SECS: u64 = 3600;
/// Distinct chains remembered: one per relay host, with room.
const MAX_ENTRIES: usize = 16;

/// Chains accepted from the cache, and chains verified in full, since boot.
pub static HITS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
pub static MISSES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[derive(Debug)]
pub struct CachingVerifier {
    inner: Arc<WebPkiServerVerifier>,
    verified: Mutex<HashMap<[u8; 32], u64>>,
}

impl CachingVerifier {
    pub fn new(provider: Arc<CryptoProvider>) -> std::io::Result<Self> {
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let inner = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
            .build()
            .map_err(std::io::Error::other)?;
        Ok(Self {
            inner,
            verified: Mutex::new(HashMap::new()),
        })
    }
}

fn chain_key(
    end_entity: &CertificateDer<'_>,
    intermediates: &[CertificateDer<'_>],
    name: &ServerName<'_>,
) -> [u8; 32] {
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let name = name.to_str();
    for part in std::iter::once(name.as_bytes())
        .chain(std::iter::once(end_entity.as_ref()))
        .chain(intermediates.iter().map(|c| c.as_ref()))
    {
        ctx.update(&(part.len() as u32).to_be_bytes());
        ctx.update(part);
    }
    ctx.finish()
        .as_ref()
        .try_into()
        .expect("sha256 is 32 bytes")
}

impl ServerCertVerifier for CachingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let key = chain_key(end_entity, intermediates, server_name);
        let secs = now.as_secs();
        if let Some(&until) = self.verified.lock().unwrap().get(&key) {
            if secs < until {
                HITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                return Ok(ServerCertVerified::assertion());
            }
        }
        MISSES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let verified = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        let mut cache = self.verified.lock().unwrap();
        cache.retain(|_, until| *until > secs);
        if cache.len() >= MAX_ENTRIES {
            cache.clear();
        }
        cache.insert(key, secs + TTL_SECS);
        Ok(verified)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// iroh's relay TLS config with [`CachingVerifier`].
pub fn ca_tls_config() -> iroh::tls::CaTlsConfig {
    iroh::tls::CaTlsConfig::custom_server_cert_verifier(Arc::new(|provider| {
        Ok(Arc::new(CachingVerifier::new(provider)?) as Arc<dyn ServerCertVerifier>)
    }))
}
