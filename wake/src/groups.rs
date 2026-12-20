//! Who is woken together, and when. Pure.
//!
//! A phone that is woken syncs seconds later, so whoever can see both the wakes and the syncs can
//! try to match a token to a trail. What hides a phone is the crowd woken with it, and two things
//! would undo that:
//!
//! * **Reshuffling.** Compare two rounds with different members and the overlap is all that is
//!   left; a few rounds single one phone out. So a token's place never changes: it is the leading
//!   bits of a keyed hash of the token, and a group that grows too large is SPLIT on the next bit.
//!   Splitting never mixes two groups.
//! * **Meaningful groups.** A group of people in one city, or who joined on one day, says something
//!   about its members. The keyed hash is the only input. Address, time zone, language, sign-up
//!   order and friendships are never used, and never reach this service to begin with. For the same
//!   reason there are no quiet hours: a night-time gap would be a time zone.

/// A group is split only when both halves are expected to hold at least this many phones. Below
/// twice this, everyone is woken at once.
pub const MIN_GROUP: usize = 1_000;

/// At most 2^6 = 64 groups. Past that a split buys nothing and the ticks crowd together.
pub const MAX_BITS: u32 = 6;

/// How many leading hash bits name a group when `count` tokens are registered.
pub fn bits_for(count: usize) -> u32 {
    let mut bits = 0;
    while bits < MAX_BITS && (count >> (bits + 1)) >= MIN_GROUP {
        bits += 1;
    }
    bits
}

/// A token's fixed place: the first eight bytes of a keyed hash of it.
pub fn place(key: &[u8; 32], token: &[u8]) -> u64 {
    let hash = blake3::keyed_hash(key, token);
    u64::from_be_bytes(hash.as_bytes()[..8].try_into().expect("eight bytes"))
}

/// The group `place` falls in when groups are named by `bits` bits.
pub fn group_of(place: u64, bits: u32) -> u32 {
    if bits == 0 {
        0
    } else {
        (place >> (64 - bits)) as u32
    }
}

/// One tick of the schedule: when it was due, and which group it wakes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tick {
    pub due: u64,
    pub group: u32,
    pub bits: u32,
}

/// The latest tick due at or before `now`. Every group is woken once per `period`, spread evenly,
/// on boundaries of the wall clock. Nothing else feeds it, so a restart lands on the same schedule.
pub fn latest_tick(now: u64, period: u64, bits: u32) -> Tick {
    let groups = 1u64 << bits;
    let spacing = (period / groups).max(1);
    let in_period = now % period;
    // The last tick absorbs whatever the division left over.
    let index = (in_period / spacing).min(groups - 1);
    Tick {
        due: now - in_period + index * spacing,
        group: index as u32,
        bits,
    }
}

/// The background (silent) tick due at or before `now`, if this is a cycle that has one.
///
/// Background pushes ride the same clock as location pushes, half a `period` later, in one cycle
/// out of every `every`: a slower clock, because iOS rations silent pushes and stops delivering to
/// an app that is sent too many. While there is one group, half a period apart is as far from a
/// phone's location push as a wake can be put, so the app is not started while its extension is
/// publishing. Past that a phone's two tokens are placed in groups independently and the two can
/// land together, which costs a duplicate publish and nothing else. `every` of zero means none
/// are sent.
pub fn background_tick(now: u64, period: u64, every: u64, bits: u32) -> Option<Tick> {
    let shift = period / 2;
    let shifted = now.checked_sub(shift)?;
    if every == 0 || (shifted / period) % every != 0 {
        return None;
    }
    let tick = latest_tick(shifted, period, bits);
    Some(Tick {
        due: tick.due + shift,
        ..tick
    })
}

/// Whether `tick` should be sent: not already sent (`last_sent` is the `due` of the last tick
/// started), and not so late that it would land as an extra wake off the schedule.
pub fn should_send(tick: Tick, now: u64, last_sent: u64, grace: u64) -> bool {
    tick.due > last_sent && now.saturating_sub(tick.due) <= grace
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];

    #[test]
    fn a_small_fleet_is_one_group() {
        for count in [0, 1, 15, MIN_GROUP, 2 * MIN_GROUP - 1] {
            assert_eq!(bits_for(count), 0, "{count}");
        }
        assert_eq!(bits_for(2 * MIN_GROUP), 1);
        assert_eq!(bits_for(4 * MIN_GROUP), 2);
        assert_eq!(bits_for(usize::MAX), MAX_BITS);
    }

    #[test]
    fn splitting_never_mixes_two_groups() {
        for n in 0..2_000u32 {
            let place = place(&KEY, &n.to_be_bytes());
            for bits in 0..MAX_BITS {
                assert_eq!(group_of(place, bits + 1) >> 1, group_of(place, bits));
            }
        }
    }

    #[test]
    fn similar_tokens_scatter_evenly() {
        // Consecutive tokens, the worst case for anything that grouped by order or likeness.
        let mut sizes = [0usize; 8];
        for n in 0..16_000u32 {
            sizes[group_of(place(&KEY, &n.to_be_bytes()), 3) as usize] += 1;
        }
        assert!(
            sizes.iter().all(|s| (1_800..2_200).contains(s)),
            "{sizes:?}"
        );
    }

    #[test]
    fn a_place_depends_on_the_key() {
        assert_ne!(place(&KEY, b"token"), place(&[8; 32], b"token"));
    }

    #[test]
    fn each_group_is_woken_exactly_once_a_period() {
        let period = 7_200;
        for bits in 0..=MAX_BITS {
            let mut last = 0;
            let mut woken = vec![0; 1 << bits];
            for now in (period * 10)..(period * 11) {
                let tick = latest_tick(now, period, bits);
                if should_send(tick, now, last, 600) {
                    last = tick.due;
                    woken[tick.group as usize] += 1;
                }
            }
            assert!(woken.iter().all(|n| *n == 1), "bits {bits}: {woken:?}");
        }
    }

    #[test]
    fn a_restart_neither_repeats_nor_sends_late() {
        let tick = latest_tick(72_030, 7_200, 0);
        assert_eq!(tick.due, 72_000);
        assert!(should_send(tick, 72_030, 64_800, 600));
        assert!(!should_send(tick, 72_030, 72_000, 600), "already sent");
        assert!(!should_send(tick, 73_000, 64_800, 600), "too late");
    }

    #[test]
    fn a_background_tick_sits_half_a_period_from_the_location_one_every_nth_cycle() {
        let period = 7_200;
        let every = 3;
        // Over three days: each cycle with a background tick has exactly one per group.
        let mut last = 0;
        let mut sent = Vec::new();
        for now in (period * 36..period * 72).step_by(5) {
            let Some(tick) = background_tick(now, period, every, 0) else {
                continue;
            };
            if should_send(tick, now, last, 600) {
                last = tick.due;
                sent.push(tick.due);
            }
        }
        assert_eq!(sent.len(), 12, "{sent:?}");
        for due in &sent {
            assert_eq!(
                due % period,
                period / 2,
                "half a period after a location tick"
            );
        }
        for pair in sent.windows(2) {
            assert_eq!(pair[1] - pair[0], period * every);
        }
        assert_eq!(background_tick(period * 40, period, 0, 0), None, "off");
        assert_eq!(
            background_tick(10, period, 1, 0),
            None,
            "before the first one"
        );
    }

    #[test]
    fn a_background_tick_keeps_each_group_half_a_period_from_its_location_tick() {
        let period = 7_200;
        for bits in 1..=MAX_BITS {
            for now in (period * 30..period * 31).step_by(7) {
                let Some(tick) = background_tick(now, period, 1, bits) else {
                    continue;
                };
                // The same group's location tick, half a period earlier.
                let location = latest_tick(tick.due - period / 2, period, bits);
                assert_eq!(location.group, tick.group);
                assert_eq!(tick.due - location.due, period / 2);
            }
        }
    }
}
