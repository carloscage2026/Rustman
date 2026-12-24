//! A display link for macOS 13.
//!
//! NSH's macOS host (0.8.1 through 0.11.0) makes its display link with
//! `-[NSView displayLinkWithTarget:selector:]`, which macOS 14 added. On
//! macOS 13 that call fails, so the host aborted whenever the app needed a
//! display frame: a list binding its rows over frames, a scroll glide, an
//! animation, views freed after a change.
//!
//! `install_display_link_fallback` adds the method to `NSView` where it is
//! missing. It returns a `RustmanDisplayLink`: the `CADisplayLink` methods
//! the host calls, ticking the same target from a timer on the run loop it
//! is added to. macOS 14 and later keep their own method.

use std::cell::{Cell, RefCell};
use std::sync::Once;

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class, msg_send, sel};
use objc2_foundation::{NSObject, NSObjectProtocol, NSRunLoop, NSRunLoopMode, NSTimer};
use objc2_quartz_core::{CACurrentMediaTime, CAFrameRateRange};

/// Frames per second without a preferred rate, and the range a preferred
/// one is kept in.
const DEFAULT_HZ: f32 = 60.0;
const MIN_HZ: f32 = 10.0;
const MAX_HZ: f32 = 120.0;

/// The state of a `RustmanDisplayLink`.
pub struct LinkState {
    /// What each frame calls, retained as `CADisplayLink` retains it; `None`
    /// once invalidated.
    target: RefCell<Option<Retained<AnyObject>>>,
    selector: Sel,
    paused: Cell<bool>,
    invalid: Cell<bool>,
    range: Cell<CAFrameRateRange>,
    /// Seconds between frames.
    interval: Cell<f64>,
    timestamp: Cell<f64>,
    target_timestamp: Cell<f64>,
    /// The run loops and modes the link was added to.
    run_loops: RefCell<Vec<(Retained<NSRunLoop>, Retained<NSRunLoopMode>)>>,
    /// The timer while the link runs: none while paused, so an idle app
    /// gets no wakeups.
    timer: RefCell<Option<Retained<NSTimer>>>,
}

define_class!(
    /// `CADisplayLink`'s methods the NSH host calls, with the same types, so
    /// objc2's checks of its messages pass.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = LinkState]
    #[name = "RustmanDisplayLink"]
    pub struct DisplayLinkFallback;

    unsafe impl NSObjectProtocol for DisplayLinkFallback {}

    impl DisplayLinkFallback {
        #[unsafe(method(isPaused))]
        fn is_paused(&self) -> bool {
            self.ivars().paused.get()
        }

        #[unsafe(method(setPaused:))]
        fn set_paused(&self, paused: bool) {
            if self.ivars().paused.replace(paused) != paused {
                self.reschedule();
            }
        }

        #[unsafe(method(preferredFrameRateRange))]
        fn preferred_frame_rate_range(&self) -> CAFrameRateRange {
            self.ivars().range.get()
        }

        #[unsafe(method(setPreferredFrameRateRange:))]
        fn set_preferred_frame_rate_range(&self, range: CAFrameRateRange) {
            let state = self.ivars();
            state.range.set(range);
            let interval = interval_for(range);
            if (interval - state.interval.get()).abs() > 1e-6 {
                state.interval.set(interval);
                if state.timer.borrow().is_some() {
                    self.reschedule();
                }
            }
        }

        #[unsafe(method(addToRunLoop:forMode:))]
        fn add_to_run_loop(&self, run_loop: &NSRunLoop, mode: &NSRunLoopMode) {
            let state = self.ivars();
            if state.invalid.get() {
                return;
            }
            state.run_loops.borrow_mut().push((run_loop.retain(), mode.retain()));
            self.reschedule();
        }

        #[unsafe(method(removeFromRunLoop:forMode:))]
        fn remove_from_run_loop(&self, run_loop: &NSRunLoop, mode: &NSRunLoopMode) {
            self.ivars().run_loops.borrow_mut().retain(|(l, m)| {
                !(std::ptr::eq::<NSRunLoop>(&**l, run_loop) && **m == *mode)
            });
            self.reschedule();
        }

        #[unsafe(method(invalidate))]
        fn invalidate(&self) {
            let state = self.ivars();
            if state.invalid.replace(true) {
                return;
            }
            self.stop_timer();
            state.run_loops.borrow_mut().clear();
            // Taken out first: releasing the target may run its dealloc.
            let target = state.target.borrow_mut().take();
            drop(target);
        }

        #[unsafe(method(timestamp))]
        fn timestamp(&self) -> f64 {
            self.ivars().timestamp.get()
        }

        #[unsafe(method(targetTimestamp))]
        fn target_timestamp(&self) -> f64 {
            self.ivars().target_timestamp.get()
        }

        #[unsafe(method(duration))]
        fn duration(&self) -> f64 {
            self.ivars().interval.get()
        }

        /// The timer fired: one frame for the target.
        #[unsafe(method(rustmanFire:))]
        fn fire(&self, _timer: &NSTimer) {
            let state = self.ivars();
            if state.invalid.get() || state.paused.get() {
                return;
            }
            let now = CACurrentMediaTime();
            state.timestamp.set(now);
            state.target_timestamp.set(now + state.interval.get());
            let Some(target) = state.target.borrow().clone() else {
                return;
            };
            // The target may invalidate and drop the link while it runs.
            let this = self.retain();
            let link: &AnyObject = &this;
            // SAFETY: the target answers its selector with one object
            // argument, the link, as with `CADisplayLink`.
            let _: *mut AnyObject = unsafe {
                msg_send![&*target, performSelector: state.selector, withObject: link]
            };
        }
    }
);

impl DisplayLinkFallback {
    fn new(mtm: MainThreadMarker, target: Option<Retained<AnyObject>>, selector: Sel) -> Retained<Self> {
        let interval = 1.0 / f64::from(DEFAULT_HZ);
        let this = Self::alloc(mtm).set_ivars(LinkState {
            target: RefCell::new(target),
            selector,
            paused: Cell::new(false),
            invalid: Cell::new(false),
            range: Cell::new(CAFrameRateRange { minimum: 0.0, maximum: 0.0, preferred: 0.0 }),
            interval: Cell::new(interval),
            timestamp: Cell::new(CACurrentMediaTime()),
            target_timestamp: Cell::new(CACurrentMediaTime() + interval),
            run_loops: RefCell::new(Vec::new()),
            timer: RefCell::new(None),
        });
        // SAFETY: NSObject's initializer.
        unsafe { msg_send![super(this), init] }
    }

    fn stop_timer(&self) {
        let timer = self.ivars().timer.borrow_mut().take();
        if let Some(timer) = timer {
            timer.invalidate();
        }
    }

    /// Makes the timer again for the current state: running when the link
    /// is valid, unpaused and on a run loop.
    fn reschedule(&self) {
        self.stop_timer();
        let state = self.ivars();
        if state.invalid.get() || state.paused.get() {
            return;
        }
        let run_loops = state.run_loops.borrow();
        if run_loops.is_empty() {
            return;
        }
        let target: &AnyObject = self;
        // SAFETY: `rustmanFire:` takes the timer, as the selector requires;
        // the timer retains its target until it is invalidated.
        let timer = unsafe {
            NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
                state.interval.get(),
                target,
                sel!(rustmanFire:),
                None,
                true,
            )
        };
        for (run_loop, mode) in run_loops.iter() {
            // SAFETY: a valid timer and mode.
            unsafe { run_loop.addTimer_forMode(&timer, mode) };
        }
        drop(run_loops);
        *state.timer.borrow_mut() = Some(timer);
    }
}

/// Seconds between frames for a preferred range: its preferred rate, else
/// its highest, else 60 Hz, kept within 10–120 Hz.
fn interval_for(range: CAFrameRateRange) -> f64 {
    let hz = if range.preferred > 0.0 {
        range.preferred
    } else if range.maximum > 0.0 {
        range.maximum
    } else {
        DEFAULT_HZ
    };
    1.0 / f64::from(hz.clamp(MIN_HZ, MAX_HZ))
}

/// `-[NSView displayLinkWithTarget:selector:]` for macOS 13: a stand-in
/// link (autoreleased, as the method returns one), nil off the main thread.
unsafe extern "C-unwind" fn display_link_with_target_selector(
    _view: *mut AnyObject,
    _cmd: Sel,
    target: *mut AnyObject,
    selector: Sel,
) -> *mut AnyObject {
    let Some(mtm) = MainThreadMarker::new() else {
        return std::ptr::null_mut();
    };
    // SAFETY: the caller passes a valid object (or nil) as the target.
    let target = unsafe { Retained::retain(target) };
    let link = DisplayLinkFallback::new(mtm, target, selector);
    Retained::autorelease_return(link).cast::<AnyObject>()
}

/// Adds `-[NSView displayLinkWithTarget:selector:]` where AppKit lacks it
/// (macOS 13), once. Does nothing on macOS 14 and later, or without AppKit.
pub fn install_display_link_fallback() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        let Some(view) = AnyClass::get(c"NSView") else {
            return;
        };
        let selector = sel!(displayLinkWithTarget:selector:);
        if view.responds_to(selector) {
            return;
        }
        type Method = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, Sel) -> *mut AnyObject;
        // SAFETY: an IMP is any function pointer, called with the types
        // `"@@:@:"` declares (object return; self, _cmd, object, selector).
        let imp: Imp = unsafe {
            std::mem::transmute::<Method, Imp>(display_link_with_target_selector as Method)
        };
        // SAFETY: a class from the runtime, a method it does not have, and
        // types matching the function.
        unsafe {
            objc2::ffi::class_addMethod(
                (view as *const AnyClass).cast_mut(),
                selector,
                imp,
                c"@@:@:".as_ptr(),
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_intervals_follow_the_preferred_rate_within_bounds() {
        let range = |minimum, maximum, preferred| CAFrameRateRange { minimum, maximum, preferred };
        assert!((interval_for(range(0.0, 0.0, 0.0)) - 1.0 / 60.0).abs() < 1e-9);
        assert!((interval_for(range(0.0, 120.0, 30.0)) - 1.0 / 30.0).abs() < 1e-9);
        assert!((interval_for(range(0.0, 90.0, 0.0)) - 1.0 / 90.0).abs() < 1e-9);
        assert!((interval_for(range(0.0, 0.0, 1000.0)) - 1.0 / 120.0).abs() < 1e-9);
        assert!((interval_for(range(0.0, 0.0, 2.0)) - 1.0 / 10.0).abs() < 1e-9);
    }

    #[test]
    fn installing_is_harmless_without_appkit_and_idempotent() {
        install_display_link_fallback();
        install_display_link_fallback();
    }
}
