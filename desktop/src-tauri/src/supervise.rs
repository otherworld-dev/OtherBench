//! Keeps the server running: starts it, notices it dying, and starts it again.
//!
//! The server used to be started once and never looked at again, so when it ran out of memory
//! (2026-12-27) the window stayed open with nothing behind it and every message failed to send until
//! the app was quit and reopened. Now a server that exits without being asked to is started again,
//! on the same port with a new token (main.rs), which the open windows ask for, and carry on by themselves.
//!
//! One that keeps dying isn't restarted for ever: every start has work to do (and memory notes to
//! catch up on, which cost money), so after `MAX_RESTARTS` within `WINDOW` it is left stopped and the
//! windows say so.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(60 * 60);
const MAX_RESTARTS: usize = 5;
/// The wait before each restart within `WINDOW`: none for a one-off, longer for one that keeps dying.
const DELAYS: [Duration; MAX_RESTARTS] = [Duration::ZERO, Duration::from_secs(2), Duration::from_secs(10), Duration::from_secs(30), Duration::from_secs(60)];
/// How often the server is looked at.
pub const POLL: Duration = Duration::from_millis(500);

/// A started server, as the supervisor needs it.
pub trait Running {
    /// How it ended, once it has.
    fn exited(&mut self) -> Option<String>;
    fn stop(self);
}

/// What the rest of the app is told. `B` is what a window needs to reach the server.
#[derive(Debug, PartialEq)]
pub enum Status<B> {
    /// Up; `again` when it replaces one that died.
    Up { boot: B, again: bool },
    /// It died and is about to be started again.
    Restarting,
    /// Not running and not going to be: the very first start failed, or it kept dying.
    Down { why: String, again: bool },
}

/// Which restarts there have been lately.
#[derive(Default)]
struct Restarts(VecDeque<Instant>);

impl Restarts {
    /// How long to wait before starting it again, or `None` to give up.
    fn next(&mut self, now: Instant) -> Option<Duration> {
        while self.0.front().is_some_and(|t| now.duration_since(*t) >= WINDOW) {
            self.0.pop_front();
        }
        let delay = *DELAYS.get(self.0.len())?;
        self.0.push_back(now);
        Some(delay)
    }
}

fn locked<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Runs the server until the app stops it, on the caller's thread. The running server is in `slot`;
/// whoever takes it out to stop it (quitting, or an update about to install) sets `quitting` first,
/// which also covers a server that is only just starting: that one is stopped here.
pub fn run<S: Running, B>(slot: &Mutex<Option<S>>, quitting: &AtomicBool, poll: Duration, mut start: impl FnMut() -> Result<(S, B), String>, mut tell: impl FnMut(Status<B>)) {
    let mut restarts = Restarts::default();
    let mut again = false;
    loop {
        let why = match start() {
            Ok((server, boot)) => {
                {
                    let mut slot = locked(slot);
                    if quitting.load(Ordering::SeqCst) {
                        drop(slot);
                        return server.stop();
                    }
                    *slot = Some(server);
                }
                tell(Status::Up { boot, again });
                match watch(slot, poll) {
                    Some(why) => why,
                    None => return,
                }
            }
            Err(why) if !again => return tell(Status::Down { why, again }),
            Err(why) => why,
        };
        if quitting.load(Ordering::SeqCst) {
            return;
        }
        eprintln!("[otherbench-desktop] the server stopped unexpectedly: {why}");
        again = true;
        let Some(delay) = restarts.next(Instant::now()) else {
            return tell(Status::Down { why, again });
        };
        tell(Status::Restarting);
        std::thread::sleep(delay);
        if quitting.load(Ordering::SeqCst) {
            return;
        }
    }
}

/// Waits for the server to die and says how; `None` when it was taken out of `slot` to be stopped.
fn watch<S: Running>(slot: &Mutex<Option<S>>, poll: Duration) -> Option<String> {
    loop {
        std::thread::sleep(poll);
        let mut slot = locked(slot);
        let why = slot.as_mut()?.exited();
        if why.is_some() {
            // Dropped here: its pipes and its job go with it.
            slot.take();
            return why;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A server that dies at its `dies_after`th look, or runs until stopped.
    struct Fake {
        dies_after: Option<u32>,
        stopped: Arc<AtomicBool>,
    }

    impl Running for Fake {
        fn exited(&mut self) -> Option<String> {
            let left = self.dies_after.as_mut()?;
            if *left == 0 {
                return Some("out of memory".into());
            }
            *left -= 1;
            None
        }
        fn stop(self) {
            self.stopped.store(true, Ordering::SeqCst);
        }
    }

    const FAST: Duration = Duration::from_millis(1);

    #[test]
    fn a_server_that_dies_is_started_again_and_the_app_is_told() {
        let slot = Mutex::new(None);
        let (quitting, stopped) = (AtomicBool::new(false), Arc::new(AtomicBool::new(false)));
        let mut starts = 0;
        let mut told = Vec::new();
        run(
            &slot,
            &quitting,
            FAST,
            || {
                starts += 1;
                // The second one is being stopped as it starts, which ends the run.
                quitting.store(starts == 2, Ordering::SeqCst);
                Ok((Fake { dies_after: Some(1), stopped: stopped.clone() }, starts))
            },
            |s| told.push(s),
        );
        assert_eq!(told, [Status::Up { boot: 1, again: false }, Status::Restarting]);
        assert_eq!(starts, 2);
        assert!(stopped.load(Ordering::SeqCst), "a server that finished starting while the app quit was left running");
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn a_server_taken_out_to_be_stopped_is_not_started_again() {
        let slot = Mutex::new(None);
        let quitting = AtomicBool::new(false);
        let mut starts = 0;
        std::thread::scope(|s| {
            s.spawn(|| {
                while slot.lock().unwrap().take().map(|f: Fake| f.stop()).is_none() {
                    std::thread::sleep(FAST);
                }
            });
            run(
                &slot,
                &quitting,
                FAST,
                || {
                    starts += 1;
                    Ok((Fake { dies_after: None, stopped: Arc::default() }, ()))
                },
                |_| {},
            );
        });
        assert_eq!(starts, 1);
    }

    #[test]
    fn a_first_start_that_fails_is_reported_and_not_retried() {
        let mut told = Vec::new();
        run::<Fake, ()>(&Mutex::new(None), &AtomicBool::new(false), FAST, || Err("no node".into()), |s| told.push(s));
        assert_eq!(told, [Status::Down { why: "no node".into(), again: false }]);
    }

    #[test]
    fn one_that_keeps_dying_is_given_up_on_until_an_hour_has_passed() {
        let mut restarts = Restarts::default();
        let start = Instant::now();
        for delay in DELAYS {
            assert_eq!(restarts.next(start), Some(delay));
        }
        assert_eq!(restarts.next(start + Duration::from_secs(60)), None);
        // Crashes a day apart are each a one-off.
        assert_eq!(restarts.next(start + WINDOW), Some(Duration::ZERO));
    }
}
