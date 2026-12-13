//! A sampling heap profiler for the board: which call sites hold the PSRAM.
//!
//! The desktop's dhat cannot answer this: pointers are half the size here, the crypto and TLS
//! state differ, and a connection measured about 220 KiB on the board against ~100 KiB on a
//! desktop. So the global allocator wraps `System`: once `heapprof on` is given, about one
//! allocation per `INTERVAL` bytes allocated is sampled, its 12-frame call stack recorded
//! (ESP-IDF's own frame walker, as for a panic backtrace), and its weight (`INTERVAL`, or its size
//! if larger) charged to that stack until it is freed. `heapprof` prints the stacks holding the
//! most, as `heapprof: <KiB> <n> | <pcs>`; symbolize the pcs on the host with `addr2line -aifC`.
//!
//! Nothing here allocates: the tables are one PSRAM block taken when profiling starts, and
//! every update is inside a FreeRTOS critical section, since any task may allocate.

use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::alloc::System;

use esp_idf_svc::sys;

const INTERVAL: isize = 16 * 1024;
pub(crate) const DEPTH: usize = 12;
const SITES: usize = 1024;
const PTRS: usize = 16384; // power of two

#[repr(C)]
#[derive(Clone, Copy)]
struct Site {
    hash: u32,
    pcs: [u32; DEPTH],
    live: i64,
    count: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Ptr {
    /// 0 = empty, 1 = tombstone, otherwise the pointer.
    addr: usize,
    site: u16,
    weight: u32,
}

struct Tables {
    sites: [Site; SITES],
    ptrs: [Ptr; PTRS],
    dropped: u32,
}

static ON: AtomicBool = AtomicBool::new(false);
static mut TABLES: *mut Tables = core::ptr::null_mut();
static COUNTDOWN: AtomicIsize = AtomicIsize::new(INTERVAL);
static mut MUX: sys::portMUX_TYPE = sys::portMUX_TYPE {
    owner: 0xB33F_FFFF,
    count: 0,
};

#[repr(C)]
struct Frame {
    pc: u32,
    sp: u32,
    next_pc: u32,
    exc_frame: *const core::ffi::c_void,
}

extern "C" {
    fn esp_backtrace_get_start(pc: *mut u32, sp: *mut u32, next_pc: *mut u32);
    fn esp_backtrace_get_next_frame(frame: *mut Frame) -> bool;
}

/// Xtensa return addresses carry the window increment in their top bits (`esp_cpu_process_stack_pc`).
fn pc_of(pc: u32) -> u32 {
    let pc = if pc & 0x8000_0000 != 0 {
        (pc & 0x3fff_ffff) | 0x4000_0000
    } else {
        pc
    };
    pc.wrapping_sub(3)
}

#[inline(never)]
pub(crate) fn capture(pcs: &mut [u32; DEPTH]) {
    let mut f = Frame {
        pc: 0,
        sp: 0,
        next_pc: 0,
        exc_frame: core::ptr::null(),
    };
    unsafe { esp_backtrace_get_start(&mut f.pc, &mut f.sp, &mut f.next_pc) };
    // Skip this function, `sample` and the allocator's own frames.
    let mut skip = 3;
    let mut i = 0;
    loop {
        if skip == 0 {
            pcs[i] = pc_of(f.pc);
            i += 1;
            if i == DEPTH {
                break;
            }
        } else {
            skip -= 1;
        }
        if f.next_pc == 0 || !unsafe { esp_backtrace_get_next_frame(&mut f) } {
            break;
        }
    }
}

fn hash_ptr(p: usize) -> usize {
    (p >> 3).wrapping_mul(0x9E37_79B1) & (PTRS - 1)
}

struct Critical;
impl Critical {
    fn enter() -> Self {
        unsafe { sys::xPortEnterCriticalTimeout(core::ptr::addr_of_mut!(MUX), -1) }; // portMUX_NO_TIMEOUT
        Critical
    }
}
impl Drop for Critical {
    fn drop(&mut self) {
        unsafe { sys::vPortExitCritical(core::ptr::addr_of_mut!(MUX)) };
    }
}

#[cold]
fn sample(p: *mut u8, size: usize) {
    let mut pcs = [0u32; DEPTH];
    capture(&mut pcs);
    let hash = pcs
        .iter()
        .fold(0x811c_9dc5u32, |h, pc| (h ^ pc).wrapping_mul(0x0100_0193));
    let weight = (size as isize).max(INTERVAL) as u32;
    let _cs = Critical::enter();
    let t = unsafe { &mut *TABLES };
    let mut s = hash as usize % SITES;
    let mut found = None;
    for _ in 0..SITES {
        let site = &mut t.sites[s];
        if site.hash == hash && site.pcs == pcs {
            found = Some(s);
            break;
        }
        if site.hash == 0 && site.count == 0 && site.live == 0 {
            site.hash = hash;
            site.pcs = pcs;
            found = Some(s);
            break;
        }
        s = (s + 1) % SITES;
    }
    let Some(s) = found else {
        t.dropped += 1;
        return;
    };
    let mut i = hash_ptr(p as usize);
    for _ in 0..PTRS {
        if t.ptrs[i].addr <= 1 {
            t.ptrs[i] = Ptr {
                addr: p as usize,
                site: s as u16,
                weight,
            };
            t.sites[s].live += weight as i64;
            t.sites[s].count += 1;
            return;
        }
        i = (i + 1) & (PTRS - 1);
    }
    t.dropped += 1;
}

fn forget(p: *mut u8) {
    let _cs = Critical::enter();
    let t = unsafe { &mut *TABLES };
    let mut i = hash_ptr(p as usize);
    for _ in 0..PTRS {
        let e = t.ptrs[i];
        if e.addr == 0 {
            return;
        }
        if e.addr == p as usize {
            t.ptrs[i].addr = 1;
            let site = &mut t.sites[e.site as usize];
            site.live -= e.weight as i64;
            site.count -= 1;
            return;
        }
        i = (i + 1) & (PTRS - 1);
    }
}

#[inline]
fn maybe_sample(p: *mut u8, size: usize) {
    if COUNTDOWN.fetch_sub(size as isize, Ordering::Relaxed) - (size as isize) <= 0 {
        COUNTDOWN.store(INTERVAL, Ordering::Relaxed);
        sample(p, size);
    }
}

pub struct Sampler;

unsafe impl GlobalAlloc for Sampler {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = System.alloc(layout);
        if p.is_null() {
            crate::crashlog::oom(layout.size());
        } else if ON.load(Ordering::Relaxed) {
            maybe_sample(p, layout.size());
        }
        p
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = System.alloc_zeroed(layout);
        if p.is_null() {
            crate::crashlog::oom(layout.size());
        } else if ON.load(Ordering::Relaxed) {
            maybe_sample(p, layout.size());
        }
        p
    }

    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        if ON.load(Ordering::Relaxed) {
            forget(p);
        }
        System.dealloc(p, layout)
    }

    unsafe fn realloc(&self, p: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let on = ON.load(Ordering::Relaxed);
        if on {
            forget(p);
        }
        let q = System.realloc(p, layout, new_size);
        if q.is_null() {
            crate::crashlog::oom(new_size);
        } else if on {
            maybe_sample(q, new_size);
        }
        q
    }
}

/// Start sampling (once; it stays on until reboot, so frees of sampled blocks are seen).
pub fn start() -> bool {
    if ON.load(Ordering::Relaxed) {
        return true;
    }
    let size = core::mem::size_of::<Tables>();
    let t = unsafe { sys::heap_caps_calloc(1, size, sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT) }
        as *mut Tables;
    if t.is_null() {
        return false;
    }
    unsafe { TABLES = t };
    ON.store(true, Ordering::Release);
    println!(
        "heapprof: on, one sample per {} KiB allocated ({} KiB of tables)",
        INTERVAL / 1024,
        size / 1024
    );
    true
}

/// Print the `n` stacks holding the most sampled bytes.
pub fn dump(n: usize) {
    if !ON.load(Ordering::Relaxed) {
        println!("heapprof: off (heapprof on)");
        return;
    }
    let mut top: Vec<Site> = {
        let _cs = Critical::enter();
        let t = unsafe { &*TABLES };
        let mut v: Vec<Site> = Vec::with_capacity(0);
        // Copy out under the lock without allocating: pick the top n by repeated scans.
        let mut picked = [usize::MAX; 64];
        let n = n.min(64);
        let mut out = [t.sites[0]; 64];
        let mut got = 0;
        for k in 0..n {
            let mut best = None;
            for (i, s) in t.sites.iter().enumerate() {
                if s.live <= 0 || picked[..k].contains(&i) {
                    continue;
                }
                if best.is_none_or(|b: usize| t.sites[b].live < s.live) {
                    best = Some(i);
                }
            }
            let Some(b) = best else { break };
            picked[k] = b;
            out[k] = t.sites[b];
            got += 1;
        }
        let total: i64 = t.sites.iter().map(|s| s.live.max(0)).sum();
        let dropped = t.dropped;
        drop(_cs);
        println!(
            "heapprof: {} KiB sampled live, {} samples dropped",
            total / 1024,
            dropped
        );
        v.extend_from_slice(&out[..got]);
        v
    };
    for s in top.drain(..) {
        let pcs: Vec<String> = s
            .pcs
            .iter()
            .take_while(|p| **p != 0)
            .map(|p| format!("0x{p:08x}"))
            .collect();
        println!(
            "heapprof: {} {} | {}",
            s.live / 1024,
            s.count,
            pcs.join(" ")
        );
    }
    println!("heapprof: end");
}
