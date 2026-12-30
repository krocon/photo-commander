//! The event streams of the desktop window (A5). `invoke()` cannot be given up, so the frontend
//! numbers its streams and ends one with `cancel_stream(streamId)`. That only says "I do not
//! listen any more": the scan behind it goes on while somebody else does.

use crate::listener::lock;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Commands run side by side: a cancel may overtake its command by this much.
const EARLY: Duration = Duration::from_secs(10);
/// Numbers remembered at most.
const REMEMBERED: usize = 256;

#[derive(Default)]
struct State {
    active: HashMap<u32, Arc<AtomicBool>>,
    /// Cancelled before their command arrived.
    early: VecDeque<(u32, Instant)>,
    /// Over; the frontend cancels them all the same when the user moves on.
    ended: VecDeque<u32>,
}

#[derive(Default)]
pub struct Streams {
    state: Mutex<State>,
}

/// Whether the window still listens to one stream.
#[derive(Clone)]
pub struct Alive(Arc<AtomicBool>);

impl Alive {
    pub fn is_alive(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl Streams {
    /// A command with events starts. A number used again comes from a reloaded page: nobody
    /// listens to the old stream any more.
    pub fn begin(&self, id: u32) -> Alive {
        let mut state = lock(&self.state);
        state.ended.retain(|e| *e != id);
        let cancelled = state
            .early
            .iter()
            .any(|(e, at)| *e == id && at.elapsed() < EARLY);
        state.early.retain(|(e, _)| *e != id);
        let alive = Arc::new(AtomicBool::new(!cancelled));
        if let Some(old) = state.active.insert(id, alive.clone()) {
            old.store(false, Ordering::Relaxed);
        }
        Alive(alive)
    }

    /// The window does not listen any more.
    pub fn cancel(&self, id: u32) {
        let mut state = lock(&self.state);
        if let Some(alive) = state.active.remove(&id) {
            alive.store(false, Ordering::Relaxed);
        } else if let Some(i) = state.ended.iter().position(|e| *e == id) {
            state.ended.remove(i);
        } else {
            state.early.push_back((id, Instant::now()));
            if state.early.len() > REMEMBERED {
                state.early.pop_front();
            }
        }
    }

    /// The last event of `stream` was sent (or its command failed).
    pub fn end(&self, id: u32, stream: &Alive) {
        let mut state = lock(&self.state);
        // not the one of a reloaded page that has the same number
        if state
            .active
            .get(&id)
            .is_some_and(|a| Arc::ptr_eq(a, &stream.0))
        {
            state.active.remove(&id);
            state.ended.push_back(id);
            if state.ended.len() > REMEMBERED {
                state.ended.pop_front();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancel_ends_only_its_stream() {
        let s = Streams::default();
        let (a, b) = (s.begin(1), s.begin(2));
        s.cancel(1);
        assert!(!a.is_alive() && b.is_alive());
    }

    #[test]
    fn a_cancel_may_come_first() {
        let s = Streams::default();
        s.cancel(7);
        assert!(!s.begin(7).is_alive());
        assert!(s.begin(7).is_alive(), "once");
        for id in 0..1000 {
            s.cancel(id + 100);
        }
        assert!(lock(&s.state).early.len() <= REMEMBERED);
    }

    /// The frontend cancels streams that are over, too; after a reload it counts from 1 again.
    #[test]
    fn a_reloaded_page_uses_the_same_numbers() {
        let s = Streams::default();
        let first = s.begin(1);
        s.end(1, &first);
        s.cancel(1);
        let second = s.begin(1);
        assert!(second.is_alive());
        // reloaded in the middle of a stream
        let third = s.begin(1);
        assert!(!second.is_alive() && third.is_alive());
        s.end(1, &second);
        s.cancel(1);
        assert!(!third.is_alive(), "the end of the old one is not its end");
    }
}
