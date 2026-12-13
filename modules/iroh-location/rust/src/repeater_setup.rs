//! The phone's half of setting a repeater board up over Bluetooth LE
//! (`streetcryptid_repeater::setup`), for the platform code that owns the GATT connection.
//!
//! The platforms find the board (AccessorySetupKit / CompanionDeviceManager), connect, and move
//! bytes; everything that decides what the bytes are lives here, once, for both:
//!
//! ```text
//! let s = RepeaterSetupSession(maxChunk: mtu - 3)
//! write each of s.hello()                     → feed notifications until .ready
//! write each of s.seal(.scan)                 → feed notifications until .networks
//! ```
//!
//! [`RepeaterSetupSession::feed`] takes one notification at a time and returns a reply once a
//! whole message has arrived. No dialling, no state on disk: a session is one conversation.

use std::sync::{Arc, Mutex};

use rand::RngCore;
use streetcryptid_repeater::setup::{self, ClaimState, PhoneSession, Reassembler, Reply, Request};

use crate::LocationError;

/// What the phone can ask a board in setup.
#[derive(Debug, Clone, uniffi::Enum)]
pub enum RepeaterSetupRequest {
    /// What it is and where it stands.
    Info,
    /// The Wi-Fi networks it can see.
    Scan,
    /// Join this network (an empty password is an open one).
    Join { ssid: String, password: String },
    /// Its claim link, once its node is up.
    Claim,
    /// Finished.
    Done,
    /// Name the board (`None` clears it).
    Name { name: Option<String> },
}

/// One network a scan found.
#[derive(Debug, Clone, uniffi::Record)]
pub struct RepeaterSetupNetwork {
    pub ssid: String,
    pub rssi: i32,
    pub open: bool,
}

/// What a board answered.
#[derive(Debug, Clone, uniffi::Enum)]
pub enum RepeaterSetupReply {
    /// The keys are agreed: requests may be sent.
    Ready,
    Info {
        /// Lowercase hex.
        endpoint_id: String,
        name: Option<String>,
        firmware: String,
        /// The network it is on, if any.
        wifi: Option<String>,
        claimed: bool,
    },
    Networks {
        networks: Vec<RepeaterSetupNetwork>,
    },
    /// `address` when it joined, `error` (for a person) when it could not.
    Joined {
        address: Option<String>,
        error: Option<String>,
    },
    /// `url` once its node is up and it is unclaimed; neither while it is still starting.
    Claim {
        url: Option<String>,
        claimed: bool,
    },
    Error {
        message: String,
    },
    Bye,
    /// `name` as the board kept it (tidied; `None` cleared) when `error` is `None`.
    Named {
        name: Option<String>,
        error: Option<String>,
    },
}

struct State {
    phone: PhoneSession,
    reassembler: Reassembler,
    max_chunk: usize,
}

/// One setup conversation with one board.
#[derive(uniffi::Object)]
pub struct RepeaterSetupSession {
    state: Mutex<State>,
}

fn err(e: setup::SetupError) -> LocationError {
    LocationError::Decode(format!("repeater setup: {e}"))
}

#[uniffi::export]
impl RepeaterSetupSession {
    /// `max_chunk` is the largest write the link takes: the ATT MTU minus 3.
    #[uniffi::constructor]
    pub fn new(max_chunk: u32) -> Arc<Self> {
        let mut random = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut random);
        Arc::new(Self {
            state: Mutex::new(State {
                phone: PhoneSession::new(random),
                reassembler: Reassembler::default(),
                max_chunk: (max_chunk as usize).clamp(20, 512),
            }),
        })
    }

    /// The chunks of the first message: write them in order.
    pub fn hello(&self) -> Result<Vec<Vec<u8>>, LocationError> {
        let state = self.state.lock().expect("setup state");
        setup::chunks(&state.phone.hello(), state.max_chunk).map_err(err)
    }

    /// The chunks of one request: write them in order. Fails before [`RepeaterSetupReply::Ready`].
    pub fn seal(&self, request: RepeaterSetupRequest) -> Result<Vec<Vec<u8>>, LocationError> {
        let mut state = self.state.lock().expect("setup state");
        if !state.phone.is_ready() {
            return Err(LocationError::Decode(
                "repeater setup: not ready for requests".into(),
            ));
        }
        let request = match request {
            RepeaterSetupRequest::Info => Request::Info,
            RepeaterSetupRequest::Scan => Request::Scan,
            RepeaterSetupRequest::Join { ssid, password } => Request::Join { ssid, password },
            RepeaterSetupRequest::Claim => Request::Claim,
            RepeaterSetupRequest::Done => Request::Done,
            RepeaterSetupRequest::Name { name } => Request::Name { name },
        };
        let sealed = state.phone.seal(&request);
        setup::chunks(&sealed, state.max_chunk).map_err(err)
    }

    /// One notification from the board; a reply once a whole message has arrived.
    pub fn feed(&self, chunk: Vec<u8>) -> Result<Option<RepeaterSetupReply>, LocationError> {
        let mut state = self.state.lock().expect("setup state");
        let Some(message) = state.reassembler.push(&chunk).map_err(err)? else {
            return Ok(None);
        };
        if !state.phone.is_ready() {
            state.phone.welcome(&message).map_err(err)?;
            return Ok(Some(RepeaterSetupReply::Ready));
        }
        Ok(Some(match state.phone.open(&message).map_err(err)? {
            Reply::Info {
                endpoint_id,
                name,
                firmware,
                wifi,
                claimed,
            } => RepeaterSetupReply::Info {
                endpoint_id: crate::encode_hex(&endpoint_id),
                name,
                firmware,
                wifi,
                claimed,
            },
            Reply::Networks(list) => RepeaterSetupReply::Networks {
                networks: list
                    .into_iter()
                    .map(|n| RepeaterSetupNetwork {
                        ssid: n.ssid,
                        rssi: n.rssi as i32,
                        open: n.open,
                    })
                    .collect(),
            },
            Reply::Joined(Ok(address)) => RepeaterSetupReply::Joined {
                address: Some(address),
                error: None,
            },
            Reply::Joined(Err(error)) => RepeaterSetupReply::Joined {
                address: None,
                error: Some(error),
            },
            Reply::Claim(ClaimState::Starting) => RepeaterSetupReply::Claim {
                url: None,
                claimed: false,
            },
            Reply::Claim(ClaimState::Unclaimed { url }) => RepeaterSetupReply::Claim {
                url: Some(url),
                claimed: false,
            },
            Reply::Claim(ClaimState::Claimed) => RepeaterSetupReply::Claim {
                url: None,
                claimed: true,
            },
            Reply::Error(message) => RepeaterSetupReply::Error { message },
            Reply::Bye => RepeaterSetupReply::Bye,
            Reply::Named(Ok(name)) => RepeaterSetupReply::Named { name, error: None },
            Reply::Named(Err(error)) => RepeaterSetupReply::Named {
                name: None,
                error: Some(error),
            },
        }))
    }
}

/// The GATT service and characteristics a board in setup offers, for the platform code (and
/// the accessory picker's filter).
#[derive(Debug, Clone, uniffi::Record)]
pub struct RepeaterSetupGatt {
    pub service: String,
    /// The phone writes this (with response).
    pub rx: String,
    /// The board notifies this.
    pub tx: String,
}

#[uniffi::export]
pub fn repeater_setup_gatt() -> RepeaterSetupGatt {
    RepeaterSetupGatt {
        service: setup::SERVICE_UUID.into(),
        rx: setup::RX_UUID.into(),
        tx: setup::TX_UUID.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use streetcryptid_repeater::setup::BoardSession;

    /// The whole conversation against the board's half, chunked at a small MTU.
    #[test]
    fn a_session_talks_to_a_board() {
        let session = RepeaterSetupSession::new(20);
        let mut board_in = Reassembler::default();
        let mut hello = None;
        for chunk in session.hello().unwrap() {
            hello = board_in.push(&chunk).unwrap().or(hello);
        }
        let (mut board, welcome) = BoardSession::accept(&hello.unwrap(), [3; 32]).unwrap();
        assert!(
            session.seal(RepeaterSetupRequest::Info).is_err(),
            "not before the welcome"
        );
        let mut reply = None;
        for chunk in setup::chunks(&welcome, 20).unwrap() {
            reply = session.feed(chunk).unwrap().or(reply);
        }
        assert!(matches!(reply, Some(RepeaterSetupReply::Ready)));

        let mut request = None;
        for chunk in session
            .seal(RepeaterSetupRequest::Join {
                ssid: "home".into(),
                password: "pw".into(),
            })
            .unwrap()
        {
            request = board_in.push(&chunk).unwrap().or(request);
        }
        assert_eq!(
            board.open(&request.unwrap()).unwrap(),
            Request::Join {
                ssid: "home".into(),
                password: "pw".into()
            }
        );
        let sealed = board.seal(&Reply::Claim(ClaimState::Unclaimed { url: "u".into() }));
        let mut reply = None;
        for chunk in setup::chunks(&sealed, 20).unwrap() {
            reply = session.feed(chunk).unwrap().or(reply);
        }
        assert!(matches!(
            reply,
            Some(RepeaterSetupReply::Claim { url: Some(ref u), claimed: false }) if u == "u"
        ));
    }
}
