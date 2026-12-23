//! What the last run died of, kept across the reset.
//!
//! A board in a friend's home reports `reset.reason = panic` and nothing else: the abort message
//! went to a serial port nobody is reading. So the two ways this firmware dies leave a record in
//! `.noinit` RAM, which a software or panic reset does not clear: the global allocator writes
//! every failed allocation (size, uptime, twelve call sites) and the panic hook writes the
//! message. The next boot prints it and puts it on `repeater.boot`. A failed allocation is not
//! always the end (`try_reserve` survives one), so the record carries its uptime; read it against
//! the reset only when the reset says `panic`.

use core::fmt::Write;
use core::mem::MaybeUninit;
use std::sync::atomic::{AtomicBool, Ordering};

use esp_idf_svc::sys;

use crate::heapprof;

const MAGIC: u32 = 0x5c_c4_a5_01;
const MSG: usize = 160;

#[repr(C)]
#[derive(Clone, Copy)]
struct Record {
    magic: u32,
    oom_size: u32,
    oom_uptime_ms: u32,
    oom_pcs: [u32; heapprof::DEPTH],
    panic_uptime_ms: u32,
    panic_len: u32,
    panic_msg: [u8; MSG],
}

#[unsafe(link_section = ".noinit.sc_crashlog")]
static mut RECORD: MaybeUninit<Record> = MaybeUninit::uninit();

/// Set at boot once the old record has been read and cleared; nothing is written before, so a
/// failure during early boot cannot overwrite the account of the previous run.
static ARMED: AtomicBool = AtomicBool::new(false);

fn uptime_ms() -> u32 {
    (unsafe { sys::esp_timer_get_time() } / 1000) as u32
}

fn record() -> *mut Record {
    core::ptr::addr_of_mut!(RECORD).cast()
}

/// Called by the global allocator when the system allocator returns null. Allocates nothing.
pub fn oom(size: usize) {
    if !ARMED.load(Ordering::Relaxed) {
        return;
    }
    let mut pcs = [0u32; heapprof::DEPTH];
    heapprof::capture(&mut pcs);
    unsafe {
        let r = record();
        (*r).oom_size = size as u32;
        (*r).oom_uptime_ms = uptime_ms();
        (*r).oom_pcs = pcs;
    }
}

/// Install the panic hook (after `take`). Formats into the record itself: no allocation.
pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if ARMED.load(Ordering::Relaxed) {
            struct Buf<'a>(&'a mut [u8; MSG], usize);
            impl Write for Buf<'_> {
                fn write_str(&mut self, s: &str) -> core::fmt::Result {
                    let n = s.len().min(MSG - self.1);
                    self.0[self.1..self.1 + n].copy_from_slice(&s.as_bytes()[..n]);
                    self.1 += n;
                    Ok(())
                }
            }
            unsafe {
                let r = record();
                let mut b = Buf(&mut (*r).panic_msg, 0);
                let _ = write!(b, "{info}");
                (*r).panic_len = b.1 as u32;
                (*r).panic_uptime_ms = uptime_ms();
            }
        }
        default(info)
    }));
}

/// Read the last run's record (if any), clear it, and arm recording for this run.
pub fn take() -> Option<String> {
    let r = unsafe { core::ptr::read_volatile(record()) };
    let last = (r.magic == MAGIC).then(|| describe(&r)).flatten();
    unsafe {
        record().write(Record {
            magic: MAGIC,
            oom_size: 0,
            oom_uptime_ms: 0,
            oom_pcs: [0; heapprof::DEPTH],
            panic_uptime_ms: 0,
            panic_len: 0,
            panic_msg: [0; MSG],
        })
    };
    ARMED.store(true, Ordering::Relaxed);
    last
}

fn describe(r: &Record) -> Option<String> {
    let mut parts = Vec::new();
    if r.panic_len > 0 {
        let n = (r.panic_len as usize).min(MSG);
        let msg = String::from_utf8_lossy(&r.panic_msg[..n]).replace('\n', " ");
        parts.push(format!("panic at {}s: {msg}", r.panic_uptime_ms / 1000));
    }
    if r.oom_size > 0 {
        let pcs: Vec<String> = r
            .oom_pcs
            .iter()
            .take_while(|&&p| p != 0)
            .map(|p| format!("{p:#x}"))
            .collect();
        parts.push(format!(
            "allocation of {} bytes failed at {}s | {}",
            r.oom_size,
            r.oom_uptime_ms / 1000,
            pcs.join(" ")
        ));
    }
    (!parts.is_empty()).then(|| parts.join("; "))
}
