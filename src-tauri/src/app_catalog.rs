//! Public application directory, separate from device/ADB operations.
use std::io::Read;
use std::time::Duration;

const CATALOG_URL: &str = "https://gp-monitor.ushareit.org/api/v2/public/team-apps";
const MAX_BYTES: u64 = 4 * 1024 * 1024;

fn fetch_directory() -> Result<serde_json::Value, String> {
    let response = ureq::get(CATALOG_URL)
        .timeout(Duration::from_secs(12))
        .call()
        .map_err(|error| format!("无法读取应用目录：{error}"))?;
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|error| format!("应用目录响应读取失败：{error}"))?;
    if body.len() as u64 > MAX_BYTES {
        return Err("应用目录响应超过 4 MiB 限制".into());
    }
    let data: serde_json::Value =
        serde_json::from_slice(&body).map_err(|error| format!("应用目录不是有效 JSON：{error}"))?;
    if !data.is_array() {
        return Err("应用目录响应应为数组".into());
    }
    // Only transport fields used for application/brand matching. In particular,
    // don't send or persist app_token, activity_code or monitoring payloads.
    Ok(serde_json::Value::Array(
        data.as_array()
            .unwrap()
            .iter()
            .map(|row| {
                let mut app = serde_json::Map::new();
                for key in [
                    "team_id",
                    "team_name",
                    "platform",
                    "package_name",
                    "display_name",
                    "account_details",
                ] {
                    if let Some(value) = row.get(key) {
                        app.insert(key.into(), value.clone());
                    }
                }
                serde_json::Value::Object(app)
            })
            .collect(),
    ))
}

#[tauri::command]
pub async fn fetch_team_app_catalog() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(fetch_directory)
        .await
        .map_err(|error| format!("应用目录后台请求失败：{error}"))?
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore = "explicit opt-in live read-only public API check"]
    fn public_catalog_http() {
        let value = super::fetch_directory().unwrap();
        let apps = value.as_array().unwrap();
        assert!(!apps.is_empty());
        assert!(apps.iter().all(|app| app.get("app_token").is_none()));
        assert!(apps
            .iter()
            .any(|app| app["team_id"] == 1 && app["platform"] == "ANDROID"));
        println!("PUBLIC_CATALOG_HTTP_PASSED {} records", apps.len());
    }
}
