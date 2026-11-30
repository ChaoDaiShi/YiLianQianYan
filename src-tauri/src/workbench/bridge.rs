use crate::{ControlSessionState, DesktopBackendPort};
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

#[derive(Debug, Serialize)]
pub(crate) struct BridgeError {
    status: u16,
    message: String,
}
impl BridgeError {
    fn error(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

pub(crate) struct Transport(Client);
impl Transport {
    pub fn new() -> Result<Self, reqwest::Error> {
        Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(12))
            .build()
            .map(Self)
    }
}
fn origin(app: &tauri::AppHandle) -> Result<Url, BridgeError> {
    let port = app
        .state::<DesktopBackendPort>()
        .0
        .ok_or_else(|| BridgeError::error(503, "本地后端不可用"))?;
    Url::parse(&format!("http://127.0.0.1:{port}"))
        .map_err(|_| BridgeError::error(503, "本地后端地址不可用"))
}
async fn send(
    app: &tauri::AppHandle,
    method: Method,
    url: Url,
    body: Option<&Value>,
) -> Result<reqwest::Response, BridgeError> {
    let transport = app.state::<Transport>();
    let token = app.state::<ControlSessionState>();
    let mut credential = reqwest::header::HeaderValue::from_str(&token.0)
        .map_err(|_| BridgeError::error(503, "本地会话不可用"))?;
    credential.set_sensitive(true);
    let mut request = transport
        .0
        .request(method, url)
        .header(yilian_backend::safety::CONTROL_SESSION_HEADER, credential);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| BridgeError::error(503, "无法连接本地桌面工作台服务"))?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let info = response.json::<Value>().await.unwrap_or(Value::Null);
    let message = info["message"]
        .as_str()
        .or_else(|| info["error"].as_str())
        .unwrap_or("桌面工作台请求失败");
    Err(BridgeError::error(status.as_u16(), message))
}
pub(super) async fn scope(app: &tauri::AppHandle) -> Result<String, String> {
    #[derive(Deserialize)]
    struct Profile {
        scope: String,
    }
    let mut url = origin(app).map_err(|e| e.message)?;
    url.set_path("/api/v1/profile");
    let profile = send(app, Method::GET, url, None)
        .await
        .map_err(|e| e.message)?
        .json::<Profile>()
        .await
        .map_err(|_| "当前档案不可用")?;
    if profile.scope.is_empty() {
        return Err("当前档案不可用".into());
    }
    Ok(profile.scope)
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Operation {
    Snapshot,
    Save,
    History,
    Revision,
    Restore,
    Reset,
    Templates,
    SaveTemplate,
    Template,
    Open,
}

fn endpoint(
    mut url: Url,
    operation: &Operation,
    id: Option<&str>,
    revision: Option<u64>,
) -> Result<(Method, Url), BridgeError> {
    url.set_path("/api/desktop/workbench");
    let mut path = url.path_segments_mut().expect("loopback origin");
    let method = match operation {
        Operation::Snapshot => Method::GET,
        Operation::Save => Method::PUT,
        Operation::History => {
            path.push("history");
            Method::GET
        }
        Operation::Revision => {
            let n = revision.ok_or_else(|| BridgeError::error(400, "缺少布局修订号"))?;
            path.extend(["history", &n.to_string()]);
            Method::GET
        }
        Operation::Restore => {
            path.push("restore");
            Method::POST
        }
        Operation::Reset => {
            path.push("reset");
            Method::POST
        }
        Operation::Templates => {
            path.push("templates");
            Method::GET
        }
        Operation::SaveTemplate => {
            path.push("templates");
            Method::POST
        }
        Operation::Template => {
            path.extend(["templates", object_id(id)?]);
            Method::GET
        }
        Operation::Open => {
            path.push("open");
            Method::POST
        }
    };
    drop(path);
    Ok((method, url))
}
fn object_id(id: Option<&str>) -> Result<&str, BridgeError> {
    id.filter(|s| {
        !s.is_empty() && !matches!(*s, "." | "..") && !s.contains(['/', '\\', '?', '#', '\0'])
    })
    .ok_or_else(|| BridgeError::error(400, "对象标识无效"))
}

#[tauri::command]
pub(crate) async fn desktop_workbench_request(
    view: tauri::Webview,
    app: tauri::AppHandle,
    operation: Operation,
    payload: Option<Value>,
    revision: Option<u64>,
    id: Option<String>,
) -> Result<Value, BridgeError> {
    super::trusted(&view).map_err(|e| BridgeError::error(403, e))?;
    let (method, mut url) = endpoint(origin(&app)?, &operation, id.as_deref(), revision)?;
    let body = payload.as_ref();
    let requested_scope = body.and_then(|v| v["scope"].as_str());
    if method == Method::GET && !matches!(operation, Operation::Snapshot) {
        url.query_pairs_mut().append_pair(
            "scope",
            requested_scope.ok_or_else(|| BridgeError::error(400, "需要当前档案"))?,
        );
    }
    let response = send(
        &app,
        method.clone(),
        url,
        if method == Method::GET { None } else { body },
    )
    .await?;
    let data = response
        .json::<Value>()
        .await
        .map_err(|_| BridgeError::error(502, "桌面工作台响应无效"))?;
    if matches!(operation, Operation::Open) {
        let target = data["route"]
            .as_str()
            .ok_or_else(|| BridgeError::error(502, "打开目标缺少页面"))?;
        let scoped = data["scope"]
            .as_str()
            .filter(|s| Some(*s) == requested_scope)
            .ok_or_else(|| BridgeError::error(409, "当前档案已切换"))?;
        if !valid_route(target, body) {
            return Err(BridgeError::error(502, "目标页面不可用"));
        }
        crate::show_main(&app).map_err(|e| BridgeError::error(503, e))?;
        app.emit_to(
            "main",
            "desktop-workbench:navigate",
            json!({"route":target,"scope":scoped}),
        )
        .map_err(|_| BridgeError::error(503, "主窗口未收到导航请求"))?;
    } else if method != Method::GET {
        let _ = app.emit_to(super::LABEL, "desktop-workbench:invalidate", ());
    }
    Ok(data)
}
fn valid_route(route: &str, body: Option<&Value>) -> bool {
    let Some(request) = body else { return false };
    let Some(kind) = request["kind"].as_str() else {
        return false;
    };
    if kind == "approval" && request["resource_id"].is_null() {
        return route == "/system?card=approvals";
    }
    let Some(id) = request["resource_id"].as_str() else {
        return false;
    };
    if id.trim().is_empty()
        || matches!(id, "." | "..")
        || id.contains(['/', '\\'])
        || id.chars().any(char::is_control)
    {
        return false;
    }
    let prefix = match kind {
        "workspace" => "/workspaces/",
        "conversation" => "/chat/",
        "approval" => "/system?card=approvals&approval=",
        _ => return false,
    };
    // Use the same form encoding as the backend, with path-safe spaces.
    let encoded =
        Url::parse_with_params("http://localhost/", [("id", id)]).expect("fixed loopback URL");
    let expected = encoded
        .query()
        .and_then(|q| q.strip_prefix("id="))
        .expect("single named parameter")
        .replace('+', "%20");
    route.strip_prefix(prefix) == Some(expected.as_str())
}
#[tauri::command]
pub(crate) async fn desktop_workbench_cover(
    view: tauri::Webview,
    app: tauri::AppHandle,
    scope: String,
    id: String,
) -> Result<tauri::ipc::Response, BridgeError> {
    super::trusted(&view).map_err(|e| BridgeError::error(403, e))?;
    let mut url = origin(&app)?;
    url.path_segments_mut().expect("loopback origin").extend([
        "api",
        "desktop",
        "workbench",
        "cover",
        object_id(Some(&id))?,
    ]);
    url.query_pairs_mut().append_pair("scope", &scope);
    let bytes = send(&app, Method::GET, url, None)
        .await?
        .bytes()
        .await
        .map_err(|_| BridgeError::error(503, "资源读取失败"))?;
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_navigation_accepts_only_requested_scoped_object_routes() {
        for (kind, id, route) in [
            ("workspace", "ab-12", "/workspaces/ab-12"),
            ("conversation", "c_a", "/chat/c_a"),
            ("workspace", "中 A+B", "/workspaces/%E4%B8%AD%20A%2BB"),
            ("approval", "p-1", "/system?card=approvals&approval=p-1"),
        ] {
            let request = json!({"kind":kind,"resource_id":id});
            assert!(valid_route(route, Some(&request)));
            for path in [
                "https://example.invalid",
                "/workspaces/../secret",
                "/chat/other",
                "/chat/c_a?redirect=x",
                "/system?card=approvals",
                "/system?card=settings",
            ] {
                assert!(!valid_route(path, Some(&request)));
            }
        }
        assert!(valid_route(
            "/system?card=approvals",
            Some(&json!({"kind":"approval","resource_id":null}))
        ));
        assert!(!valid_route(
            "/system?card=approvals",
            Some(&json!({"kind":"clock","resource_id":null}))
        ));
    }

    #[test]
    fn only_known_workbench_actions_generate_loopback_requests() {
        let local = Url::parse("http://127.0.0.1:31245").unwrap();
        for (operation, method, path) in [
            (Operation::Snapshot, Method::GET, ""),
            (Operation::Save, Method::PUT, ""),
            (Operation::History, Method::GET, "/history"),
            (Operation::Revision, Method::GET, "/history/4"),
            (Operation::Restore, Method::POST, "/restore"),
            (Operation::Reset, Method::POST, "/reset"),
            (Operation::Templates, Method::GET, "/templates"),
            (Operation::SaveTemplate, Method::POST, "/templates"),
            (Operation::Template, Method::GET, "/templates/object-1"),
            (Operation::Open, Method::POST, "/open"),
        ] {
            let (verb, url) =
                endpoint(local.clone(), &operation, Some("object-1"), Some(4)).unwrap();
            assert_eq!(verb, method);
            assert_eq!(
                url.as_str(),
                format!("http://127.0.0.1:31245/api/desktop/workbench{path}")
            );
        }
        for id in [
            "..",
            ".",
            "../other",
            "a/b",
            "a\\b",
            "?scope=other",
            "#fragment",
            "",
        ] {
            assert!(endpoint(local.clone(), &Operation::Template, Some(id), None).is_err());
        }
        assert!(serde_json::from_value::<Operation>(json!("fetch")).is_err());
    }
}
