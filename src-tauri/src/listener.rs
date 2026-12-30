//! Who gets the events of a run (a scan, a metadata pass). A run ends when its last listener is
//! gone (A5, A11); one that comes late first gets what the others had already.
//!
//! Pure Rust: the desktop app wraps a `Channel`, the server an event stream.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// How often a run looks whether anybody still listens.
pub const ALIVE_INTERVAL: Duration = Duration::from_millis(100);

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Listener<E> {
    sink: Box<dyn Fn(E) + Send + Sync>,
    alive: Box<dyn Fn() -> bool + Send + Sync>,
    /// Held while a latecomer gets the events so far: the live ones wait, the order stays.
    gate: Mutex<()>,
}

impl<E> Listener<E> {
    /// `alive` answers `false` once the events are not wanted any more. Both must not block.
    pub fn new(
        sink: impl Fn(E) + Send + Sync + 'static,
        alive: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            sink: Box::new(sink),
            alive: Box::new(alive),
            gate: Mutex::new(()),
        })
    }

    pub fn is_alive(&self) -> bool {
        (self.alive)()
    }

    pub fn hold(&self) -> MutexGuard<'_, ()> {
        lock(&self.gate)
    }

    /// For the one who [holds](Self::hold) the gate. A sink that panics never takes a run down.
    pub fn deliver(&self, event: E) {
        let _ = catch_unwind(AssertUnwindSafe(|| (self.sink)(event)));
    }

    pub fn send(&self, event: E) {
        let _gate = self.hold();
        self.deliver(event);
    }
}

/// So many runs at once; the others wait their turn.
pub struct Slots {
    free: Mutex<usize>,
    freed: Condvar,
}

pub struct Slot<'a>(&'a Slots);

impl Slots {
    pub fn new(n: usize) -> Self {
        Self {
            free: Mutex::new(n.max(1)),
            freed: Condvar::new(),
        }
    }

    /// Waits for a slot – `None` as soon as `stop` says so.
    pub fn take(&self, mut stop: impl FnMut() -> bool) -> Option<Slot<'_>> {
        loop {
            if stop() {
                return None;
            }
            let mut free = lock(&self.free);
            if *free == 0 {
                free = self
                    .freed
                    .wait_timeout(free, ALIVE_INTERVAL)
                    .map(|(g, _)| g)
                    .unwrap_or_else(|e| e.into_inner().0);
            }
            if *free > 0 {
                *free -= 1;
                return Some(Slot(self));
            }
        }
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *lock(&self.0.free) += 1;
        self.0.freed.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn a_panicking_sink_harms_nobody() {
        let l = Listener::new(|_: u8| panic!("bad listener"), || true);
        l.send(1);
        l.send(2);
    }

    #[test]
    fn waiting_for_a_slot_can_be_given_up() {
        let slots = Slots::new(1);
        let first = slots.take(|| false).unwrap();
        let until = Instant::now() + Duration::from_millis(20);
        assert!(slots.take(|| Instant::now() > until).is_none());
        drop(first);
        assert!(slots.take(|| false).is_some());
    }
}
