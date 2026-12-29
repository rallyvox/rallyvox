// 全局按键说话:轮询物理按键状态,不拦截按键(游戏照常收到),支持鼠标中键与侧键。
// 按键表与「是否按住」分平台:Windows 用虚拟键码 + GetAsyncKeyState,macOS 用 Carbon 键码 + CoreGraphics
use std::{
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use std::sync::atomic::{AtomicBool, Ordering};
pub static MAIN_FOCUSED: AtomicBool = AtomicBool::new(false);

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

// 直接链接系统框架,不加第三方依赖。没授予「输入监控」权限时系统一律返回 false:后台按键说话不生效,但不会崩溃
#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
    fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
}

/// kCGEventSourceStateHIDSystemState:硬件层面的按键状态
#[cfg(target_os = "macos")]
const HID_SYSTEM_STATE: i32 = 1;

/// macOS 键码都小于 0x80;鼠标按键编码为 MOUSE + 按键号,与键码区分开
#[cfg(target_os = "macos")]
const MOUSE: i32 = 0x100;

const ACTIONS: [&str; 3] = ["current", "direct", "all"];
pub type Keys = Arc<Mutex<Active>>;

pub struct Active {
    keys: [i32; 3],
    bindings: Bindings,
    last: Option<Instant>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Bindings {
    current: String,
    direct: String,
    all: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ack {
    ok: bool,
    bindings: Bindings,
    reason: Option<&'static str>,
    retry_after_ms: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unsupported: Vec<&'static str>,
}

#[derive(Clone, Serialize)]
struct Ptt {
    action: &'static str,
    down: bool,
}

/// 默认键位与网页一致
pub fn default_keys() -> Keys {
    let (bindings, keys) = parse_bindings(r#"{"current":"F7","direct":"F8","all":"F9"}"#).unwrap();
    Arc::new(Mutex::new(Active { keys, bindings, last: None }))
}

/// 两次改绑生效之间至少间隔
const REBIND_INTERVAL: Duration = Duration::from_secs(2);

/// 网页发来的改绑是否生效(防恶意或被入侵的服务器页面在后台循环改绑、采样全局按键)。
/// last 为上次生效的时间:还没有(进程启动后的第一次,网页同步 localStorage 里的键位)直接放行;
/// 此后须主窗口在前台、且距上次生效满 2 秒,否则静默忽略
pub fn allow_rebind(last: Option<Instant>, focused: bool, now: Instant) -> bool {
    last.map_or(true, |last| focused && now.duration_since(last) >= REBIND_INTERVAL)
}

#[derive(Debug)]
enum BindingError {
    Invalid,
    Duplicate,
    Unsupported(Vec<&'static str>),
}

/// 忽略多余动作。三个固定动作须同时有效且键位互异，才替换现有绑定。
fn parse_bindings(payload: &str) -> Result<(Bindings, [i32; 3]), BindingError> {
    if !payload.trim_start().starts_with('{') {
        return Err(BindingError::Invalid);
    }
    let bindings: Bindings = serde_json::from_str(payload).map_err(|_| BindingError::Invalid)?;
    let codes = [vk(&bindings.current), vk(&bindings.direct), vk(&bindings.all)];
    let [Some(a), Some(b), Some(c)] = codes else {
        let missing = ACTIONS.into_iter().zip(codes).filter_map(|(action, code)| code.is_none().then_some(action)).collect();
        return Err(BindingError::Unsupported(missing));
    };
    if a == b || a == c || b == c {
        return Err(BindingError::Duplicate);
    }
    Ok((bindings, [a, b, c]))
}

impl Active {
    pub fn rebind(&mut self, payload: &str, focused: bool, now: Instant) -> Ack {
        let mut retry_after_ms = 0;
        let mut unsupported = vec![];
        let reason = match parse_bindings(payload) {
            Err(BindingError::Invalid) => Some("invalid"),
            Err(BindingError::Duplicate) => Some("duplicate"),
            Err(BindingError::Unsupported(missing)) => {
                unsupported = missing;
                Some("unsupported")
            }
            Ok((_, keys)) if self.last.is_some() && keys == self.keys => None,
            Ok((bindings, keys)) if allow_rebind(self.last, focused, now) => {
                *self = Self { bindings, keys, last: Some(now) };
                None
            }
            Ok(_) if !focused => Some("unfocused"),
            Ok(_) => {
                let remaining = REBIND_INTERVAL - now.duration_since(self.last.unwrap());
                retry_after_ms = remaining.as_nanos().div_ceil(1_000_000) as u64;
                Some("rate_limited")
            }
        };
        Ack { ok: reason.is_none(), bindings: self.bindings.clone(), reason, retry_after_ms, unsupported }
    }
}

#[cfg(target_os = "windows")]
fn vk(code: &str) -> Option<i32> {
    let number = |prefix: &str| {
        let digits = code.strip_prefix(prefix)?;
        let n = digits.parse::<u8>().ok()?;
        (digits == n.to_string()).then_some(i32::from(n))
    };
    if let Some(c) = code.strip_prefix("Key").filter(|c| c.len() == 1 && c.as_bytes()[0].is_ascii_uppercase()) {
        return Some(c.as_bytes()[0] as i32);
    }
    if let Some(n) = number("Digit").filter(|n| *n <= 9) {
        return Some(0x30 + n);
    }
    if let Some(n) = number("Numpad").filter(|n| *n <= 9) {
        return Some(0x60 + n);
    }
    if let Some(n) = number("F").filter(|n| (1..=24).contains(n)) {
        return Some(0x6F + n);
    }
    Some(match code {
        "Mouse1" => 0x04, // 鼠标中键(滚轮按下)MBUTTON
        "Mouse3" => 0x05, // 鼠标后退键 XBUTTON1
        "Mouse4" => 0x06, // 鼠标前进键 XBUTTON2
        "Space" => 0x20,
        "Tab" => 0x09,
        "Enter" => 0x0D,
        "CapsLock" => 0x14,
        "Backquote" => 0xC0,
        "ShiftLeft" => 0xA0,
        "ShiftRight" => 0xA1,
        "ControlLeft" => 0xA2,
        "ControlRight" => 0xA3,
        "AltLeft" => 0xA4,
        "AltRight" => 0xA5,
        "Minus" => 0xBD,
        "Equal" => 0xBB,
        "BracketLeft" => 0xDB,
        "BracketRight" => 0xDD,
        "Backslash" => 0xDC,
        "IntlBackslash" => 0xE2, // VK_OEM_102
        "Semicolon" => 0xBA,
        "Quote" => 0xDE,
        "Comma" => 0xBC,
        "Period" => 0xBE,
        "Slash" => 0xBF,
        "Insert" => 0x2D,
        "Delete" => 0x2E,
        "Home" => 0x24,
        "End" => 0x23,
        "PageUp" => 0x21,
        "PageDown" => 0x22,
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "Pause" => 0x13,
        "ScrollLock" => 0x91,
        "NumpadMultiply" => 0x6A,
        "NumpadAdd" => 0x6B,
        "NumpadSubtract" => 0x6D,
        "NumpadDecimal" => 0x6E,
        "NumpadDivide" => 0x6F,
        _ => return None,
    })
}

/// 把网页的 KeyboardEvent.code 换成 macOS 的 Carbon 虚拟键码(kVK_*,按物理位置,与键盘布局无关);
/// 鼠标中键、后退 / 前进键为 CoreGraphics 的按键 2 / 3 / 4。Mac 键盘没有 Pause、ScrollLock 与 F21–F24
#[cfg(target_os = "macos")]
fn vk(code: &str) -> Option<i32> {
    const LETTERS: [i32; 26] = [
        0x00, 0x0B, 0x08, 0x02, 0x0E, 0x03, 0x05, 0x04, 0x22, 0x26, 0x28, 0x25, 0x2E, 0x2D, 0x1F, 0x23, 0x0C, 0x0F, 0x01, 0x11, 0x20, 0x09, 0x0D, 0x07, 0x10, 0x06,
    ];
    const DIGITS: [i32; 10] = [0x1D, 0x12, 0x13, 0x14, 0x15, 0x17, 0x16, 0x1A, 0x1C, 0x19];
    const NUMPAD: [i32; 10] = [0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5B, 0x5C];
    const FUNCTION: [i32; 20] = [
        0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D, 0x67, 0x6F, 0x69, 0x6B, 0x71, 0x6A, 0x40, 0x4F, 0x50, 0x5A,
    ];
    let number = |prefix: &str| {
        let digits = code.strip_prefix(prefix)?;
        let n = digits.parse::<usize>().ok()?;
        (digits == n.to_string()).then_some(n)
    };
    if let Some(c) = code.strip_prefix("Key").filter(|c| c.len() == 1 && c.as_bytes()[0].is_ascii_uppercase()) {
        return Some(LETTERS[usize::from(c.as_bytes()[0] - b'A')]);
    }
    if let Some(n) = number("Digit").filter(|n| *n <= 9) {
        return Some(DIGITS[n]);
    }
    if let Some(n) = number("Numpad").filter(|n| *n <= 9) {
        return Some(NUMPAD[n]);
    }
    if let Some(n) = number("F").filter(|n| (1..=20).contains(n)) {
        return Some(FUNCTION[n - 1]);
    }
    Some(match code {
        "Mouse1" => MOUSE + 2, // 鼠标中键(CGMouseButton Center)
        "Mouse3" => MOUSE + 3, // 鼠标后退键
        "Mouse4" => MOUSE + 4, // 鼠标前进键
        "Space" => 0x31,
        "Tab" => 0x30,
        "Enter" => 0x24,
        "CapsLock" => 0x39,
        "Backquote" => 0x32,
        "ShiftLeft" => 0x38,
        "ShiftRight" => 0x3C,
        "ControlLeft" => 0x3B,
        "ControlRight" => 0x3E,
        "AltLeft" => 0x3A,
        "AltRight" => 0x3D,
        "Minus" => 0x1B,
        "Equal" => 0x18,
        "BracketLeft" => 0x21,
        "BracketRight" => 0x1E,
        "Backslash" => 0x2A,
        "Semicolon" => 0x29,
        "Quote" => 0x27,
        "Comma" => 0x2B,
        "Period" => 0x2F,
        "Slash" => 0x2C,
        "Insert" => 0x72, // Mac 键盘上的 Help 键位
        "Delete" => 0x75,
        "Home" => 0x73,
        "End" => 0x77,
        "PageUp" => 0x74,
        "PageDown" => 0x79,
        "ArrowLeft" => 0x7B,
        "ArrowUp" => 0x7E,
        "ArrowRight" => 0x7C,
        "ArrowDown" => 0x7D,
        "NumpadMultiply" => 0x43,
        "NumpadAdd" => 0x45,
        "NumpadSubtract" => 0x4E,
        "NumpadDecimal" => 0x41,
        "NumpadDivide" => 0x4B,
        _ => return None,
    })
}

/// 绑定的键此刻是否按住
#[cfg(target_os = "windows")]
fn pressed(key: i32) -> bool {
    // 最高位为 1 表示当前按住
    unsafe { GetAsyncKeyState(key) as u16 & 0x8000 != 0 }
}

#[cfg(target_os = "macos")]
fn pressed(key: i32) -> bool {
    unsafe {
        if key >= MOUSE {
            CGEventSourceButtonState(HID_SYSTEM_STATE, (key - MOUSE) as u32)
        } else {
            CGEventSourceKeyState(HID_SYSTEM_STATE, key as u16)
        }
    }
}

/// 是否为鼠标键(中键、后退 / 前进键)
#[cfg(target_os = "windows")]
fn is_mouse_key(key: i32) -> bool {
    matches!(key, 0x04 | 0x05 | 0x06)
}

#[cfg(target_os = "macos")]
fn is_mouse_key(key: i32) -> bool {
    key >= MOUSE
}

/// 按下的键是否交给网页自己处理(主窗口在前台时,避免在输入框打字时误触发)。
/// 键盘事件送往有焦点的窗口,看焦点即可;鼠标事件送往光标下的窗口,还要光标落在主窗口客户区内
/// (cursor 为光标位置,rect 为客户区左上角与宽高,都是物理像素)。光标在窗口外(如双屏时在另一块屏的游戏里)或取不到坐标时照常由这里发出
fn defer_to_web(focused: bool, mouse: bool, cursor: Option<(f64, f64)>, rect: Option<(f64, f64, f64, f64)>) -> bool {
    if !focused {
        return false;
    }
    if !mouse {
        return true;
    }
    match (cursor, rect) {
        (Some((cx, cy)), Some((x, y, w, h))) => cx >= x && cy >= y && cx < x + w && cy < y + h,
        _ => false,
    }
}

#[derive(Default)]
struct Press {
    down: bool,
    deferred: bool,
}

impl Press {
    fn transition(&mut self, down: bool, defer: bool) -> Option<&'static str> {
        let takeover = self.deferred && down && !defer;
        if self.down == down && !takeover {
            return None;
        }
        self.down = down;
        self.deferred = down && defer;
        // A deferred key may have been typed in an input. Only resume an existing web press.
        if self.deferred {
            None
        } else if takeover {
            Some("desktop-ptt-held")
        } else {
            Some("desktop-ptt")
        }
    }
}

/// 后台线程每 10ms 检查一次绑定的键,状态变化时通知主窗口网页
pub fn spawn(app: AppHandle, keys: Keys) {
    thread::spawn(move || {
        let mut presses = [Press::default(), Press::default(), Press::default()];
        loop {
            thread::sleep(Duration::from_millis(10));
            let bindings = keys.lock().unwrap().keys;
            for (index, key) in bindings.into_iter().enumerate() {
                let now = pressed(key);
                let press = &mut presses[index];
                if now == press.down && !press.deferred {
                    continue;
                }
                // 主窗口在前台时由网页自己处理按下(见 defer_to_web);鼠标键按下且主窗口在前台时才查光标与窗口位置
                let focused = MAIN_FOCUSED.load(Ordering::Relaxed);
                let mouse = is_mouse_key(key);
                let (cursor, rect) = match (now && !press.deferred && focused && mouse).then(|| app.get_webview_window("main")).flatten() {
                    Some(window) => (
                        window.cursor_position().ok().map(|position| (position.x, position.y)),
                        window
                            .inner_position()
                            .ok()
                            .zip(window.inner_size().ok())
                            .map(|(position, size)| (f64::from(position.x), f64::from(position.y), f64::from(size.width), f64::from(size.height))),
                    ),
                    None => (None, None),
                };
                let defer = if press.deferred { focused } else { defer_to_web(focused, mouse, cursor, rect) };
                if let Some(event) = press.transition(now, defer) {
                    let _ = app.emit_to("main", event, Ptt { action: ACTIONS[index], down: now });
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_keys(payload: &str) -> Option<[i32; 3]> {
        parse_bindings(payload).ok().map(|(_, keys)| keys)
    }

    #[test]
    fn only_take_over_a_physical_hold_once() {
        let mut press = Press::default();
        assert_eq!(press.transition(false, false), None);
        assert_eq!(press.transition(true, true), None);
        assert_eq!(press.transition(false, true), Some("desktop-ptt"));
        assert_eq!(press.transition(false, false), None);
        assert_eq!(press.transition(true, true), None);
        assert_eq!(press.transition(true, false), Some("desktop-ptt-held"));
        assert_eq!(press.transition(true, false), None);
        assert_eq!(press.transition(false, false), Some("desktop-ptt"));
    }

    #[test]
    fn unsupported_actions_are_reported_without_partial_rebind() {
        let keys = default_keys();
        let input = json!({"current":"KeyA","direct":"Unknown","all":"KeyB"});
        let ack = keys.lock().unwrap().rebind(&input.to_string(), true, Instant::now());
        assert_eq!(ack.unsupported, ["direct"]);
        assert_eq!(ack.bindings.current, "F7");
        assert_eq!(ack.bindings.all, "F9");
    }

    #[test]
    fn acknowledgements_report_only_active_bindings() {
        let keys = default_keys();
        let mut active = keys.lock().unwrap();
        let now = Instant::now();
        let input = |code| json!({"current":code,"direct":"F8","all":"F9"}).to_string();
        assert!(active.rebind(&input("F1"), false, now).ok);
        let ack = active.rebind(&input("F2"), true, now + Duration::from_millis(250));
        assert_eq!(serde_json::to_value(ack).unwrap()["retryAfterMs"], 1750);
        for (code, reason) in [("F8", "duplicate"), ("Unknown", "unsupported"), ("F2", "rate_limited")] {
            let ack = active.rebind(&input(code), true, now);
            assert_eq!(ack.reason, Some(reason));
            assert_eq!(ack.bindings.current, "F1");
        }
        assert_eq!(active.rebind("[]", true, now).reason, Some("invalid"));
        assert_eq!(active.rebind(&input("F2"), false, now).reason, Some("unfocused"));
        assert!(active.rebind(&input("F2"), true, now + REBIND_INTERVAL).ok);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn ignores_extra_actions() {
        let input = json!({"current": "KeyA", "direct": "Mouse3", "all": "F24", "extra": ["F2"]});
        assert_eq!(parse_keys(&input.to_string()), Some([0x41, 0x05, 0x87]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn ignores_extra_actions_on_macos() {
        let input = json!({"current": "KeyA", "direct": "Mouse3", "all": "F20", "extra": ["F2"]});
        assert_eq!(parse_keys(&input.to_string()), Some([0x00, MOUSE + 3, 0x5A]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn maps_macos_keycodes() {
        for (code, key) in [
            ("KeyZ", 0x06), ("KeyQ", 0x0C), ("Digit0", 0x1D), ("Digit9", 0x19), ("Numpad0", 0x52), ("Numpad9", 0x5C), ("F1", 0x7A), ("F12", 0x6F),
            ("F13", 0x69), ("ArrowUp", 0x7E), ("Space", 0x31), ("Backquote", 0x32), ("Mouse1", MOUSE + 2), ("Mouse3", MOUSE + 3), ("Mouse4", MOUSE + 4),
        ] {
            assert_eq!(vk(code), Some(key), "{code}");
        }
        for code in ["F21", "F24", "Pause", "ScrollLock"] {
            assert_eq!(vk(code), None, "{code}");
        }
    }

    /// 网页可绑定的键在两个平台上都要有映射,且互不重复(查表写错时会撞号);只有 Mouse* 算鼠标键
    #[test]
    fn every_supported_code_maps_to_a_distinct_key() {
        let mut codes: Vec<String> = (b'A'..=b'Z').map(|c| format!("Key{}", c as char)).collect();
        codes.extend((0..=9).flat_map(|n| [format!("Digit{n}"), format!("Numpad{n}")]));
        codes.extend((1..=20).map(|n| format!("F{n}")));
        codes.extend(
            [
                "Mouse1", "Mouse3", "Mouse4", "Space", "Tab", "Enter", "CapsLock", "Backquote", "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight",
                "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash", "Insert", "Delete", "Home", "End",
                "PageUp", "PageDown", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "NumpadMultiply", "NumpadAdd", "NumpadSubtract", "NumpadDecimal", "NumpadDivide",
            ]
            .map(String::from),
        );
        #[cfg(target_os = "windows")]
        codes.extend(["IntlBackslash", "Pause", "ScrollLock", "F21", "F22", "F23", "F24"].map(String::from));
        let keys: Vec<i32> = codes.iter().map(|code| vk(code).unwrap_or_else(|| panic!("{code} 没有映射"))).collect();
        let unique: std::collections::HashSet<_> = keys.iter().collect();
        assert_eq!(unique.len(), keys.len());
        for (code, key) in codes.iter().zip(&keys) {
            assert_eq!(is_mouse_key(*key), code.starts_with("Mouse"), "{code}");
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn maps_middle_button_to_mbutton() {
        let input = json!({"current": "Mouse1", "direct": "Mouse3", "all": "Mouse4"});
        assert_eq!(parse_keys(&input.to_string()), Some([0x04, 0x05, 0x06]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn maps_middle_button_to_center_on_macos() {
        let input = json!({"current": "Mouse1", "direct": "Mouse3", "all": "Mouse4"});
        assert_eq!(parse_keys(&input.to_string()), Some([MOUSE + 2, MOUSE + 3, MOUSE + 4]));
    }

    /// 左右键不可绑定
    #[test]
    fn rejects_left_and_right_buttons() {
        for code in ["Mouse0", "Mouse2", "Mouse5"] {
            assert_eq!(vk(code), None, "{code}");
        }
    }

    /// 客户区:左上角 (100, 50),宽 800、高 600
    const RECT: Option<(f64, f64, f64, f64)> = Some((100.0, 50.0, 800.0, 600.0));

    #[test]
    fn unfocused_window_never_defers_to_web() {
        assert!(!defer_to_web(false, false, None, None));
        assert!(!defer_to_web(false, true, Some((400.0, 300.0)), RECT));
    }

    #[test]
    fn focused_keyboard_keys_defer_to_web() {
        assert!(defer_to_web(true, false, None, None));
        assert!(defer_to_web(true, false, Some((-500.0, 0.0)), RECT));
    }

    #[test]
    fn focused_mouse_keys_defer_only_with_cursor_inside() {
        assert!(defer_to_web(true, true, Some((400.0, 300.0)), RECT));
        // 左上边界算窗口内,右下边界(x + w、y + h)已在窗口外
        assert!(defer_to_web(true, true, Some((100.0, 50.0)), RECT));
        assert!(defer_to_web(true, true, Some((899.5, 649.5)), RECT));
        for cursor in [(99.9, 300.0), (900.0, 300.0), (400.0, 49.9), (400.0, 650.0), (-1200.0, 300.0), (2400.0, 300.0)] {
            assert!(!defer_to_web(true, true, Some(cursor), RECT), "{cursor:?}");
        }
        // 窗口在主屏左边的副屏上:坐标为负
        assert!(defer_to_web(true, true, Some((-1500.0, 200.0)), Some((-1920.0, 0.0, 1920.0, 1080.0))));
    }

    #[test]
    fn focused_mouse_keys_without_coordinates_are_sent_by_rust() {
        assert!(!defer_to_web(true, true, None, RECT));
        assert!(!defer_to_web(true, true, Some((400.0, 300.0)), None));
        assert!(!defer_to_web(true, true, None, None));
    }

    #[test]
    fn rejects_duplicate_keys() {
        let input = json!({"current": "F8", "direct": "F8", "all": "F9"});
        assert_eq!(parse_keys(&input.to_string()), None);
    }

    #[test]
    fn requires_an_object_with_unique_action_names() {
        assert_eq!(parse_keys(r#"{"current":"F1","current":"F7","direct":"F8","all":"F9"}"#), None);
        assert_eq!(parse_keys(r#"["F7","F8","F9"]"#), None);
        assert_eq!(parse_keys(r#" {"current":"\u00467","direct":"F8","all":"F9"}"#), Some(["F7", "F8", "F9"].map(|code| vk(code).unwrap())));
    }

    #[test]
    fn rejects_invalid_or_missing_keys() {
        for code in ["Unknown", "Key1", "F0", "F01", "F25", "Digit10", "Numpad-1", "Numpad10"] {
            let input = json!({"current": code, "direct": "F8", "all": "F9"});
            assert_eq!(parse_keys(&input.to_string()), None, "{code}");
        }
        assert_eq!(parse_keys(r#"{"current":["F1","F2"],"direct":"F8","all":"F9"}"#), None);
        assert_eq!(parse_keys(r#"{"current":"F1","all":"F9"}"#), None);
    }

    #[test]
    fn first_rebind_passes_even_when_unfocused() {
        assert!(allow_rebind(None, false, Instant::now()));
        assert!(allow_rebind(None, true, Instant::now()));
    }

    #[test]
    fn later_rebinds_need_focus() {
        let last = Instant::now();
        // 失焦时哪怕隔了很久也不生效
        assert!(!allow_rebind(Some(last), false, last + Duration::from_secs(60)));
    }

    #[test]
    fn later_rebinds_are_rate_limited_to_two_seconds() {
        let last = Instant::now();
        assert!(!allow_rebind(Some(last), true, last));
        assert!(!allow_rebind(Some(last), true, last + Duration::from_millis(1999)));
        assert!(allow_rebind(Some(last), true, last + Duration::from_secs(2)));
        assert!(allow_rebind(Some(last), true, last + Duration::from_secs(5)));
    }

    #[test]
    fn ptt_only_contains_action_and_down() {
        let event = serde_json::to_value(Ptt { action: "direct", down: false }).unwrap();
        assert_eq!(event, json!({"action": "direct", "down": false}));
    }
}
