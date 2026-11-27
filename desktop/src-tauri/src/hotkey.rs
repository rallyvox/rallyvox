// 全局按键说话:轮询物理按键状态,不拦截按键(游戏照常收到),支持鼠标侧键
use std::{
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

const ACTIONS: [&str; 3] = ["current", "direct", "all"];
pub type Keys = Arc<Mutex<[i32; 3]>>;

#[derive(Clone, Serialize)]
struct Ptt {
    action: &'static str,
    down: bool,
}

/// 默认键位与网页一致
pub fn default_keys() -> Keys {
    Arc::new(Mutex::new(["F7", "F8", "F9"].map(|code| vk(code).unwrap())))
}

/// 忽略多余动作。三个固定动作须同时有效且键位互异，才替换现有绑定。
pub fn parse_keys(payload: &str) -> Option<[i32; 3]> {
    #[derive(Deserialize)]
    struct Bindings {
        current: String,
        direct: String,
        all: String,
    }
    // serde 的结构体也接受位置数组，网页协议只接受按动作命名的对象。
    if !payload.trim_start().starts_with('{') {
        return None;
    }
    let bindings: Bindings = serde_json::from_str(payload).ok()?;
    let keys = [vk(&bindings.current)?, vk(&bindings.direct)?, vk(&bindings.all)?];
    (keys[0] != keys[1] && keys[0] != keys[2] && keys[1] != keys[2]).then_some(keys)
}

/// 把网页的 KeyboardEvent.code 换成 Windows 虚拟键码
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

/// 后台线程每 10ms 检查一次绑定的键,状态变化时通知主窗口网页
pub fn spawn(app: AppHandle, keys: Keys) {
    thread::spawn(move || {
        let mut down = [false; 3];
        loop {
            thread::sleep(Duration::from_millis(10));
            let bindings = *keys.lock().unwrap();
            for (index, key) in bindings.into_iter().enumerate() {
                // 最高位为 1 表示当前按住
                let now = unsafe { GetAsyncKeyState(key) } as u16 & 0x8000 != 0;
                if now == down[index] {
                    continue;
                }
                down[index] = now;
                // 主窗口在前台时由网页自己处理按键(避免在输入框打字时误触发)
                let focused = app
                    .get_webview_window("main")
                    .and_then(|window| window.is_focused().ok())
                    .unwrap_or(false);
                if focused && now {
                    continue;
                }
                let _ = app.emit_to("main", "desktop-ptt", Ptt { action: ACTIONS[index], down: now });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ignores_extra_actions() {
        let input = json!({"current": "KeyA", "direct": "Mouse3", "all": "F24", "extra": ["F2"]});
        assert_eq!(parse_keys(&input.to_string()), Some([0x41, 0x05, 0x87]));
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
        assert_eq!(parse_keys(r#" {"current":"\u00467","direct":"F8","all":"F9"}"#), Some([0x76, 0x77, 0x78]));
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
    fn ptt_only_contains_action_and_down() {
        let event = serde_json::to_value(Ptt { action: "direct", down: false }).unwrap();
        assert_eq!(event, json!({"action": "direct", "down": false}));
    }
}
