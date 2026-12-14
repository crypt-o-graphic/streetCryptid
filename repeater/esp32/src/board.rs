//! Which board this image is built for, and what that board has. One Cargo feature per board
//! (`reterminal-e1002`, the default, or `t-dongle-s3-plus`); `boards/<board>/` holds its flash
//! layout and ESP-IDF settings, and `scripts/board.sh` builds and flashes with both. Each board gets
//! its own release image and update manifest (`update.rs`).
//!
//! | board                    | flash       | PSRAM      | screen                         | button   |
//! |--------------------------|-------------|------------|--------------------------------|----------|
//! | Seeed reTerminal E1002   | 32 MB quad  | 8 MB octal | 7.3" Spectra 6 e-paper 800x480 | green, 3 |
//! | LilyGO T-Dongle-S3 Plus  | 16 MB quad  | 8 MB octal | 0.96" ST7735 LCD 160x80        | BOOT, 0  |

#[cfg(all(feature = "reterminal-e1002", feature = "t-dongle-s3-plus"))]
compile_error!("pick one board feature: build with --no-default-features for the T-Dongle-S3 Plus");
#[cfg(not(any(feature = "reterminal-e1002", feature = "t-dongle-s3-plus")))]
compile_error!("pick a board feature: reterminal-e1002 or t-dongle-s3-plus");

/// The board's id: release file names, the update manifest, and the signed text (`update.rs`).
pub const BOARD: &str = if cfg!(feature = "t-dongle-s3-plus") {
    "t-dongle-s3-plus"
} else {
    "reterminal-e1002"
};

/// The board as a person knows it.
pub const NAME: &str = if cfg!(feature = "t-dongle-s3-plus") {
    "LilyGO T-Dongle-S3 Plus"
} else {
    "Seeed reTerminal E1002"
};

/// The setup button's GPIO unless `button` on the console chose another (setup.rs): the
/// reTerminal's green button on top, the dongle's only button (BOOT).
pub const SETUP_BUTTON: i32 = if cfg!(feature = "t-dongle-s3-plus") {
    0
} else {
    3
};
