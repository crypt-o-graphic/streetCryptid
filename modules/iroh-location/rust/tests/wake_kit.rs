//! The wake kit's rules (`src/wake_kit.rs`), between two participants with real session stores.
//!
//! The "app" is a `SessionManager` + `SeqStore` + `KitStore`; the "spender" is a second
//! `KitStore` on the same directory that never touches the other two, which is all the process it
//! stands in for can reach. A friend opens what either of them seals.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use ed25519_dalek::SigningKey;
use iroh_location::crypto;
use iroh_location::ratchet::{DEFAULT_T_LAPSE_MS, KEY_LEN, SESSION_ID_LEN};
use iroh_location::seq_store::SeqStore;
use iroh_location::session_store::SessionStore;
use iroh_location::sessions::{DropReason, Health, Role, SessionError, SessionManager};
use iroh_location::wake_kit::{
    self, Empty, KitError, KitStore, Published, Spend, WakePlan, KIT_TICKETS, KIT_TTL_MS,
};
use iroh_location::StoredFix;
use x25519_dalek::{PublicKey as XPublicKey, StaticSecret as XStaticSecret};

const HOUR: u64 = 60 * 60 * 1000;
const T0: u64 = 1_790_000_000_000;

static UNIQUE: AtomicU64 = AtomicU64::new(0);

struct Party {
    seed: [u8; 32],
    id: [u8; 32],
    dir: PathBuf,
    manager: SessionManager,
    seq: SeqStore,
}

impl Party {
    fn new(seed_byte: u8) -> Self {
        let seed = [seed_byte; 32];
        let id = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
        let dir = std::env::temp_dir().join(format!(
            "sc-wake-kit-{}-{}",
            std::process::id(),
            UNIQUE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let manager = SessionManager::new(SessionStore::open(&dir, &seed).unwrap(), id);
        let seq = SeqStore::open(&dir).unwrap();
        Self {
            seed,
            id,
            dir,
            manager,
            seq,
        }
    }

    fn kit_dir(&self) -> PathBuf {
        self.dir.join("wake-kit")
    }

    /// A kit store as the app holds it, or as the spender does: the same two files either way.
    fn kit(&self) -> KitStore {
        KitStore::new(&self.kit_dir(), &self.seed)
    }

    fn mint(&self, to: &[[u8; 32]], now: u64) -> wake_kit::MintReport {
        let peers: Vec<Vec<u8>> = to.iter().map(|p| p.to_vec()).collect();
        wake_kit::mint(
            &self.kit(),
            &self.manager,
            &self.seq,
            &self.id,
            &peers,
            WakePlan::default(),
            now,
        )
        .unwrap()
    }

    /// The app's own publish, in the order `LocationNode` does it: the `seq` first, then the kit
    /// is deleted, then the wraps are derived.
    fn publish(&self, to: &[[u8; 32]], now: u64) -> Sealed {
        let seq = self.seq.next().unwrap();
        self.kit().clear().unwrap();
        let peers: Vec<Vec<u8>> = to.iter().map(|p| p.to_vec()).collect();
        let set = self.manager.next_wraps(&peers, now).unwrap();
        assert!(!set.wraps.is_empty(), "the app could wrap for nobody");
        let bytes =
            crypto::seal_v3(&self.seed, &self.id, seq, now, 0, &payload(seq), set.wraps).unwrap();
        Sealed { seq, bytes }
    }

    /// One wake of the spender: take a ticket and seal a payload under it.
    fn wake(&self, now: u64) -> Option<Sealed> {
        let mut ticket = self.kit().spend(now).unwrap().ticket()?;
        let seq = ticket.seq;
        let bytes = ticket
            .seal(&self.seed, &self.id, now, &payload(seq))
            .unwrap();
        Some(Sealed { seq, bytes })
    }

    fn open(&self, from: &Party, sealed: &Sealed, now: u64) -> Result<(), SessionError> {
        let verified = crypto::verify_v3(&sealed.bytes).expect("signature");
        let opened = self.manager.open(&from.id, &verified, now)?;
        assert_eq!(opened.as_slice(), payload(sealed.seq).as_slice());
        Ok(())
    }
}

impl Drop for Party {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Sealed {
    seq: u64,
    bytes: Vec<u8>,
}

fn payload(seq: u64) -> Vec<u8> {
    format!("fix #{seq}").into_bytes()
}

fn pair(leader: &Party, follower: &Party, sid_byte: u8, now: u64) {
    assert_eq!(leader.manager.role(&follower.id), Role::Leader);
    let eph = XStaticSecret::from([sid_byte.wrapping_add(40); KEY_LEN]);
    leader
        .manager
        .bootstrap(
            &follower.id,
            [sid_byte; SESSION_ID_LEN],
            [sid_byte.wrapping_add(1); KEY_LEN],
            XPublicKey::from(&eph).to_bytes(),
            now,
        )
        .unwrap();
    follower
        .manager
        .bootstrap_responder(
            &leader.id,
            [sid_byte; SESSION_ID_LEN],
            [sid_byte.wrapping_add(1); KEY_LEN],
            eph,
            now,
        )
        .unwrap();
}

/// `(app, friend)`: paired, with the app the leader so it can send at once.
fn app_and_friend() -> (Party, Party) {
    let a = Party::new(0x11);
    let b = Party::new(0x22);
    let (app, friend) = if a.id < b.id { (a, b) } else { (b, a) };
    pair(&app, &friend, 1, T0);
    (app, friend)
}

#[test]
fn every_ticket_opens_in_order_and_the_app_carries_on_after_them() {
    let (app, friend) = app_and_friend();
    let before = app.seq.current();
    let report = app.mint(&[friend.id], T0);
    assert_eq!(report.tickets, KIT_TICKETS);
    assert_eq!(report.recipients, 1);
    assert!(report.dropped.is_empty());

    for index in 0..KIT_TICKETS as u64 {
        let sealed = app.wake(T0 + index * HOUR).expect("a ticket per wake");
        assert_eq!(
            sealed.seq,
            before + 1 + index,
            "tickets carry the reserved seqs"
        );
        friend
            .open(&app, &sealed, T0 + index * HOUR)
            .expect("the friend opens a ticket's envelope");
    }
    assert!(
        app.wake(T0 + 13 * HOUR).is_none(),
        "a used-up kit gives nothing"
    );

    let next = app.publish(&[friend.id], T0 + 14 * HOUR);
    assert_eq!(
        next.seq,
        before + KIT_TICKETS as u64 + 1,
        "the app's seq is past every ticket"
    );
    friend
        .open(&app, &next, T0 + 14 * HOUR)
        .expect("the friend opens the app's next envelope");
}

#[test]
fn unspent_tickets_cost_nothing_but_positions() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    // The app publishes without one ticket having been spent: twelve positions were burned.
    let sealed = app.publish(&[friend.id], T0 + HOUR);
    friend
        .open(&app, &sealed, T0 + HOUR)
        .expect("the friend steps past the burned positions");
    assert!(
        matches!(
            app.kit().spend(T0 + HOUR).unwrap(),
            Spend::Empty(Empty::NoKit)
        ),
        "a publish deletes the kit"
    );
    assert!(!app.kit().exists());
}

#[test]
fn a_ticket_is_handed_out_once_even_across_a_crash() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);

    let first = app.kit().spend(T0).unwrap().ticket().expect("first ticket");
    let first_seq = first.seq;
    // The process dies holding it: nothing was sealed, nothing was sent.
    drop(first);

    let second = app
        .wake(T0 + HOUR)
        .expect("the next wake gets the next ticket");
    assert_eq!(
        second.seq,
        first_seq + 1,
        "the lost ticket is burned, not repeated"
    );
    friend.open(&app, &second, T0 + HOUR).unwrap();
}

#[test]
fn an_unreadable_spent_file_refuses_every_spend() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    app.wake(T0).expect("first ticket");

    let path = app.kit_dir().join("spent.bin");
    let mut raw = std::fs::read(&path).unwrap();
    let last = raw.len() - 1;
    raw[last] ^= 0xff;
    std::fs::write(&path, raw).unwrap();

    assert!(
        matches!(app.kit().spend(T0 + HOUR), Err(KitError::Unreadable)),
        "starting the count over would hand the first ticket out twice"
    );
}

#[test]
fn a_stale_ticket_sent_after_the_app_published_is_refused_without_a_miss() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);

    // The spender takes a ticket, and the app publishes before the spender sends.
    let store = app.kit();
    let mut ticket = store.spend(T0 + HOUR).unwrap().ticket().expect("a ticket");
    let newer = app.publish(&[friend.id], T0 + HOUR);
    assert!(
        !store.is_current(&ticket),
        "the spender can see the kit is gone"
    );

    // It sends anyway (the window cannot be closed), and the friend has the newer one already.
    let seq = ticket.seq;
    let stale = Sealed {
        seq,
        bytes: ticket
            .seal(&app.seed, &app.id, T0 + HOUR, &payload(seq))
            .unwrap(),
    };
    friend.open(&app, &newer, T0 + HOUR).unwrap();
    for _ in 0..8 {
        assert!(
            matches!(
                friend.open(&app, &stale, T0 + HOUR),
                Err(SessionError::Replayed)
            ),
            "a ticket behind the reader's position is a replay"
        );
    }
    assert_eq!(
        friend.manager.assess(&app.id, T0 + HOUR).health,
        Health::Healthy,
        "a stale ticket must not count toward a restart"
    );
    let again = app.publish(&[friend.id], T0 + 2 * HOUR);
    friend.open(&app, &again, T0 + 2 * HOUR).unwrap();
}

#[test]
fn a_stale_ticket_that_arrives_first_is_just_an_older_envelope() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    let stale = app.wake(T0).expect("a ticket");
    let newer = app.publish(&[friend.id], T0 + HOUR);
    friend
        .open(&app, &stale, T0 + HOUR)
        .expect("older, but ahead of the reader");
    friend
        .open(&app, &newer, T0 + HOUR)
        .expect("and the newer one after it");
}

#[test]
fn a_kit_expires() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    // Keep the friend from lapsing, so expiry is the only thing that can refuse the spend.
    app.manager.set_t_lapse_ms(10 * KIT_TTL_MS);
    app.mint(&[friend.id], T0);
    assert!(app
        .kit()
        .spend(T0 + KIT_TTL_MS - 1)
        .unwrap()
        .ticket()
        .is_some());
    assert!(matches!(
        app.kit().spend(T0 + KIT_TTL_MS).unwrap(),
        Spend::Empty(Empty::Expired)
    ));
}

#[test]
fn a_recipient_who_lapses_before_the_spend_is_left_out() {
    let (app, friend) = app_and_friend();
    // The friend last moved the ratchet at T0; the kit is minted twelve hours later, so it
    // outlives the friend's lapse by twelve hours.
    let minted = T0 + 12 * HOUR;
    app.mint(&[friend.id], minted);

    let live = app
        .kit()
        .spend(T0 + DEFAULT_T_LAPSE_MS - 1)
        .unwrap()
        .ticket();
    assert_eq!(live.expect("not lapsed yet").recipients(), 1);
    assert!(
        matches!(
            app.kit().spend(T0 + DEFAULT_T_LAPSE_MS).unwrap(),
            Spend::Empty(Empty::AllLapsed)
        ),
        "next_wraps would refuse this recipient now, so the ticket must too"
    );
}

#[test]
fn a_recipient_with_no_session_is_left_out_and_nobody_means_no_kit() {
    let (app, friend) = app_and_friend();
    let stranger = [0x77u8; 32];

    let report = app.mint(&[friend.id, stranger], T0);
    assert_eq!(report.recipients, 1);
    assert_eq!(
        report.dropped,
        vec![(stranger.to_vec(), DropReason::NoSession)]
    );
    assert_eq!(
        app.kit()
            .spend(T0)
            .unwrap()
            .ticket()
            .expect("a ticket")
            .recipients(),
        1
    );

    let before = app.seq.current();
    let report = app.mint(&[stranger], T0);
    assert_eq!(report.tickets, 0);
    assert!(
        !app.kit().exists(),
        "the old kit is gone and no new one was written"
    );
    assert_eq!(
        app.seq.current(),
        before,
        "no seq is reserved for a kit that was not written"
    );
}

#[test]
fn a_new_kit_starts_at_its_first_ticket_and_keeps_what_was_published() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    let spender = app.kit();
    let first = app.wake(T0).expect("a ticket");
    friend.open(&app, &first, T0).unwrap();
    let published = Published {
        seq: first.seq,
        fix: StoredFix {
            lat: 35.0,
            lon: 135.7,
            accuracy_m: 8.0,
            heading_deg: 0.0,
            ts: T0,
        },
        state: None,
        fresh: true,
    };
    spender.record_published(published.clone()).unwrap();
    app.wake(T0 + HOUR).expect("a second ticket");

    // The app runs, publishes, and mints again.
    let own = app.publish(&[friend.id], T0 + 2 * HOUR);
    friend.open(&app, &own, T0 + 2 * HOUR).unwrap();
    app.mint(&[friend.id], T0 + 2 * HOUR);

    let next = app.wake(T0 + 3 * HOUR).expect("the new kit's first ticket");
    assert_eq!(next.seq, own.seq + 1);
    friend.open(&app, &next, T0 + 3 * HOUR).unwrap();
    assert_eq!(
        app.kit().published().unwrap(),
        vec![published],
        "the app can still read what went out from the old kit"
    );
}

#[test]
fn a_kit_does_not_open_under_another_identity() {
    let (app, friend) = app_and_friend();
    app.mint(&[friend.id], T0);
    let other = KitStore::new(&app.kit_dir(), &[0x99; 32]);
    assert!(matches!(other.spend(T0), Err(KitError::Unreadable)));
}
