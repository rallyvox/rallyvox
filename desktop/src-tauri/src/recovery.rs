use std::{path::Path, time::Duration};

pub fn same_folder(actual: &Path, expected: &Path) -> bool {
    match (actual.canonicalize(), expected.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => actual == expected,
    }
}

// Tauri restarts inherit the previous process environment. Only undo our own flag.
pub fn browser_args(current: &str, added: bool, requested: bool) -> (String, bool) {
    let suffix = " --disable-gpu";
    let base = if added {
        current.strip_suffix(suffix).unwrap_or(current)
    } else {
        current
    };
    if requested
        && !base
            .split_ascii_whitespace()
            .any(|arg| arg == "--disable-gpu")
    {
        (format!("{base}{suffix}"), true)
    } else {
        (base.to_owned(), false)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    Renderer,
    Frame,
    Hung,
    Browser,
    Gpu,
    Other,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Reload,
    SuggestGpu,
    SuggestRestart,
    Wait,
}

#[derive(Default)]
pub struct Recovery {
    last_reload: Option<Duration>,
    last_failure: Option<Duration>,
    renderer_prompted: bool,
    reloads: u8,
    gpu: u8,
    restart_prompted: bool,
}

impl Recovery {
    pub fn record(&mut self, failure: Failure, elapsed: Duration) -> Action {
        match failure {
            Failure::Frame => return Action::Wait,
            Failure::Renderer => {
                if self
                    .last_failure
                    .is_some_and(|last| elapsed.saturating_sub(last) >= Duration::from_secs(600))
                {
                    self.reloads = 0;
                    self.renderer_prompted = false;
                }
                self.last_failure = Some(elapsed);
                if self.reloads < 3
                    && self
                        .last_reload
                        .is_none_or(|last| elapsed.saturating_sub(last) >= Duration::from_secs(15))
                {
                    self.last_reload = Some(elapsed);
                    self.reloads += 1;
                    return Action::Reload;
                }
                if !self.renderer_prompted {
                    self.renderer_prompted = true;
                    return Action::SuggestRestart;
                }
            }
            Failure::Gpu => {
                self.gpu = self.gpu.saturating_add(1);
                if self.gpu == 2 {
                    return Action::SuggestGpu;
                }
            }
            Failure::Browser if !self.restart_prompted => {
                self.restart_prompted = true;
                return Action::SuggestRestart;
            }
            _ => {}
        }
        Action::Wait
    }
}

#[derive(Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Closed,
    Building,
    Open,
    Destroying,
}

pub enum OverlayEvent {
    Show,
    Toggle,
    Move,
    Hide,
    Built,
    Failed,
    Destroyed,
}

#[derive(Debug, PartialEq, Eq)]
pub enum OverlayAction {
    Build,
    Present(bool),
    Destroy,
    Wait,
}

#[derive(Default)]
pub struct Overlay {
    phase: Phase,
    overlay_wanted: bool,
    unlocked: bool,
}

impl Overlay {
    pub fn visible(&self) -> bool {
        self.phase == Phase::Open
    }

    pub fn update(&mut self, event: OverlayEvent) -> OverlayAction {
        use OverlayEvent::*;
        match event {
            Show => self.overlay_wanted = true,
            Toggle => self.overlay_wanted = !self.overlay_wanted,
            Move => {
                self.overlay_wanted = true;
                self.unlocked = !self.unlocked;
            }
            Hide => self.overlay_wanted = false,
            Built if self.phase == Phase::Building => self.phase = Phase::Open,
            Failed => *self = Self::default(),
            Destroyed if self.phase == Phase::Destroying => self.phase = Phase::Closed,
            Destroyed => *self = Self::default(),
            Built => return OverlayAction::Wait,
        }
        if !self.overlay_wanted {
            self.unlocked = false;
        }
        match (&self.phase, self.overlay_wanted) {
            (Phase::Closed, true) => {
                self.phase = Phase::Building;
                OverlayAction::Build
            }
            (Phase::Open, true) => OverlayAction::Present(self.unlocked),
            (Phase::Open, false) => {
                self.phase = Phase::Destroying;
                OverlayAction::Destroy
            }
            _ => OverlayAction::Wait,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Action::*, Failure::*, *};

    #[test]
    fn renderer_cooldown_prompts_once_and_frames_only_log() {
        let mut state = Recovery::default();
        for (seconds, kind, expected) in [
            (0, Renderer, Reload),
            (14, Frame, Wait),
            (14, Renderer, SuggestRestart),
            (15, Frame, Wait),
            (15, Renderer, Reload),
            (30, Renderer, Reload),
            (300, Renderer, Wait),
        ] {
            assert_eq!(state.record(kind, Duration::from_secs(seconds)), expected);
        }
    }

    #[test]
    fn renderer_budget_refills_after_ten_minutes_since_last_failure() {
        let mut state = Recovery::default();
        for (seconds, expected) in [
            (0, Reload),
            (15, Reload),
            (30, Reload),
            (45, SuggestRestart),
            (644, Wait),
            (1244, Reload),
            (1245, SuggestRestart),
        ] {
            assert_eq!(
                state.record(Renderer, Duration::from_secs(seconds)),
                expected
            );
        }
    }

    #[test]
    fn prompts_once_and_never_reloads_on_hangs() {
        let mut state = Recovery::default();
        for (kind, expected) in [
            (Hung, Wait),
            (Other, Wait),
            (Gpu, Wait),
            (Gpu, SuggestGpu),
            (Gpu, Wait),
            (Browser, SuggestRestart),
            (Browser, Wait),
        ] {
            assert_eq!(state.record(kind, Duration::ZERO), expected);
        }
    }

    #[test]
    fn gpu_flag_survives_restarts_without_overwriting_other_arguments() {
        let base = "--autoplay-policy=no-user-gesture-required --disable-features=msWebOOUI";
        assert_eq!(browser_args(base, false, false), (base.into(), false));
        let (args, added) = browser_args(base, false, true);
        assert!(added);
        assert_eq!(args, format!("{base} --disable-gpu"));
        assert_eq!(browser_args(&args, true, true).0, args);
        assert_eq!(browser_args(&args, true, false), (base.into(), false));
        assert_eq!(browser_args(&args, false, false).0, args);
        assert_eq!(browser_args(&args, false, true), (args, false));
    }

    #[test]
    fn canceled_build_never_presents_and_move_waits_for_destruction() {
        use OverlayEvent::*;
        let mut state = Overlay::default();
        assert_eq!(state.update(Toggle), OverlayAction::Build);
        assert_eq!(state.update(Toggle), OverlayAction::Wait);
        assert_eq!(state.update(Built), OverlayAction::Destroy);
        assert!(!state.visible());
        assert_eq!(state.update(Move), OverlayAction::Wait);
        assert_eq!(state.update(Destroyed), OverlayAction::Build);
        assert_eq!(state.update(Built), OverlayAction::Present(true));
        assert!(state.visible());
        assert_eq!(state.update(Move), OverlayAction::Present(false));
        assert_eq!(state.update(Hide), OverlayAction::Destroy);
        assert_eq!(state.update(Destroyed), OverlayAction::Wait);
    }

    #[test]
    fn move_from_closed_retries_after_failed_build() {
        use OverlayEvent::*;
        let mut state = Overlay::default();
        assert_eq!(state.update(Show), OverlayAction::Build);
        assert_eq!(state.update(Failed), OverlayAction::Wait);
        assert_eq!(state.update(Move), OverlayAction::Build);
        assert_eq!(state.update(Built), OverlayAction::Present(true));
    }

    #[test]
    fn paths_resolve_aliases_and_fail_closed() {
        let dir = std::env::current_dir().unwrap();
        assert!(same_folder(Path::new("."), &dir));
        assert!(!same_folder(&dir.join("missing-a"), &dir.join("missing-b")));
    }
}
