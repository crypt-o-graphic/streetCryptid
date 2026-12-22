//! A map from a small ordered key to a value, as a sorted `Vec` (streetCryptid modification; see
//! NOTICE). It stands in for `BTreeMap<PathId, _>` in the per-connection path tables: a connection
//! almost always has one path, and a B-tree leaf allocates room for eleven entries whatever it
//! holds — ~12.7 KiB for `PathState` and ~5.4 KiB per packet space on a 64-bit host, measured with
//! dhat, which was the largest per-connection cost on the ESP32 repeater. Lookups are a binary
//! search over a handful of entries. Only the parts of `BTreeMap`'s API the connection uses.

// The rest of BTreeMap's surface is here for the equivalence test.
#![cfg_attr(not(test), allow(dead_code))]

use alloc::vec::Vec;
use std::fmt;

#[derive(Clone)]
pub(crate) struct VecMap<K, V> {
    entries: Vec<(K, V)>,
}

impl<K, V> Default for VecMap<K, V> {
    fn default() -> Self {
        Self { entries: Vec::new() }
    }
}

impl<K: fmt::Debug, V: fmt::Debug> fmt::Debug for VecMap<K, V> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map().entries(self.entries.iter().map(|(k, v)| (k, v))).finish()
    }
}

impl<K: Ord + Copy, V> VecMap<K, V> {
    fn find(&self, key: &K) -> Result<usize, usize> {
        self.entries.binary_search_by(|(k, _)| k.cmp(key))
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(crate) fn get(&self, key: &K) -> Option<&V> {
        self.find(key).ok().map(|i| &self.entries[i].1)
    }

    pub(crate) fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        self.find(key).ok().map(move |i| &mut self.entries[i].1)
    }

    pub(crate) fn contains_key(&self, key: &K) -> bool {
        self.find(key).is_ok()
    }

    pub(crate) fn insert(&mut self, key: K, value: V) -> Option<V> {
        match self.find(&key) {
            Ok(i) => Some(std::mem::replace(&mut self.entries[i].1, value)),
            Err(i) => {
                self.entries.insert(i, (key, value));
                None
            }
        }
    }

    pub(crate) fn remove(&mut self, key: &K) -> Option<V> {
        let i = self.find(key).ok()?;
        let (_, v) = self.entries.remove(i);
        if self.entries.capacity() > 4 * self.entries.len().max(1) {
            self.entries.shrink_to_fit();
        }
        Some(v)
    }

    pub(crate) fn keys(&self) -> impl DoubleEndedIterator<Item = &K> + ExactSizeIterator + Clone {
        self.entries.iter().map(|(k, _)| k)
    }

    pub(crate) fn values(&self) -> impl DoubleEndedIterator<Item = &V> + ExactSizeIterator + Clone {
        self.entries.iter().map(|(_, v)| v)
    }

    pub(crate) fn values_mut(&mut self) -> impl DoubleEndedIterator<Item = &mut V> + ExactSizeIterator {
        self.entries.iter_mut().map(|(_, v)| v)
    }

    pub(crate) fn iter(&self) -> Iter<'_, K, V> {
        Iter(self.entries.iter())
    }

    pub(crate) fn iter_mut(&mut self) -> impl DoubleEndedIterator<Item = (&K, &mut V)> + ExactSizeIterator {
        self.entries.iter_mut().map(|(k, v)| (&*k, v))
    }

    pub(crate) fn first_key_value(&self) -> Option<(&K, &V)> {
        self.entries.first().map(|(k, v)| (k, v))
    }

    pub(crate) fn last_key_value(&self) -> Option<(&K, &V)> {
        self.entries.last().map(|(k, v)| (k, v))
    }

    pub(crate) fn first_entry(&mut self) -> Option<OccupiedEntry<'_, K, V>> {
        (!self.entries.is_empty()).then_some(OccupiedEntry { map: self, index: 0 })
    }

    pub(crate) fn entry(&mut self, key: K) -> Entry<'_, K, V> {
        match self.find(&key) {
            Ok(index) => Entry::Occupied(OccupiedEntry { map: self, index }),
            Err(index) => Entry::Vacant(VacantEntry { map: self, key, index }),
        }
    }

    pub(crate) fn retain(&mut self, mut f: impl FnMut(&K, &mut V) -> bool) {
        self.entries.retain_mut(|(k, v)| f(k, v));
    }

    pub(crate) fn range(&self, range: impl std::ops::RangeBounds<K>) -> Iter<'_, K, V> {
        use std::ops::Bound;
        let start = match range.start_bound() {
            Bound::Included(k) => self.find(k).unwrap_or_else(|i| i),
            Bound::Excluded(k) => self.find(k).map(|i| i + 1).unwrap_or_else(|i| i),
            Bound::Unbounded => 0,
        };
        let end = match range.end_bound() {
            Bound::Included(k) => self.find(k).map(|i| i + 1).unwrap_or_else(|i| i),
            Bound::Excluded(k) => self.find(k).unwrap_or_else(|i| i),
            Bound::Unbounded => self.entries.len(),
        };
        Iter(self.entries[start..end.max(start)].iter())
    }
}

impl<K: Ord + Copy, V> FromIterator<(K, V)> for VecMap<K, V> {
    fn from_iter<I: IntoIterator<Item = (K, V)>>(iter: I) -> Self {
        let mut map = Self::default();
        for (k, v) in iter {
            map.insert(k, v);
        }
        map
    }
}

impl<K: Ord + Copy, V, const N: usize> From<[(K, V); N]> for VecMap<K, V> {
    fn from(items: [(K, V); N]) -> Self {
        items.into_iter().collect()
    }
}

#[derive(Clone)]
pub(crate) struct Iter<'a, K, V>(std::slice::Iter<'a, (K, V)>);

impl<'a, K, V> Iterator for Iter<'a, K, V> {
    type Item = (&'a K, &'a V);
    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(k, v)| (k, v))
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<K, V> DoubleEndedIterator for Iter<'_, K, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(k, v)| (k, v))
    }
}

impl<K, V> ExactSizeIterator for Iter<'_, K, V> {}

impl<'a, K: Ord + Copy, V> IntoIterator for &'a VecMap<K, V> {
    type Item = (&'a K, &'a V);
    type IntoIter = Iter<'a, K, V>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

pub(crate) enum Entry<'a, K, V> {
    Vacant(VacantEntry<'a, K, V>),
    Occupied(OccupiedEntry<'a, K, V>),
}

impl<'a, K: Ord + Copy, V> Entry<'a, K, V> {
    pub(crate) fn or_insert_with(self, f: impl FnOnce() -> V) -> &'a mut V {
        match self {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => e.insert(f()),
        }
    }

    pub(crate) fn or_insert(self, v: V) -> &'a mut V {
        self.or_insert_with(|| v)
    }
}

pub(crate) struct VacantEntry<'a, K, V> {
    map: &'a mut VecMap<K, V>,
    key: K,
    index: usize,
}

impl<'a, K, V> VacantEntry<'a, K, V> {
    pub(crate) fn key(&self) -> &K {
        &self.key
    }

    pub(crate) fn insert(self, value: V) -> &'a mut V {
        self.map.entries.insert(self.index, (self.key, value));
        &mut self.map.entries[self.index].1
    }
}

pub(crate) struct OccupiedEntry<'a, K, V> {
    map: &'a mut VecMap<K, V>,
    index: usize,
}

impl<'a, K, V> OccupiedEntry<'a, K, V> {
    pub(crate) fn key(&self) -> &K {
        &self.map.entries[self.index].0
    }

    pub(crate) fn get(&self) -> &V {
        &self.map.entries[self.index].1
    }

    pub(crate) fn get_mut(&mut self) -> &mut V {
        &mut self.map.entries[self.index].1
    }

    pub(crate) fn into_mut(self) -> &'a mut V {
        &mut self.map.entries[self.index].1
    }

    pub(crate) fn insert(&mut self, value: V) -> V {
        std::mem::replace(&mut self.map.entries[self.index].1, value)
    }

    pub(crate) fn remove(self) -> V {
        self.map.entries.remove(self.index).1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::collections::BTreeMap;
    use alloc::vec::Vec;

    /// Every operation the connection uses, against `BTreeMap` as the reference.
    #[test]
    fn matches_btreemap() {
        let mut seed = 0x2545_F491_4F6C_DD1Du64;
        let mut rnd = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut a: VecMap<u32, u64> = VecMap::default();
        let mut b: BTreeMap<u32, u64> = BTreeMap::new();
        for _ in 0..20_000 {
            let k = (rnd() % 24) as u32;
            let v = rnd();
            match rnd() % 7 {
                0 | 1 => assert_eq!(a.insert(k, v), b.insert(k, v)),
                2 => assert_eq!(a.remove(&k), b.remove(&k)),
                3 => {
                    *a.entry(k).or_insert(v) += 1;
                    *b.entry(k).or_insert(v) += 1;
                }
                4 => {
                    let fa = a.first_entry().map(|e| (*e.key(), *e.get()));
                    let fb = b.first_entry().map(|e| (*e.key(), *e.get()));
                    assert_eq!(fa, fb);
                }
                5 => {
                    let lo = (rnd() % 24) as u32;
                    let ra: Vec<_> = a.range(lo..).map(|(k, v)| (*k, *v)).collect();
                    let rb: Vec<_> = b.range(lo..).map(|(k, v)| (*k, *v)).collect();
                    assert_eq!(ra, rb);
                }
                _ => {
                    for v in a.values_mut() {
                        *v = v.wrapping_add(1);
                    }
                    for v in b.values_mut() {
                        *v = v.wrapping_add(1);
                    }
                }
            }
            assert_eq!(a.get(&k), b.get(&k));
            assert_eq!(a.len(), b.len());
            assert!(a.iter().map(|(k, v)| (*k, *v)).eq(b.iter().map(|(k, v)| (*k, *v))));
        }
    }
}
