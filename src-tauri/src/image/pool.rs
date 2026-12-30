//! The worker threads for thumbnails and large images (A24, A25; from comic-commander-tauri
//! `cover/pool.rs`, MIT, same author).
//!
//! A **LIFO** queue: after fast scrolling the images asked for last – the visible ones – come
//! first. Equal keys are merged: a second request for an image in work waits for the same result.
//! Bounded: above `max_queue` waiting jobs the oldest are answered `Busy`. A panicking job is an
//! error for its waiters only. Every waiter is called exactly once, also when the pool goes away.
//! A job nobody waits for any more is not done (A11).

use crate::error::FsErrorCode;
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

pub type Outcome<T> = Result<T, FsErrorCode>;
pub type Job<T> = Box<dyn FnOnce() -> Outcome<T> + Send>;

pub struct Waiter<T> {
    /// Still there? Asked with the queue locked, so it must return at once.
    pub wanted: Box<dyn Fn() -> bool + Send>,
    pub reply: Box<dyn FnOnce(Outcome<T>) + Send>,
}

struct State<T> {
    stack: Vec<(String, Job<T>)>,
    /// Waiters of every key that is queued or running.
    waiters: HashMap<String, Vec<Waiter<T>>>,
    closed: bool,
}

struct Inner<T> {
    state: Mutex<State<T>>,
    ready: Condvar,
    max_queue: usize,
}

impl<T> Inner<T> {
    fn lock(&self) -> MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The threads end when the pool is dropped.
pub struct Pool<T: Clone + Send + 'static> {
    inner: Arc<Inner<T>>,
}

/// Threads for `cores` CPU cores: min(4, cores − 1), at least 1.
pub fn default_threads(cores: usize) -> usize {
    cores.saturating_sub(1).clamp(1, 4)
}

impl<T: Clone + Send + 'static> Pool<T> {
    pub fn new(name: &str, threads: usize, max_queue: usize) -> Self {
        let inner = Arc::new(Inner {
            state: Mutex::new(State {
                stack: Vec::new(),
                waiters: HashMap::new(),
                closed: false,
            }),
            ready: Condvar::new(),
            max_queue: max_queue.max(1),
        });
        for n in 0..threads.max(1) {
            let inner = inner.clone();
            std::thread::Builder::new()
                .name(format!("{name}-{n}"))
                .spawn(move || work(&inner))
                .expect("the system has no thread for the image pool");
        }
        Self { inner }
    }

    /// Queues `job` under `key` (or joins a queued or running one); `waiter` gets the outcome.
    pub fn submit(&self, key: String, job: Job<T>, waiter: Waiter<T>) {
        let dropped = {
            let mut s = self.inner.lock();
            if let Some(ws) = s.waiters.get_mut(&key) {
                ws.push(waiter);
                // asked for again: still queued → to the top, it is visible now
                if let Some(i) = s.stack.iter().position(|(k, _)| *k == key) {
                    let job = s.stack.remove(i);
                    s.stack.push(job);
                }
                return;
            }
            s.waiters.insert(key.clone(), vec![waiter]);
            s.stack.push((key, job));
            if s.stack.len() > self.inner.max_queue {
                let (old, _) = s.stack.remove(0);
                s.waiters.remove(&old).unwrap_or_default()
            } else {
                Vec::new()
            }
        };
        self.inner.ready.notify_one();
        answer(dropped, Err(FsErrorCode::Busy));
    }

    /// Jobs waiting (not running).
    #[cfg(test)]
    fn queued(&self) -> usize {
        self.inner.lock().stack.len()
    }
}

impl<T: Clone + Send + 'static> Drop for Pool<T> {
    fn drop(&mut self) {
        let left: Vec<Waiter<T>> = {
            let mut s = self.inner.lock();
            s.closed = true;
            let queued: Vec<String> = s.stack.drain(..).map(|(key, _)| key).collect();
            queued
                .iter()
                .filter_map(|key| s.waiters.remove(key))
                .flatten()
                .collect()
        };
        self.inner.ready.notify_all();
        answer(left, Err(FsErrorCode::Busy));
    }
}

/// A waiter that panics takes neither the worker nor the other waiters with it.
/// The last one gets the outcome itself, not a copy.
fn answer<T: Clone>(mut waiters: Vec<Waiter<T>>, outcome: Outcome<T>) {
    let call = |w: Waiter<T>, o| {
        let _ = catch_unwind(AssertUnwindSafe(move || (w.reply)(o)));
    };
    let last = waiters.pop();
    for w in waiters {
        call(w, outcome.clone());
    }
    if let Some(w) = last {
        call(w, outcome);
    }
}

fn work<T: Clone>(inner: &Inner<T>) {
    loop {
        let (key, job) = {
            let mut s = inner.lock();
            loop {
                if let Some((key, job)) = s.stack.pop() {
                    let wanted = |ws: &Vec<Waiter<T>>| ws.iter().any(|w| (w.wanted)());
                    if s.waiters.get(&key).is_some_and(wanted) {
                        break (key, job);
                    }
                    let gone = s.waiters.remove(&key).unwrap_or_default();
                    drop(s);
                    answer(gone, Err(FsErrorCode::Busy));
                    s = inner.lock();
                    continue;
                }
                if s.closed {
                    return;
                }
                s = inner.ready.wait(s).unwrap_or_else(|e| e.into_inner());
            }
        };
        let outcome = catch_unwind(AssertUnwindSafe(job)).unwrap_or(Err(FsErrorCode::Io));
        let waiters = inner.lock().waiters.remove(&key).unwrap_or_default();
        answer(waiters, outcome);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    type Answers = mpsc::Sender<(String, Outcome<Vec<u8>>)>;
    const LATE: Duration = Duration::from_secs(5);

    fn waiter(tx: &Answers, name: &str) -> Waiter<Vec<u8>> {
        let tx = tx.clone();
        let name = name.to_owned();
        listening(move |o| {
            let _ = tx.send((name, o));
        })
    }

    fn listening(reply: impl FnOnce(Outcome<Vec<u8>>) + Send + 'static) -> Waiter<Vec<u8>> {
        Waiter {
            wanted: Box::new(|| true),
            reply: Box::new(reply),
        }
    }

    /// Occupies a worker until the returned sender is used; returns when the job runs.
    fn block(pool: &Pool<Vec<u8>>, tx: &Answers) -> mpsc::Sender<()> {
        let (gate, closed) = mpsc::channel::<()>();
        let (started, running) = mpsc::channel::<()>();
        pool.submit(
            "block".into(),
            Box::new(move || {
                started.send(()).unwrap();
                let _ = closed.recv();
                Ok(vec![0])
            }),
            waiter(tx, "block"),
        );
        running.recv_timeout(LATE).unwrap();
        gate
    }

    #[test]
    fn lifo_merging_and_panics() {
        let pool = Pool::new("t", 1, 100);
        let (tx, rx) = mpsc::channel();
        let gate = block(&pool, &tx);
        for k in ["a", "b", "c"] {
            let k2 = k.to_owned();
            pool.submit(
                k.into(),
                Box::new(move || Ok(k2.into_bytes())),
                waiter(&tx, k),
            );
        }
        // a second request for "b" joins the queued one and moves it to the top
        pool.submit(
            "b".into(),
            Box::new(|| panic!("never runs")),
            waiter(&tx, "b2"),
        );
        pool.submit(
            "p".into(),
            Box::new(|| std::panic::resume_unwind(Box::new("boom"))),
            waiter(&tx, "p"),
        );
        assert_eq!(pool.queued(), 4);
        gate.send(()).unwrap();
        let order: Vec<_> = (0..6).map(|_| rx.recv_timeout(LATE).unwrap()).collect();
        let names: Vec<&str> = order.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["block", "p", "b", "b2", "c", "a"]);
        assert_eq!(order[1].1, Err(FsErrorCode::Io), "a panic is an error");
        assert_eq!(order[2].1.as_ref().unwrap(), b"b");
        assert_eq!(order[3].1.as_ref().unwrap(), b"b");
        // the worker lives on
        pool.submit("z".into(), Box::new(|| Ok(vec![9])), waiter(&tx, "z"));
        assert_eq!(rx.recv_timeout(LATE).unwrap().1, Ok(vec![9]));
    }

    #[test]
    fn a_panicking_waiter_harms_nobody() {
        let pool = Pool::new("t", 1, 100);
        let (tx, rx) = mpsc::channel();
        let gate = block(&pool, &tx);
        pool.submit(
            "a".into(),
            Box::new(|| Ok(vec![1])),
            listening(|_| std::panic::resume_unwind(Box::new("boom"))),
        );
        pool.submit("a".into(), Box::new(|| Ok(vec![2])), waiter(&tx, "a"));
        gate.send(()).unwrap();
        assert_eq!(rx.recv_timeout(LATE).unwrap().0, "block");
        assert_eq!(rx.recv_timeout(LATE).unwrap(), ("a".into(), Ok(vec![1])));
    }

    #[test]
    fn full_queue_drops_the_oldest_as_busy() {
        let pool = Pool::new("t", 1, 2);
        let (tx, rx) = mpsc::channel();
        let gate = block(&pool, &tx);
        for k in ["1", "2", "1", "3"] {
            pool.submit(k.into(), Box::new(|| Ok(vec![])), waiter(&tx, k));
        }
        // "1" was asked for again, so "2" is now the oldest
        let (name, outcome) = rx.recv_timeout(LATE).unwrap();
        assert_eq!(name, "2");
        assert_eq!(outcome, Err(FsErrorCode::Busy));
        gate.send(()).unwrap();
        let rest: Vec<String> = (0..4).map(|_| rx.recv_timeout(LATE).unwrap().0).collect();
        assert_eq!(rest, ["block", "3", "1", "1"]);
        assert!(rx.try_recv().is_err(), "each waiter exactly once");
    }

    #[test]
    fn what_nobody_waits_for_is_not_done() {
        let pool = Pool::new("t", 1, 100);
        let (tx, rx) = mpsc::channel();
        let gate = block(&pool, &tx);
        let left = |name: &str| Waiter {
            wanted: Box::new(|| false),
            ..waiter(&tx, name)
        };
        pool.submit("a".into(), Box::new(|| panic!("never runs")), left("a"));
        // one of two is still there
        pool.submit("b".into(), Box::new(|| Ok(vec![2])), left("b1"));
        pool.submit("b".into(), Box::new(|| Ok(vec![3])), waiter(&tx, "b2"));
        gate.send(()).unwrap();
        let got: Vec<_> = (0..4).map(|_| rx.recv_timeout(LATE).unwrap()).collect();
        assert_eq!(got[1], ("b1".into(), Ok(vec![2])));
        assert_eq!(got[2], ("b2".into(), Ok(vec![2])));
        assert_eq!(got[3], ("a".into(), Err(FsErrorCode::Busy)));
        // asked for again later it is made
        pool.submit("a".into(), Box::new(|| Ok(vec![1])), waiter(&tx, "a"));
        assert_eq!(rx.recv_timeout(LATE).unwrap(), ("a".into(), Ok(vec![1])));
    }

    #[test]
    fn a_single_waiter_gets_the_result_itself() {
        let pool: Pool<std::sync::Arc<()>> = Pool::new("t", 1, 100);
        let (tx, rx) = mpsc::channel();
        let reply =
            move |o: Outcome<_>| tx.send(std::sync::Arc::strong_count(&o.unwrap())).unwrap();
        pool.submit(
            "a".into(),
            Box::new(|| Ok(std::sync::Arc::new(()))),
            Waiter {
                wanted: Box::new(|| true),
                reply: Box::new(reply),
            },
        );
        assert_eq!(rx.recv_timeout(LATE).unwrap(), 1);
    }

    #[test]
    fn dropping_the_pool_answers_everyone() {
        let pool = Pool::new("t", 1, 100);
        let (tx, rx) = mpsc::channel();
        let gate = block(&pool, &tx);
        pool.submit("a".into(), Box::new(|| Ok(vec![1])), waiter(&tx, "a"));
        drop(pool);
        assert_eq!(
            rx.recv_timeout(LATE).unwrap(),
            ("a".into(), Err(FsErrorCode::Busy))
        );
        gate.send(()).unwrap();
        assert_eq!(rx.recv_timeout(LATE).unwrap().1, Ok(vec![0]));
        drop(tx);
        // the last sender is gone, so nobody can answer twice
        assert_eq!(
            rx.recv_timeout(LATE),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn thread_count() {
        assert_eq!(default_threads(0), 1);
        assert_eq!(default_threads(2), 1);
        assert_eq!(default_threads(4), 3);
        assert_eq!(default_threads(16), 4);
    }
}
