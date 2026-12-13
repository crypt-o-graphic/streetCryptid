//! pthread mutexes whose FreeRTOS semaphore lives in PSRAM.
//!
//! Every `std::sync::Mutex` on ESP-IDF is a pthread mutex, and ESP-IDF's `pthread_mutex_init`
//! creates its semaphore with `xSemaphoreCreateMutex`, which FreeRTOS allocates from INTERNAL RAM
//! whatever malloc prefers (`heap_idf.c`: "users ... should use the static equivalents"). iroh and
//! tokio create a mutex per channel, per connection, per waiter list: hundreds of ~100-byte
//! semaphores, enough that internal RAM fell to 2 KiB under a phone's sync and a later
//! `pthread_mutex_init` panicked for want of one.
//!
//! So `build.rs` wraps `pthread_mutex_init` / `pthread_mutex_destroy` (`-Wl,--wrap`), and the
//! wrapper builds the same `esp_pthread_mutex_t` ESP-IDF would, with its semaphore created
//! statically in a PSRAM buffer. Lock and unlock are ESP-IDF's own and see no difference. Only
//! callers OUTSIDE ESP-IDF's pthread.c are wrapped (Rust's std): the lazy init of a
//! `PTHREAD_MUTEX_INITIALIZER` static inside pthread.c keeps its internal semaphore, and destroy
//! tells the two apart by where the semaphore lives.
//!
//! A PSRAM semaphore is safe for these because nothing takes a pthread mutex with the cache
//! disabled: that is IRAM code during a flash operation, and it touches no Rust lock.

use core::ffi::c_int;
use core::sync::atomic::{AtomicUsize, Ordering};

use esp_idf_svc::sys;

/// ESP-IDF's private `esp_pthread_mutex_t` (`pthread.c`); lock/unlock read it.
#[repr(C)]
struct EspPthreadMutex {
    sem: sys::SemaphoreHandle_t,
    kind: c_int,
}

const QUEUE_TYPE_MUTEX: u8 = 1;
const QUEUE_TYPE_RECURSIVE_MUTEX: u8 = 4;
const PTHREAD_MUTEX_INITIALIZER: usize = 0xFFFF_FFFF;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static FALLBACKS: AtomicUsize = AtomicUsize::new(0);

/// Mutexes alive with a PSRAM semaphore, and how many fell back to internal RAM.
pub fn stats() -> (usize, usize) {
    (
        LIVE.load(Ordering::Relaxed),
        FALLBACKS.load(Ordering::Relaxed),
    )
}

extern "C" {
    fn __real_pthread_mutex_init(
        mutex: *mut sys::pthread_mutex_t,
        attr: *const sys::pthread_mutexattr_t,
    ) -> c_int;
    fn __real_pthread_mutex_destroy(mutex: *mut sys::pthread_mutex_t) -> c_int;
}

fn in_psram(p: *const core::ffi::c_void) -> bool {
    let a = p as usize;
    a >= sys::SOC_EXTRAM_DATA_LOW as usize && a < sys::SOC_EXTRAM_DATA_HIGH as usize
}

#[no_mangle]
unsafe extern "C" fn __wrap_pthread_mutex_init(
    mutex: *mut sys::pthread_mutex_t,
    attr: *const sys::pthread_mutexattr_t,
) -> c_int {
    if mutex.is_null() {
        return sys::EINVAL as c_int;
    }
    let mut kind = sys::PTHREAD_MUTEX_NORMAL as c_int;
    if !attr.is_null() && sys::pthread_mutexattr_gettype(attr, &mut kind) != 0 {
        return sys::EINVAL as c_int;
    }
    let caps = sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT;
    let buf = sys::heap_caps_malloc(core::mem::size_of::<sys::StaticQueue_t>(), caps)
        as *mut sys::StaticQueue_t;
    let mux = sys::heap_caps_malloc(core::mem::size_of::<EspPthreadMutex>(), caps)
        as *mut EspPthreadMutex;
    if buf.is_null() || mux.is_null() {
        sys::heap_caps_free(buf.cast());
        sys::heap_caps_free(mux.cast());
        FALLBACKS.fetch_add(1, Ordering::Relaxed);
        return __real_pthread_mutex_init(mutex, attr);
    }
    let qtype = if kind == sys::PTHREAD_MUTEX_RECURSIVE as c_int {
        QUEUE_TYPE_RECURSIVE_MUTEX
    } else {
        QUEUE_TYPE_MUTEX
    };
    let sem = sys::xQueueCreateMutexStatic(qtype, buf);
    if sem.is_null() {
        sys::heap_caps_free(buf.cast());
        sys::heap_caps_free(mux.cast());
        FALLBACKS.fetch_add(1, Ordering::Relaxed);
        return __real_pthread_mutex_init(mutex, attr);
    }
    mux.write(EspPthreadMutex { sem, kind });
    *mutex = mux as usize as sys::pthread_mutex_t;
    LIVE.fetch_add(1, Ordering::Relaxed);
    0
}

#[no_mangle]
unsafe extern "C" fn __wrap_pthread_mutex_destroy(mutex: *mut sys::pthread_mutex_t) -> c_int {
    if mutex.is_null() {
        return sys::EINVAL as c_int;
    }
    let raw = *mutex as usize;
    if raw == PTHREAD_MUTEX_INITIALIZER || raw == 0 {
        return __real_pthread_mutex_destroy(mutex);
    }
    let mux = raw as *mut EspPthreadMutex;
    let sem = (*mux).sem;
    if !in_psram(sem as *const _) {
        return __real_pthread_mutex_destroy(mutex);
    }
    // ESP-IDF's busy check: take without waiting, give back, then delete.
    let recursive = (*mux).kind == sys::PTHREAD_MUTEX_RECURSIVE as c_int;
    let taken = if recursive {
        sys::xQueueTakeMutexRecursive(sem, 0)
    } else {
        sys::xQueueSemaphoreTake(sem, 0)
    };
    if taken != 1 {
        return sys::EBUSY as c_int;
    }
    if recursive {
        sys::xQueueGiveMutexRecursive(sem);
    } else {
        sys::xQueueGenericSend(sem, core::ptr::null(), 0, 0);
    }
    // A static queue is not freed by vQueueDelete; its buffer IS the handle.
    sys::vQueueDelete(sem);
    sys::heap_caps_free(sem as *mut _);
    sys::heap_caps_free(mux.cast());
    LIVE.fetch_sub(1, Ordering::Relaxed);
    0
}
