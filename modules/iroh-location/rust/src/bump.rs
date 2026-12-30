//! Which nearby phone a Bump means.
//!
//! Every phone running the app advertises all the time, because friends in range sync over BLE. So
//! an advertisement says a phone is near, not that its owner wants to pair. Until 2026-12-29 the
//! search ranked every phone it heard and gave up when the strongest two were within
//! [`AMBIGUOUS_RSSI_DELTA_DB`]: that evening four phones in one room lost 7 of 19 searches to it,
//! and in 6 of the 7 the phone in the way was already a friend of the one searching.
//!
//! Each phone now says beside its key whether its Bump window is open ([`Window`]), and
//! [`candidates`] keeps the ones a Bump could mean before it compares signal strength.

use std::time::Instant;

use tokio::sync::watch;

/// 16-bit service UUIDs advertised after the key UUID, one or the other from the moment the radio
/// comes up. Neither is assigned by the Bluetooth SIG, and neither is read except beside a key
/// UUID of ours, so another product using the same number changes nothing.
pub const WINDOW_OPEN_UUID: u16 = 0xB09B;
pub const WINDOW_CLOSED_UUID: u16 = 0xB09A;

/// How much stronger the best signal must be than the next for a Bump to mean it.
const AMBIGUOUS_RSSI_DELTA_DB: i16 = 7;

/// What a phone's advertisement says about its Bump window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Window {
    /// On the pairing screen: it would answer a Hello.
    Open,
    /// Only passing by: it would refuse one.
    Closed,
    /// A build from before the window was advertised. It may be either.
    Unsaid,
}

impl Window {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Unsaid => "unsaid",
        }
    }
}

/// One phone a search heard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Heard {
    pub rssi: Option<i16>,
    pub window: Window,
    /// Already a friend of ours.
    pub friend: bool,
}

/// The phones a Bump could mean, nearest first, as indices into `heard`.
///
/// * A phone that says its window is closed never counts.
/// * A friend counts only when nobody else does, and then the app says they are one already.
/// * A phone that says it is open beats one that says nothing. Once the builds that say nothing
///   are gone, so is [`Window::Unsaid`].
pub fn candidates(heard: &[Heard]) -> Vec<usize> {
    let mut kept: Vec<usize> = (0..heard.len())
        .filter(|&i| heard[i].window != Window::Closed)
        .collect();
    prefer(&mut kept, |i| !heard[i].friend);
    prefer(&mut kept, |i| heard[i].window == Window::Open);
    kept.sort_by_key(|&i| std::cmp::Reverse(heard[i].rssi.unwrap_or(i16::MIN)));
    kept
}

/// Drop the ones that are not `wanted`, unless that would leave nobody.
fn prefer(kept: &mut Vec<usize>, wanted: impl Fn(usize) -> bool) {
    if kept.iter().any(|&i| wanted(i)) {
        kept.retain(|&i| wanted(i));
    }
}

/// Whether the two nearest of `ranked` are too close to call.
pub fn is_ambiguous(heard: &[Heard], ranked: &[usize]) -> bool {
    let [first, second, ..] = ranked else {
        return false;
    };
    match (heard[*first].rssi, heard[*second].rssi) {
        (Some(first), Some(second)) => first.saturating_sub(second) <= AMBIGUOUS_RSSI_DELTA_DB,
        _ => false,
    }
}

/// Call `say(open)` each time our own window opens or closes, starting from closed, until `say`
/// answers false (the radio is gone) or the pairing core is dropped.
///
/// `hold` is [`crate::pairing::PairCore::watch_ble_hold`]. It ends at the time it carries, so a
/// window the app never closed (a process suspended mid-Bump) stops being advertised too.
pub async fn follow_window<S: std::future::Future<Output = bool>>(
    mut hold: watch::Receiver<Option<Instant>>,
    mut say: impl FnMut(bool) -> S,
) {
    let mut said = false;
    loop {
        let until = *hold.borrow_and_update();
        let left = until
            .map(|until| until.saturating_duration_since(Instant::now()))
            .filter(|left| !left.is_zero());
        let open = left.is_some();
        if open != said {
            if !say(open).await {
                return;
            }
            said = open;
        }
        tokio::select! {
            changed = hold.changed() => if changed.is_err() {
                return;
            },
            () = tokio::time::sleep(left.unwrap_or_default()), if open => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::sync::mpsc;

    use super::Window::{Closed, Open, Unsaid};
    use super::*;

    /// Follow a window, and hand back its sender and what was said about it.
    fn following() -> (
        watch::Sender<Option<Instant>>,
        mpsc::UnboundedReceiver<bool>,
        tokio::task::JoinHandle<()>,
    ) {
        let hold = watch::Sender::new(None);
        let (tx, said) = mpsc::unbounded_channel();
        let task = tokio::spawn(follow_window(hold.subscribe(), move |open| {
            let heard = tx.send(open).is_ok();
            async move { heard }
        }));
        (hold, said, task)
    }

    fn in_a_minute() -> Option<Instant> {
        Some(Instant::now() + Duration::from_secs(60))
    }

    #[tokio::test]
    async fn the_window_is_said_once_as_it_opens_and_once_as_it_closes() {
        let (hold, mut said, task) = following();
        hold.send_replace(in_a_minute());
        assert_eq!(said.recv().await, Some(true));
        // Shaking again re-arms an open window. It is still open, so there is nothing to say.
        hold.send_replace(in_a_minute());
        tokio::task::yield_now().await;
        hold.send_replace(None);
        assert_eq!(said.recv().await, Some(false));
        drop(hold);
        task.await.unwrap();
        assert_eq!(said.recv().await, None);
    }

    #[tokio::test]
    async fn a_window_nobody_closes_stops_being_said_when_it_lapses() {
        let (hold, mut said, _task) = following();
        hold.send_replace(Some(Instant::now() + Duration::from_millis(50)));
        assert_eq!(said.recv().await, Some(true));
        assert_eq!(said.recv().await, Some(false));
    }

    #[tokio::test]
    async fn following_ends_with_the_radio() {
        let (hold, said, task) = following();
        drop(said);
        hold.send_replace(in_a_minute());
        task.await.unwrap();
    }

    fn stranger(rssi: i16, window: Window) -> Heard {
        Heard {
            rssi: Some(rssi),
            window,
            friend: false,
        }
    }

    fn friend(rssi: i16, window: Window) -> Heard {
        Heard {
            friend: true,
            ..stranger(rssi, window)
        }
    }

    /// The phone a search settles on: `Err` when it cannot tell, `Ok(None)` when nobody is there.
    fn pick(heard: &[Heard]) -> Result<Option<usize>, ()> {
        let ranked = candidates(heard);
        if is_ambiguous(heard, &ranked) {
            return Err(());
        }
        Ok(ranked.first().copied())
    }

    /// The searches that failed on 2026-12-29, with the signal strengths they recorded and the
    /// windows and friendships of that moment. Which phone had which signal was mostly not
    /// recorded, so where it was not, both ways round must work.
    #[test]
    fn the_searches_that_failed_on_2026_12_29_find_their_phone() {
        // iPhone 16 Pro Max -> iPhone Duo, beside a Pixel that was its friend and also had the
        // pairing screen open.
        assert_eq!(pick(&[stranger(-54, Open), friend(-58, Open)]), Ok(Some(0)));
        assert_eq!(pick(&[friend(-54, Open), stranger(-58, Open)]), Ok(Some(1)));
        // iPhone Duo -> Pixel 10, beside the 16 Pro Max it had just added.
        assert_eq!(
            pick(&[friend(-43, Closed), stranger(-43, Open)]),
            Ok(Some(1))
        );
        // The same pair, when the search did settle: on the friend, "already in your atlas".
        assert_eq!(
            pick(&[friend(-37, Closed), stranger(-54, Open)]),
            Ok(Some(1))
        );
        // iPhone 15 Pro, no friends yet -> Pixel 10, beside a phone that was not pairing.
        assert_eq!(
            pick(&[stranger(-48, Open), stranger(-54, Closed)]),
            Ok(Some(0))
        );
        assert_eq!(
            pick(&[stranger(-48, Closed), stranger(-54, Open)]),
            Ok(Some(1))
        );
    }

    #[test]
    fn a_phone_that_is_not_pairing_is_never_the_one() {
        assert_eq!(pick(&[stranger(-20, Closed)]), Ok(None));
        assert_eq!(
            pick(&[stranger(-20, Closed), stranger(-80, Open)]),
            Ok(Some(1))
        );
        assert_eq!(
            pick(&[stranger(-20, Closed), stranger(-80, Unsaid)]),
            Ok(Some(1))
        );
        assert_eq!(pick(&[]), Ok(None));
    }

    #[test]
    fn two_strangers_who_are_both_pairing_are_told_apart_by_distance_alone() {
        assert_eq!(pick(&[stranger(-50, Open), stranger(-57, Open)]), Err(()));
        assert_eq!(
            pick(&[stranger(-58, Open), stranger(-50, Open)]),
            Ok(Some(1))
        );
    }

    #[test]
    fn a_friend_is_named_only_when_nobody_else_could_be_meant() {
        assert_eq!(pick(&[friend(-40, Open)]), Ok(Some(0)));
        assert_eq!(
            pick(&[friend(-40, Open), stranger(-41, Unsaid)]),
            Ok(Some(1))
        );
    }

    #[test]
    fn an_older_build_is_found_when_nobody_says_they_are_pairing() {
        assert_eq!(pick(&[stranger(-40, Unsaid)]), Ok(Some(0)));
        assert_eq!(
            pick(&[stranger(-40, Unsaid), stranger(-60, Open)]),
            Ok(Some(1))
        );
        assert_eq!(
            pick(&[stranger(-40, Unsaid), stranger(-42, Unsaid)]),
            Err(())
        );
    }

    #[test]
    fn a_phone_heard_without_a_signal_strength_ranks_last() {
        let quiet = Heard {
            rssi: None,
            ..stranger(0, Open)
        };
        assert_eq!(pick(&[quiet, stranger(-90, Open)]), Ok(Some(1)));
    }
}
