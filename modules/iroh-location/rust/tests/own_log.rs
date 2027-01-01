//! The local record of this device's own publishes — what the app's trail and exploration map are
//! drawn from once publishing happens with no JS alive. See `own_log.rs`.

use iroh_location::own_log::{visited_cell, OwnLog, MAX_ITEMS, MAX_VISITED};
use iroh_location::LocationFix;

struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("sc-own-log-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fix(ts: u64) -> LocationFix {
    LocationFix {
        lat: 47.6062,
        lon: -122.3321,
        accuracy_m: 12.0,
        heading_deg: 0.0,
        ts,
        state: Some(1),
        published_delta_s: Some(0),
        limits: None,
    }
}

#[test]
fn records_survive_a_restart_and_are_taken_once() {
    let dir = Scratch::new("restart");
    {
        let log = OwnLog::open(dir.path()).unwrap();
        log.record(7, &fix(1_000));
        log.record(8, &fix(2_000));
    }
    let log = OwnLog::open(dir.path()).unwrap();
    let taken = log.take().unwrap();
    assert_eq!(
        taken.iter().map(|p| (p.seq, p.fix.ts)).collect::<Vec<_>>(),
        vec![(7, 1_000), (8, 2_000)],
        "oldest first, with the seq that went on the wire"
    );
    assert!(log.take().unwrap().is_empty(), "taken means gone");
    drop(log);
    assert!(
        OwnLog::open(dir.path()).unwrap().take().unwrap().is_empty(),
        "durably gone"
    );
}

#[test]
fn the_bound_drops_the_oldest() {
    let dir = Scratch::new("bound");
    let log = OwnLog::open(dir.path()).unwrap();
    for i in 0..(MAX_ITEMS as u64 + 5) {
        log.record(i, &fix(i));
    }
    let taken = log.take().unwrap();
    assert_eq!(taken.len(), MAX_ITEMS);
    assert_eq!(taken[0].seq, 5);
}

#[test]
fn only_one_writer_per_directory() {
    let dir = Scratch::new("writer");
    let _first = OwnLog::open(dir.path()).unwrap();
    assert!(OwnLog::open(dir.path()).is_err());
}

fn at(lat: f64, lon: f64, accuracy_m: f64, ts: u64) -> LocationFix {
    LocationFix {
        lat,
        lon,
        accuracy_m,
        ..fix(ts)
    }
}

/// Points along a line due north from Kyoto Station, `step_m` apart.
fn walk(points: usize, step_m: f64) -> Vec<LocationFix> {
    let deg_per_m = 1.0 / 111_320.0;
    (0..points)
        .map(|i| {
            at(
                34.9858 + i as f64 * step_m * deg_per_m,
                135.7588,
                10.0,
                1_000 + i as u64 * 1_000,
            )
        })
        .collect()
}

#[test]
fn a_walk_between_publishes_keeps_one_fix_per_cell_entered() {
    let dir = Scratch::new("visited-walk");
    let log = OwnLog::open(dir.path()).unwrap();
    // 3 km at 20 m a fix: what Core Location hands a walk, of which the slot publishes a few.
    let fixes = walk(150, 20.0);
    let kept = fixes.iter().filter(|f| log.record_visited(f)).count();
    let mut cells: Vec<u64> = fixes.iter().filter_map(visited_cell).collect();
    cells.dedup();
    assert_eq!(
        kept,
        cells.len(),
        "exactly one fix per cell the walk entered"
    );
    assert!(kept >= 8, "3 km crosses many ~350 m cells, kept {kept}");

    let taken = log.take_visited().unwrap();
    assert_eq!(taken.len(), kept);
    assert!(taken.windows(2).all(|w| w[0].ts < w[1].ts), "oldest first");
    let taken_cells: Vec<u64> = taken.iter().filter_map(visited_cell).collect();
    assert_eq!(taken_cells, cells, "each is the first fix in its cell");
}

#[test]
fn standing_still_or_jittering_on_an_edge_records_nothing_more() {
    let dir = Scratch::new("visited-still");
    let log = OwnLog::open(dir.path()).unwrap();
    let a = at(34.9858, 135.7588, 10.0, 1_000);
    // Find a point in a neighbouring cell, then bounce between them as GPS does on an edge.
    let b = walk(40, 20.0)
        .into_iter()
        .find(|f| visited_cell(f) != visited_cell(&a))
        .unwrap();
    assert!(log.record_visited(&a));
    assert!(log.record_visited(&b));
    for i in 0..50 {
        let f = if i % 2 == 0 { &a } else { &b };
        assert!(!log.record_visited(f), "already recently in this cell");
    }
    assert_eq!(log.visited_pending(), 2);
    log.take_visited().unwrap();
    assert!(
        !log.record_visited(&a),
        "taking does not forget where the phone just was"
    );
}

#[test]
fn imprecise_or_invalid_fixes_name_no_cell() {
    let dir = Scratch::new("visited-accuracy");
    let log = OwnLog::open(dir.path()).unwrap();
    assert!(
        !log.record_visited(&at(34.9858, 135.7588, 150.0, 1)),
        "too coarse for a cell"
    );
    assert!(
        !log.record_visited(&at(34.9858, 135.7588, -1.0, 2)),
        "negative = invalid"
    );
    assert!(
        !log.record_visited(&at(f64::NAN, 135.7588, 5.0, 3)),
        "not a coordinate"
    );
    assert_eq!(log.visited_pending(), 0);
}

#[test]
fn visited_cells_survive_a_restart_and_are_bounded() {
    let dir = Scratch::new("visited-restart");
    {
        let log = OwnLog::open(dir.path()).unwrap();
        log.record(1, &fix(500));
        for f in walk(40, 100.0) {
            log.record_visited(&f);
        }
    }
    let log = OwnLog::open(dir.path()).unwrap();
    let pending = log.visited_pending();
    assert!(pending > 0);
    assert_eq!(
        log.take().unwrap().len(),
        1,
        "the published list is untouched"
    );
    assert_eq!(log.take_visited().unwrap().len() as u32, pending);
    drop(log);
    assert!(OwnLog::open(dir.path())
        .unwrap()
        .take_visited()
        .unwrap()
        .is_empty());

    // A very long trip with nobody opening the app keeps the newest MAX_VISITED cells.
    let log = OwnLog::open(dir.path()).unwrap();
    let far = walk(MAX_VISITED + 600, 400.0);
    let kept = far.iter().filter(|f| log.record_visited(f)).count();
    assert!(
        kept > MAX_VISITED,
        "the trip entered more cells than the bound ({kept})"
    );
    let taken = log.take_visited().unwrap();
    assert_eq!(taken.len(), MAX_VISITED);
    assert_eq!(
        taken.last().unwrap().ts,
        far.last().unwrap().ts,
        "the newest are kept"
    );
}

#[test]
fn what_another_process_published_is_taken_by_this_one() {
    let ours = Scratch::new("shared-ours");
    let theirs = Scratch::new("shared-theirs");
    let log = OwnLog::open(ours.path()).unwrap();
    assert_eq!(log.pending(), 0);

    // Another process sharing the state directory (an extension that published while the app
    // was suspended) leaves its file where ours is.
    let other = OwnLog::open(theirs.path()).unwrap();
    other.record(11, &fix(1_000));
    other.record(12, &fix(2_000));
    for file in std::fs::read_dir(theirs.path().join("own-log")).unwrap() {
        let file = file.unwrap();
        std::fs::copy(
            file.path(),
            ours.path().join("own-log").join(file.file_name()),
        )
        .unwrap();
    }

    assert_eq!(log.pending(), 2);
    let taken = log.take().unwrap();
    assert_eq!(
        taken.iter().map(|p| p.seq).collect::<Vec<_>>(),
        vec![11, 12]
    );
    assert_eq!(log.pending(), 0);
}
