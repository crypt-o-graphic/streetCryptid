//! Setting a repeater up from the phone over Bluetooth LE: its Wi-Fi network, then its claim link.
//!
//! A board with no network (out of the box, or after its button asked for setup) advertises
//! [`SERVICE_UUID`]. The app finds it through the platform's accessory picker (AccessorySetupKit on
//! iOS, CompanionDeviceManager on Android), connects, and talks to it through two characteristics:
//! the phone writes [`RX_UUID`], the board notifies [`TX_UUID`]. Over that:
//!
//! 1. the phone sends [`Hello`] (its X25519 key), the board answers [`Welcome`] (its own); both
//!    derive one AES-128-GCM key per direction ([`PhoneSession`], [`BoardSession`]);
//! 2. everything after is a sealed [`Request`] answered by a sealed [`Reply`]: what the board is
//!    ([`Reply::Info`]), the networks it can see, joining one, and once its node is up, the same
//!    claim link its console prints ([`Reply::Claim`]). The app then claims it over iroh, exactly as
//!    if it had scanned the QR code.
//!
//! Every message is postcard, split into GATT-sized chunks by [`chunks`] and put back together by
//! [`Reassembler`]: one header byte ([`LAST`] on the final chunk), then the bytes.
//!
//! ## What the encryption is for
//! Keeping the Wi-Fi password and the claim secret from anyone LISTENING. The exchange is not
//! authenticated (a board with no screen has nothing to compare), so someone in Bluetooth range
//! during the few minutes a board is in setup could, actively, stand in the middle. A board serves
//! one setup conversation at a time, opens setup only with no network or after its button, and
//! closes it once claimed or after [`SETUP_WINDOW_SECS`]; a claimed board never hands out a claim
//! link at all. Nothing here does I/O; callers bring the randomness.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes128Gcm;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

/// The GATT service a board in setup advertises (and the one the app's accessory picker filters
/// on: `NSAccessorySetupBluetoothServices` in the iOS Info.plist names it too).
pub const SERVICE_UUID: &str = "5c0a7e1d-3c1f-4b8e-9f2a-7e5d00000001";
/// Written by the phone (write with response).
pub const RX_UUID: &str = "5c0a7e1d-3c1f-4b8e-9f2a-7e5d00000002";
/// Notified by the board.
pub const TX_UUID: &str = "5c0a7e1d-3c1f-4b8e-9f2a-7e5d00000003";
/// The name a board advertises under, followed by a space and the first four hex characters of
/// its endpoint id.
pub const ADVERTISED_NAME: &str = "streetCryptid";

/// How long a board stays in setup after it opened, unless claimed first.
pub const SETUP_WINDOW_SECS: u64 = 15 * 60;
/// The protocol's version, in [`Hello`] and [`Welcome`].
pub const VERSION: u8 = 1;
/// The largest message either side accepts, reassembled.
pub const MAX_MESSAGE: usize = 8 * 1024;
/// A chunk's header bit: this is the message's last chunk.
pub const LAST: u8 = 0x80;

const KDF_SALT: &[u8] = b"streetcryptid/repeater-setup/1";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SetupError {
    #[error("message too large")]
    TooLarge,
    #[error("malformed message")]
    Malformed,
    #[error("unsupported setup version {0}")]
    Version(u8),
    #[error("could not open a sealed message")]
    Open,
    #[error("chunk size too small")]
    ChunkSize,
}

/// The phone's first message, in the clear.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub version: u8,
    pub phone_key: [u8; 32],
}

/// The board's answer, in the clear.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Welcome {
    pub version: u8,
    pub board_key: [u8; 32],
}

/// What the phone asks, sealed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Request {
    /// What the board is and where it stands.
    Info,
    /// The Wi-Fi networks it can see now.
    Scan,
    /// Join this network, and keep it if it works. An empty password is an open network.
    Join { ssid: String, password: String },
    /// Its claim link, once its node is up.
    Claim,
    /// The phone is finished; the board may close setup if it is claimed.
    Done,
    /// Name the board (`None` clears it): the name friends' apps show, signed into its cert
    /// (`roster::repeater_name` decides what is usable). Kept across reboots.
    Name { name: Option<String> },
}

/// One network a [`Request::Scan`] found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Network {
    pub ssid: String,
    /// dBm.
    pub rssi: i8,
    /// Needs no password.
    pub open: bool,
}

/// Where the board's claim stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClaimState {
    /// Not online yet, or its node is still starting: ask again in a moment.
    Starting,
    /// The link its console would print (`wire::claim_url`).
    Unclaimed { url: String },
    /// Someone owns it already. A board never hands out a claim link once claimed.
    Claimed,
}

/// What the board answers, sealed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Reply {
    Info {
        /// Its endpoint id.
        endpoint_id: [u8; 32],
        /// The name it was given, if any.
        name: Option<String>,
        /// Its firmware's version.
        firmware: String,
        /// The network it is on now, if any.
        wifi: Option<String>,
        claimed: bool,
    },
    Networks(Vec<Network>),
    /// The outcome of a [`Request::Join`]: `Ok` names the address it got.
    Joined(Result<String, String>),
    Claim(ClaimState),
    /// The request could not be served (a reason for a person).
    Error(String),
    /// Answer to [`Request::Done`].
    Bye,
    /// The outcome of a [`Request::Name`]: `Ok` is the name as kept (tidied; `None` cleared).
    Named(Result<Option<String>, String>),
}

/// Split one message into chunks of at most `max_chunk` bytes, header included.
pub fn chunks(message: &[u8], max_chunk: usize) -> Result<Vec<Vec<u8>>, SetupError> {
    if max_chunk < 2 {
        return Err(SetupError::ChunkSize);
    }
    if message.len() > MAX_MESSAGE {
        return Err(SetupError::TooLarge);
    }
    let body = max_chunk - 1;
    let pieces: Vec<&[u8]> = if message.is_empty() {
        vec![&[]]
    } else {
        message.chunks(body).collect()
    };
    let last = pieces.len() - 1;
    Ok(pieces
        .into_iter()
        .enumerate()
        .map(|(i, piece)| {
            let mut chunk = Vec::with_capacity(piece.len() + 1);
            chunk.push(if i == last { LAST } else { 0 });
            chunk.extend_from_slice(piece);
            chunk
        })
        .collect())
}

/// Puts chunks back into messages.
#[derive(Debug, Default)]
pub struct Reassembler {
    buf: Vec<u8>,
}

impl Reassembler {
    /// Feed one chunk; a whole message comes back on its last chunk.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Option<Vec<u8>>, SetupError> {
        let (&header, body) = chunk.split_first().ok_or(SetupError::Malformed)?;
        if header & !LAST != 0 {
            self.buf.clear();
            return Err(SetupError::Malformed);
        }
        if self.buf.len() + body.len() > MAX_MESSAGE {
            self.buf.clear();
            return Err(SetupError::TooLarge);
        }
        self.buf.extend_from_slice(body);
        Ok((header & LAST != 0).then(|| std::mem::take(&mut self.buf)))
    }
}

/// One direction's AEAD with its message counter as the nonce.
struct Sealer {
    cipher: Aes128Gcm,
    counter: u64,
}

impl Sealer {
    fn new(key: [u8; 16]) -> Self {
        Self {
            cipher: Aes128Gcm::new(&key.into()),
            counter: 0,
        }
    }

    fn nonce(&self) -> [u8; 12] {
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&self.counter.to_be_bytes());
        nonce
    }

    fn seal(&mut self, plain: &[u8], aad: &[u8]) -> Vec<u8> {
        let out = self
            .cipher
            .encrypt(&self.nonce().into(), Payload { msg: plain, aad })
            .expect("AES-GCM seals any length we send");
        self.counter += 1;
        out
    }

    fn open(&mut self, sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, SetupError> {
        let out = self
            .cipher
            .decrypt(&self.nonce().into(), Payload { msg: sealed, aad })
            .map_err(|_| SetupError::Open)?;
        self.counter += 1;
        Ok(out)
    }
}

struct Keys {
    phone_to_board: Sealer,
    board_to_phone: Sealer,
}

fn derive(shared: &[u8; 32], phone_key: &[u8; 32], board_key: &[u8; 32]) -> Keys {
    let mut info = Vec::with_capacity(64);
    info.extend_from_slice(phone_key);
    info.extend_from_slice(board_key);
    let hk = Hkdf::<Sha256>::new(Some(KDF_SALT), shared);
    let mut okm = [0u8; 32];
    hk.expand(&info, &mut okm)
        .expect("32 bytes is a valid HKDF length");
    let mut a = [0u8; 16];
    let mut b = [0u8; 16];
    a.copy_from_slice(&okm[..16]);
    b.copy_from_slice(&okm[16..]);
    Keys {
        phone_to_board: Sealer::new(a),
        board_to_phone: Sealer::new(b),
    }
}

const AAD_REQUEST: &[u8] = b"request";
const AAD_REPLY: &[u8] = b"reply";

/// The phone's side of one setup conversation.
pub struct PhoneSession {
    secret: StaticSecret,
    phone_key: [u8; 32],
    keys: Option<Keys>,
}

impl PhoneSession {
    /// `random` must be 32 fresh random bytes.
    pub fn new(random: [u8; 32]) -> Self {
        let secret = StaticSecret::from(random);
        let phone_key = PublicKey::from(&secret).to_bytes();
        Self {
            secret,
            phone_key,
            keys: None,
        }
    }

    /// The first message to send.
    pub fn hello(&self) -> Vec<u8> {
        postcard::to_allocvec(&Hello {
            version: VERSION,
            phone_key: self.phone_key,
        })
        .expect("postcard encodes Hello")
    }

    /// Take the board's [`Welcome`]; after this, requests can be sealed.
    pub fn welcome(&mut self, message: &[u8]) -> Result<(), SetupError> {
        let welcome: Welcome = postcard::from_bytes(message).map_err(|_| SetupError::Malformed)?;
        if welcome.version != VERSION {
            return Err(SetupError::Version(welcome.version));
        }
        let shared = self
            .secret
            .diffie_hellman(&PublicKey::from(welcome.board_key));
        self.keys = Some(derive(
            shared.as_bytes(),
            &self.phone_key,
            &welcome.board_key,
        ));
        Ok(())
    }

    pub fn is_ready(&self) -> bool {
        self.keys.is_some()
    }

    /// Seal a request. Panics before [`welcome`](Self::welcome): check [`is_ready`](Self::is_ready).
    pub fn seal(&mut self, request: &Request) -> Vec<u8> {
        let plain = postcard::to_allocvec(request).expect("postcard encodes Request");
        self.keys
            .as_mut()
            .expect("sealed before the board's welcome")
            .phone_to_board
            .seal(&plain, AAD_REQUEST)
    }

    /// Open a reply.
    pub fn open(&mut self, message: &[u8]) -> Result<Reply, SetupError> {
        let keys = self.keys.as_mut().ok_or(SetupError::Open)?;
        let plain = keys.board_to_phone.open(message, AAD_REPLY)?;
        postcard::from_bytes(&plain).map_err(|_| SetupError::Malformed)
    }
}

/// The board's side of one setup conversation.
pub struct BoardSession {
    keys: Keys,
}

impl BoardSession {
    /// Answer a phone's [`Hello`]: the session, and the [`Welcome`] to send back. `random` must be
    /// 32 fresh random bytes.
    pub fn accept(hello: &[u8], random: [u8; 32]) -> Result<(Self, Vec<u8>), SetupError> {
        let hello: Hello = postcard::from_bytes(hello).map_err(|_| SetupError::Malformed)?;
        if hello.version != VERSION {
            return Err(SetupError::Version(hello.version));
        }
        let secret = StaticSecret::from(random);
        let board_key = PublicKey::from(&secret).to_bytes();
        let shared = secret.diffie_hellman(&PublicKey::from(hello.phone_key));
        let keys = derive(shared.as_bytes(), &hello.phone_key, &board_key);
        let welcome = postcard::to_allocvec(&Welcome {
            version: VERSION,
            board_key,
        })
        .expect("postcard encodes Welcome");
        Ok((Self { keys }, welcome))
    }

    pub fn open(&mut self, message: &[u8]) -> Result<Request, SetupError> {
        let plain = self.keys.phone_to_board.open(message, AAD_REQUEST)?;
        postcard::from_bytes(&plain).map_err(|_| SetupError::Malformed)
    }

    pub fn seal(&mut self, reply: &Reply) -> Vec<u8> {
        let plain = postcard::to_allocvec(reply).expect("postcard encodes Reply");
        self.keys.board_to_phone.seal(&plain, AAD_REPLY)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (PhoneSession, BoardSession) {
        let mut phone = PhoneSession::new([7; 32]);
        let (board, welcome) = BoardSession::accept(&phone.hello(), [9; 32]).unwrap();
        phone.welcome(&welcome).unwrap();
        (phone, board)
    }

    #[test]
    fn a_conversation_round_trips() {
        let (mut phone, mut board) = pair();
        let join = Request::Join {
            ssid: "home".into(),
            password: "hunter22".into(),
        };
        let sealed = phone.seal(&join);
        assert!(
            !sealed.windows(8).any(|w| w == b"hunter22"),
            "the password never crosses in the clear"
        );
        assert_eq!(board.open(&sealed).unwrap(), join);
        let reply = Reply::Claim(ClaimState::Unclaimed {
            url: "https://streetcrypt.id/repeater/claim#t=x&s=y".into(),
        });
        assert_eq!(phone.open(&board.seal(&reply)).unwrap(), reply);
        // And again: the counters move in step.
        assert_eq!(
            board.open(&phone.seal(&Request::Info)).unwrap(),
            Request::Info
        );
        assert_eq!(phone.open(&board.seal(&Reply::Bye)).unwrap(), Reply::Bye);
    }

    #[test]
    fn a_replayed_or_tampered_message_is_refused() {
        let (mut phone, mut board) = pair();
        let sealed = phone.seal(&Request::Scan);
        assert!(board.open(&sealed).is_ok());
        assert_eq!(board.open(&sealed), Err(SetupError::Open), "replay");
        let mut bad = phone.seal(&Request::Scan);
        bad[0] ^= 1;
        assert_eq!(board.open(&bad), Err(SetupError::Open), "tamper");
    }

    #[test]
    fn a_reply_cannot_be_reflected_as_a_request() {
        let (mut phone, mut board) = pair();
        let reply = board.seal(&Reply::Bye);
        assert_eq!(board.open(&reply), Err(SetupError::Open));
        let _ = phone;
    }

    #[test]
    fn another_version_is_refused() {
        let hello = postcard::to_allocvec(&Hello {
            version: 2,
            phone_key: [1; 32],
        })
        .unwrap();
        assert!(matches!(
            BoardSession::accept(&hello, [2; 32]),
            Err(SetupError::Version(2))
        ));
    }

    #[test]
    fn chunks_reassemble_at_any_size() {
        let message: Vec<u8> = (0..1000u32).map(|i| i as u8).collect();
        for size in [2, 20, 182, 509, 2000] {
            let mut r = Reassembler::default();
            let parts = chunks(&message, size).unwrap();
            assert!(parts.iter().all(|c| c.len() <= size));
            let mut out = None;
            for (i, part) in parts.iter().enumerate() {
                let got = r.push(part).unwrap();
                assert_eq!(got.is_some(), i == parts.len() - 1);
                out = got.or(out);
            }
            assert_eq!(out.unwrap(), message);
        }
        assert_eq!(chunks(&[], 20).unwrap(), vec![vec![LAST]]);
    }

    #[test]
    fn reassembly_is_bounded() {
        let mut r = Reassembler::default();
        let big = vec![0u8; 4097];
        assert!(r.push(&[&[0u8][..], &big].concat()).unwrap().is_none());
        assert_eq!(
            r.push(&[&[0u8][..], &big].concat()),
            Err(SetupError::TooLarge)
        );
        assert_eq!(r.push(&[0x01, 1]), Err(SetupError::Malformed));
        assert!(chunks(&vec![0; MAX_MESSAGE + 1], 100).is_err());
    }
}
