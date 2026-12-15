fn main() {
    // 应用命令按权限放行:选服和过渡操作只给对应本地窗,
    // main_event 和 open_mic_settings 只给当前服务器的主窗口(main.rs 的 allow_server)
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["connect", "forget", "splash_action", "main_event", "open_mic_settings"])),
    )
    .expect("tauri-build 失败");
}
