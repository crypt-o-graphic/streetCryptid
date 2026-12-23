fn main() {
    embuild::espidf::sysenv::output();
    // std's mutexes get PSRAM semaphores (src/psram_sync.rs).
    for sym in ["pthread_mutex_init", "pthread_mutex_destroy"] {
        println!("cargo:rustc-link-arg=-Wl,--wrap={sym}");
    }
}
