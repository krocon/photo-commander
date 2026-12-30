//! Two pots of memory (A17): one for all decoders, one for the files they read. Whoever needs
//! memory takes it out of the pot first and waits while there is not enough. What is larger than
//! the whole pot runs alone. Strictly in the order of asking, so a large image is not overtaken
//! for ever by small ones.
//!
//! Always the file first, then the decoder: nobody who holds a lease on decoding ever asks for
//! another one, so everyone who waits is waiting for someone who gets on.

use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};

/// Size of the pot for decoding.
pub const TOTAL: u64 = 768 << 20;
/// Size of the pot for files: one of the largest we read.
const FILES: u64 = super::decode::MAX_FILE;

/// The pot for the bytes of files, one for thumbnails, large images and metadata together.
pub fn files() -> &'static Budget {
    static POT: LazyLock<Budget> = LazyLock::new(|| Budget::new(FILES));
    &POT
}

#[derive(Default)]
struct State {
    used: u64,
    /// The number the next one to ask gets, and the number whose turn it is.
    next: u64,
    turn: u64,
}

struct Inner {
    total: u64,
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Clone)]
pub struct Budget {
    inner: Arc<Inner>,
}

/// Memory taken from the pot; given back on drop, also when the decoder panics.
pub struct Lease {
    inner: Arc<Inner>,
    bytes: u64,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Budget {
    pub fn new(total: u64) -> Self {
        Self {
            inner: Arc::new(Inner {
                total,
                state: Mutex::default(),
                changed: Condvar::new(),
            }),
        }
    }

    /// Waits until `bytes` fit. Never call this while holding a [`Lease`] of the same pot: that
    /// could wait for itself.
    pub fn take(&self, bytes: u64) -> Lease {
        let mut s = self.inner.lock();
        let mine = s.next;
        s.next += 1;
        while s.turn != mine || !(s.used == 0 || s.used.saturating_add(bytes) <= self.inner.total) {
            s = self
                .inner
                .changed
                .wait(s)
                .unwrap_or_else(|e| e.into_inner());
        }
        s.turn += 1;
        s.used = s.used.saturating_add(bytes);
        drop(s);
        // the next in line may fit as well
        self.inner.changed.notify_all();
        Lease {
            inner: self.inner.clone(),
            bytes,
        }
    }
}

impl Lease {
    /// Gives back all but `bytes`.
    pub fn shrink(&mut self, bytes: u64) {
        let back = self.bytes.saturating_sub(bytes);
        self.bytes -= back;
        let mut s = self.inner.lock();
        s.used = s.used.saturating_sub(back);
        drop(s);
        self.inner.changed.notify_all();
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut s = self.inner.lock();
        s.used = s.used.saturating_sub(self.bytes);
        drop(s);
        self.inner.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    const SOON: Duration = Duration::from_millis(60);
    const LATE: Duration = Duration::from_secs(5);

    /// Asks in a thread; the receiver gets the lease once it is granted.
    fn ask(b: &Budget, bytes: u64) -> mpsc::Receiver<Lease> {
        let waiting = b.inner.lock().next;
        let (tx, rx) = mpsc::channel();
        let b2 = b.clone();
        std::thread::spawn(move || tx.send(b2.take(bytes)));
        // in line before the next one asks
        while b.inner.lock().next == waiting {
            std::thread::yield_now();
        }
        rx
    }

    #[test]
    fn waits_until_enough_is_given_back() {
        let b = Budget::new(100);
        let a = b.take(60);
        let _small = b.take(40);
        let more = ask(&b, 50);
        assert!(more.recv_timeout(SOON).is_err(), "the pot is empty");
        drop(a);
        assert!(more.recv_timeout(LATE).is_ok());
    }

    #[test]
    fn a_too_large_one_runs_alone_and_does_not_starve() {
        let b = Budget::new(100);
        let first = b.take(10);
        let huge = ask(&b, 5000);
        let after = ask(&b, 10);
        assert!(huge.recv_timeout(SOON).is_err());
        assert!(after.recv_timeout(SOON).is_err(), "nobody overtakes");
        drop(first);
        let huge = huge.recv_timeout(LATE).unwrap();
        assert!(after.recv_timeout(SOON).is_err(), "alone");
        drop(huge);
        assert!(after.recv_timeout(LATE).is_ok());
    }

    #[test]
    fn a_panic_gives_the_memory_back() {
        let b = Budget::new(100);
        let b2 = b.clone();
        let t = std::thread::spawn(move || {
            let _lease = b2.take(100);
            std::panic::resume_unwind(Box::new("boom"));
        });
        assert!(t.join().is_err());
        assert!(ask(&b, 100).recv_timeout(LATE).is_ok());
    }
}
