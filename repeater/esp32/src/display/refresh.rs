//! Which parts of the e-paper to refresh: only where the new frame differs from the one on the
//! panel, in at most a few windows, each refreshed on its own so only it flashes. A port of the
//! planner the reTerminal dashboard firmware ran on this panel (`refresh_regions.h` in
//! `unrealJune/reterminal-dashboard`). Frames are the controller's: two pixels a byte.

/// A rectangle of the panel, in pixels. `x` and `w` are multiples of 8: the controller's windows
/// are byte-aligned in x.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

impl Window {
    pub fn area(&self) -> u32 {
        u32::from(self.w) * u32::from(self.h)
    }

    fn enclosing(&self, o: &Window) -> Window {
        let x = self.x.min(o.x);
        let y = self.y.min(o.y);
        let right = (self.x + self.w).max(o.x + o.w);
        let bottom = (self.y + self.h).max(o.y + o.h);
        Window {
            x,
            y,
            w: right - x,
            h: bottom - y,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Nothing changed: no refresh at all.
    Same,
    /// Too much changed for windows to be worth it.
    Full,
    Windows(Vec<Window>),
}

/// Merge the two windows whose enclosing window costs the least extra area. Unless `required`,
/// only a merge that costs little (overlapping or adjacent windows). Whether one was merged.
fn merge(windows: &mut Vec<Window>, required: bool) -> bool {
    let mut best: Option<(i64, usize, usize)> = None;
    for a in 0..windows.len() {
        for b in a + 1..windows.len() {
            let separate = i64::from(windows[a].area() + windows[b].area());
            let cost = i64::from(windows[a].enclosing(&windows[b]).area()) - separate;
            if !required && cost > (separate / 8).max(64) {
                continue;
            }
            if best.is_none_or(|(c, _, _)| cost < c) {
                best = Some((cost, a, b));
            }
        }
    }
    let Some((_, a, b)) = best else {
        return false;
    };
    windows[a] = windows[a].enclosing(&windows[b]);
    windows.remove(b);
    true
}

/// Plan the refresh from `shown` (on the panel) to `frame`. More than `max_area` percent of the
/// screen in windows, and it is a full refresh.
pub fn plan(
    frame: &[u8],
    shown: &[u8],
    width: u16,
    height: u16,
    max_area: u32,
    max_windows: usize,
) -> Plan {
    let (width, height) = (usize::from(width), usize::from(height));
    let row_bytes = width / 2;
    if frame.len() != row_bytes * height || shown.len() != frame.len() {
        return Plan::Full;
    }
    // 8x8 pixel cells: four bytes of eight rows.
    let cols = width.div_ceil(8);
    let rows = height.div_ceil(8);
    // Per cell: the first and one past the last changed row, or none.
    let mut cells: Vec<Option<(u16, u16)>> = vec![None; cols * rows];
    for y in 0..height {
        let row = &frame[y * row_bytes..(y + 1) * row_bytes];
        let was = &shown[y * row_bytes..(y + 1) * row_bytes];
        for (x, (a, b)) in row.iter().zip(was).enumerate() {
            if a != b {
                let cell = &mut cells[(y / 8) * cols + x / 4];
                let y = y as u16;
                *cell = Some(cell.map_or((y, y + 1), |(lo, hi)| (lo.min(y), hi.max(y + 1))));
            }
        }
    }
    if cells.iter().all(Option::is_none) {
        return Plan::Same;
    }

    // Each group of touching changed cells, bounded.
    let mut seen = vec![false; cells.len()];
    let mut windows: Vec<Window> = Vec::new();
    for start in 0..cells.len() {
        if seen[start] || cells[start].is_none() {
            continue;
        }
        seen[start] = true;
        let mut pending = vec![start];
        let (mut x_lo, mut x_hi, mut y_lo, mut y_hi) = (width, 0, height as u16, 0u16);
        while let Some(cell) = pending.pop() {
            let (cx, cy) = (cell % cols, cell / cols);
            let (lo, hi) = cells[cell].expect("only changed cells are queued");
            x_lo = x_lo.min(cx * 8);
            x_hi = x_hi.max((cx * 8 + 8).min(width));
            y_lo = y_lo.min(lo);
            y_hi = y_hi.max(hi);
            for ny in cy.saturating_sub(1)..=(cy + 1).min(rows - 1) {
                for nx in cx.saturating_sub(1)..=(cx + 1).min(cols - 1) {
                    let n = ny * cols + nx;
                    if !seen[n] && cells[n].is_some() {
                        seen[n] = true;
                        pending.push(n);
                    }
                }
            }
        }
        windows.push(Window {
            x: x_lo as u16,
            y: y_lo,
            w: (x_hi - x_lo) as u16,
            h: y_hi - y_lo,
        });
        // Bound the merging work for a frame changed all over.
        if windows.len() > 32 {
            merge(&mut windows, true);
        }
    }
    while windows.len() > max_windows.max(1) {
        merge(&mut windows, true);
    }
    while merge(&mut windows, false) {}
    let area: u32 = windows.iter().map(Window::area).sum();
    if u64::from(area) * 100 > (width * height) as u64 * u64::from(max_area) {
        return Plan::Full;
    }
    Plan::Windows(windows)
}
