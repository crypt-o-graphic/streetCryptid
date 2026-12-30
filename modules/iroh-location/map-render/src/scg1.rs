//! A reader for the SCG1 tile buffer (`iroh-location`'s `mvt.rs` writes it, and
//! `src/features/map/tiles/scg1.ts` documents it): struct-of-arrays, little-endian,
//! coordinates as f32 deltas from an f64 origin.
//!
//! Only what the raster draws is read. Names, places, points of interest and house numbers
//! are stepped over. Nothing is copied: every pool is a view of the caller's bytes, read
//! unaligned, so the buffer may sit at any address.

const MAGIC: u32 = 0x3147_4353; // "SCG1"

#[derive(Clone, Copy, Default)]
pub struct U32s<'a>(&'a [u8]);

impl<'a> U32s<'a> {
    /// A pool over little-endian bytes, for tests that build a tile by hand.
    #[cfg(test)]
    pub fn of(bytes: &'a [u8]) -> Self {
        Self(bytes)
    }
    #[inline]
    pub fn get(&self, i: usize) -> usize {
        let b = &self.0[i * 4..i * 4 + 4];
        u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize
    }
}

#[derive(Clone, Copy, Default)]
pub struct F32s<'a>(&'a [u8]);

impl<'a> F32s<'a> {
    #[cfg(test)]
    pub fn of(bytes: &'a [u8]) -> Self {
        Self(bytes)
    }
    #[inline]
    pub fn get(&self, i: usize) -> f32 {
        let b = &self.0[i * 4..i * 4 + 4];
        f32::from_le_bytes([b[0], b[1], b[2], b[3]])
    }
    /// How many points the pool holds.
    pub fn points(&self) -> usize {
        self.0.len() / 8
    }
}

/// Line features: feature `i` is points `point_off[i]..point_off[i + 1]`.
#[derive(Clone, Copy, Default)]
pub struct Lines<'a> {
    pub count: usize,
    /// One byte per feature (road class, transit mode, aeroway kind), or empty.
    pub kind: &'a [u8],
    pub point_off: U32s<'a>,
    pub coords: F32s<'a>,
}

/// Area features: feature `i` is rings `ring_off[i]..ring_off[i + 1]`, and ring `r` is points
/// `point_off[r]..point_off[r + 1]`.
#[derive(Clone, Copy, Default)]
pub struct Areas<'a> {
    pub count: usize,
    pub kind: &'a [u8],
    pub ring_off: U32s<'a>,
    pub point_off: U32s<'a>,
    pub coords: F32s<'a>,
}

#[derive(Clone, Copy, Default)]
pub struct Tile<'a> {
    pub origin_x: f64,
    pub origin_y: f64,
    pub streets: Lines<'a>,
    pub rivers: Lines<'a>,
    pub water: Areas<'a>,
    pub parks: Areas<'a>,
    pub transit: Lines<'a>,
    pub buildings: Areas<'a>,
    pub aero_areas: Areas<'a>,
    pub aero_lines: Lines<'a>,
    pub ground: Areas<'a>,
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Reader<'a> {
    fn left(&self) -> usize {
        self.b.len().saturating_sub(self.p)
    }
    fn align(&mut self) {
        self.p = (self.p + 3) & !3;
    }
    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.p.checked_add(n)?;
        let out = self.b.get(self.p..end)?;
        self.p = end;
        Some(out)
    }
    fn u32(&mut self) -> Option<usize> {
        let b = self.bytes(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    }
    fn f64(&mut self) -> Option<f64> {
        let b = self.bytes(8)?;
        Some(f64::from_le_bytes(b.try_into().ok()?))
    }
    fn words(&mut self, n: usize) -> Option<&'a [u8]> {
        self.bytes(n.checked_mul(4)?)
    }

    /// `kind`: whether a byte per feature precedes the names. `names`: whether name
    /// references follow it.
    fn lines(&mut self, kind: bool, names: bool) -> Option<Lines<'a>> {
        let count = self.u32()?;
        let total = self.u32()?;
        let kinds = if kind {
            let k = self.bytes(count)?;
            self.align();
            k
        } else {
            &[]
        };
        if names {
            self.words(count)?;
        }
        let point_off = U32s(self.words(count + 1)?);
        self.align();
        let coords = F32s(self.words(total.checked_mul(2)?)?);
        let out = Lines {
            count,
            kind: kinds,
            point_off,
            coords,
        };
        // An offset past the pool would index out of it later.
        (out.point_off.get(count) <= total).then_some(out)
    }

    fn areas(&mut self, kind: bool) -> Option<Areas<'a>> {
        let count = self.u32()?;
        let rings = self.u32()?;
        let points = self.u32()?;
        let kinds = if kind {
            let k = self.bytes(count)?;
            self.align();
            k
        } else {
            &[]
        };
        self.words(count)?; // names
        let ring_off = U32s(self.words(count + 1)?);
        let point_off = U32s(self.words(rings + 1)?);
        self.align();
        let coords = F32s(self.words(points.checked_mul(2)?)?);
        let out = Areas {
            count,
            kind: kinds,
            ring_off,
            point_off,
            coords,
        };
        (out.ring_off.get(count) <= rings && out.point_off.get(rings) <= points).then_some(out)
    }

    /// A section of `ints` i32 arrays and two f32 arrays, one entry per feature.
    fn skip_points(&mut self, ints: usize) -> Option<()> {
        let count = self.u32()?;
        self.words(count.checked_mul(ints)?)?;
        self.align();
        self.words(count.checked_mul(2)?)?;
        Some(())
    }
}

impl<'a> Tile<'a> {
    /// Read a tile. `None` when the buffer is not SCG1 or is cut short inside a section the
    /// raster needs; sections appended by later versions are optional, as they are to the
    /// TypeScript reader, and a buffer that ends before one reads as that layer being empty.
    pub fn parse(bytes: &'a [u8]) -> Option<Self> {
        let mut r = Reader { b: bytes, p: 0 };
        if r.u32()? != MAGIC as usize {
            return None;
        }
        r.align();
        let mut tile = Tile {
            origin_x: r.f64()?,
            origin_y: r.f64()?,
            ..Tile::default()
        };
        tile.streets = r.lines(true, true)?;
        tile.rivers = r.lines(false, false)?;
        tile.water = r.areas(false)?;
        tile.parks = r.areas(false)?;
        // Places, then the string table.
        r.skip_points(3)?;
        r.align();
        let strings = r.u32()?;
        for _ in 0..strings {
            let len = r.u32()?;
            r.bytes(len)?;
            r.align();
        }
        if r.left() >= 8 {
            tile.transit = r.lines(true, true)?;
        }
        if r.left() >= 8 {
            r.lines(true, true)?; // label streets
        }
        if r.left() >= 12 {
            tile.buildings = r.areas(false)?;
        }
        if r.left() >= 12 {
            tile.aero_areas = r.areas(true)?;
        }
        if r.left() >= 8 {
            tile.aero_lines = r.lines(true, false)?;
        }
        if r.left() >= 4 {
            r.skip_points(4)?; // points of interest
        }
        if r.left() >= 4 {
            r.skip_points(1)?; // house numbers
        }
        if r.left() >= 12 {
            tile.ground = r.areas(true)?;
        }
        Some(tile)
    }
}
