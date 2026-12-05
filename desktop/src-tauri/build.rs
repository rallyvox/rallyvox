fn main() {
    // 应用命令按权限放行:connect 只给本地连接页(capabilities/default.json),
    // open_mic_settings 只给已保存服务器的主窗口(main.rs 的 allow_server)
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["connect", "open_mic_settings"])),
    )
    .expect("tauri-build 失败");
}
