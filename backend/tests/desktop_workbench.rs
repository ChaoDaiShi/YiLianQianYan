use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tower::ServiceExt;
use yilian_backend::{
    api::build_router,
    app::state::AppServer,
    safety::{ControlSession, CONTROL_SESSION_HEADER},
    tools::RiskLevel,
};

const API: &str = "/api/desktop/workbench";
const TOKEN: &str = "desktop-workbench-integration-test-token";
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("yilian-desktop-workbench-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn server(&self) -> Arc<AppServer> {
        open(&self.0)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn open(root: &Path) -> Arc<AppServer> {
    Arc::new(
        AppServer::new_with_control_session(
            &root.join("app.db"),
            root.to_str().unwrap(),
            ControlSession::new(TOKEN).unwrap(),
        )
        .unwrap(),
    )
}
async fn request(
    router: &Router,
    method: &str,
    path: &str,
    body: Value,
    authorized: bool,
) -> (StatusCode, Vec<u8>) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if authorized {
        builder = builder.header(CONTROL_SESSION_HEADER, TOKEN);
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    (status, bytes)
}
async fn call(router: &Router, method: &str, suffix: &str, body: Value) -> (StatusCode, Value) {
    let (status, bytes) = request(router, method, &format!("{API}{suffix}"), body, true).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
async fn ok(router: &Router, method: &str, suffix: &str, body: Value) -> Value {
    let (status, value) = call(router, method, suffix, body).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}
fn put(scope: &Value, rev: i64, layout: &Value) -> Value {
    json!({"scope":scope,"expected_revision":rev,"layout":layout})
}

#[tokio::test]
async fn user_named_desktop_pages_can_grow_past_the_old_limit() {
    let fixture = Fixture::new();
    let routes = build_router(fixture.server());
    let initial = ok(&routes, "GET", "", Value::Null).await;
    let mut layout = initial["layout"].clone();
    let pages = layout["pages"].as_array_mut().unwrap();
    for index in 1..=34 {
        pages.push(json!({
            "id": format!("page-{index}"),
            "name": format!("专题 {index}"),
            "groups": [],
            "cards": []
        }));
    }
    let saved = ok(&routes, "PUT", "", put(&initial["scope"], 0, &layout)).await;
    assert_eq!(saved["layout"]["pages"].as_array().unwrap().len(), 35);
    drop(routes);
    let reopened = ok(&build_router(fixture.server()), "GET", "", Value::Null).await;
    assert_eq!(reopened["layout"], saved["layout"]);
}

#[tokio::test]
async fn launcher_bindings_are_local_and_templates_keep_game_tile_geometry() {
    let fixture = Fixture::new();
    let routes = build_router(fixture.server());
    let initial = ok(&routes, "GET", "", Value::Null).await;
    let scope = &initial["scope"];
    let mut layout = initial["layout"].clone();
    let pages = layout["pages"].as_array_mut().unwrap();
    pages.push(json!({"id":"apps","name":"应用","groups":[],"cards":[
        {"id":"app","kind":"application","resource_id":"0-0123456789abcdef","x":4,"y":1,"w":1,"h":2}]}));
    pages.push(json!({"id":"games","name":"游戏","groups":[],"cards":[
        {"id":"game","kind":"game","resource_id":"2-0123456789abcdef","x":8,"y":2,"w":1,"h":3}]}));
    let saved = ok(&routes, "PUT", "", put(scope, 0, &layout)).await;
    assert_eq!(
        saved["layout"]["pages"][2]["cards"][0]["resource_id"],
        "2-0123456789abcdef"
    );
    let template = ok(
        &routes,
        "POST",
        "/templates",
        json!({"scope":scope,"name":"本机页面","layout":layout}),
    )
    .await;
    let card = &template["layout"]["pages"][2]["cards"][0];
    assert!(card["resource_id"].is_null());
    assert_eq!(
        (card["kind"].as_str(), card["h"].as_u64()),
        (Some("game"), Some(3))
    );
    assert_eq!(
        call(
            &routes,
            "POST",
            "/open",
            json!({"scope":scope,"kind":"game","resource_id":"2-0123456789abcdef"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn desktop_card_can_move_to_the_far_edge_and_restore_a_six_column_layout() {
    let fixture = Fixture::new();
    let routes = build_router(fixture.server());
    let initial = ok(&routes, "GET", "", Value::Null).await;
    let scope = &initial["scope"];
    let mut layout = initial["layout"].clone();
    let width = layout["pages"][0]["cards"][0]["w"].as_u64().unwrap();
    layout["pages"][0]["cards"][0]["x"] = json!(48 - width);
    let saved = ok(&routes, "PUT", "", put(scope, 0, &layout)).await;
    assert_eq!(saved["layout"], layout);
    layout["pages"][0]["cards"][0]["x"] = json!(49 - width);
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &layout)).await.0,
        StatusCode::BAD_REQUEST
    );
    layout["pages"][0]["cards"][0]["x"] = json!(10);
    layout["pages"][0]["cards"][0]["w"] = json!(7);
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &layout)).await.0,
        StatusCode::BAD_REQUEST
    );
    let restored = ok(
        &routes,
        "POST",
        "/restore",
        json!({"scope":scope,"expected_revision":1,"revision":0}),
    )
    .await;
    assert_eq!(restored["layout"], initial["layout"]);
}

#[tokio::test]
async fn saves_are_scoped_atomic_and_roll_forward_on_restore() {
    let fixture = Fixture::new();
    let server = fixture.server();
    let routes = build_router(server.clone());
    assert_eq!(
        request(&routes, "GET", API, Value::Null, false).await.0,
        StatusCode::UNAUTHORIZED
    );
    let first = ok(&routes, "GET", "", Value::Null).await;
    let scope = &first["scope"];
    let mut a = first["layout"].clone();
    a["pages"][0]["name"] = json!("学习");
    let mut b = a.clone();
    b["pages"][0]["name"] = json!("答辩");
    let (one, two) = tokio::join!(
        call(&routes, "PUT", "", put(scope, 0, &a)),
        call(&routes, "PUT", "", put(scope, 0, &b))
    );
    assert!(matches!(
        (one.0, two.0),
        (StatusCode::OK, StatusCode::CONFLICT) | (StatusCode::CONFLICT, StatusCode::OK)
    ));
    let saved = ok(&routes, "GET", "", Value::Null).await;
    assert_eq!(saved["revision"], 1);
    let mut overlap = saved["layout"].clone();
    overlap["pages"][0]["cards"][1]["x"] = json!(0);
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &overlap)).await.0,
        StatusCode::BAD_REQUEST
    );
    let mut oversize = saved["layout"].clone();
    oversize["pages"][0]["cards"][1]["w"] = json!(65535);
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &oversize)).await.0,
        StatusCode::BAD_REQUEST
    );
    let mut dangling = saved["layout"].clone();
    dangling["pages"][0]["cards"][1]["group_id"] = json!("other-page");
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &dangling)).await.0,
        StatusCode::BAD_REQUEST
    );
    let mut future = saved["layout"].clone();
    future["version"] = json!(99);
    assert_eq!(
        call(&routes, "PUT", "", put(scope, 1, &future)).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&routes, "PUT", "", put(&json!("different"), 1, &a))
            .await
            .0,
        StatusCode::CONFLICT
    );

    drop(routes);
    drop(server);
    let routes = build_router(fixture.server());
    assert_eq!(ok(&routes, "GET", "", Value::Null).await, saved);
    let reset = ok(
        &routes,
        "POST",
        "/reset",
        json!({"scope":scope,"expected_revision":1}),
    )
    .await;
    assert_eq!(reset["revision"], 2);
    assert_eq!(reset["layout"], first["layout"]);
    let restore = ok(
        &routes,
        "POST",
        "/restore",
        json!({"scope":scope,"expected_revision":2,"revision":1}),
    )
    .await;
    assert_eq!(restore["revision"], 3);
    assert_eq!(restore["layout"], saved["layout"]);
    assert_eq!(
        ok(&routes, "GET", "/history", Value::Null)
            .await
            .as_array()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(
        ok(&routes, "GET", "/history/2", Value::Null).await["layout"],
        first["layout"]
    );
}

#[tokio::test]
async fn resource_resolution_and_portable_templates_respect_the_profile() {
    let fixture = Fixture::new();
    let server = fixture.server();
    let routes = build_router(server.clone());
    use base64::Engine as _;
    let image = base64::engine::general_purpose::STANDARD.decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2uoAAAAASUVORK5CYII="
    ).unwrap();
    let picture = server
        .resource_service
        .ingest("private-pic.png", "image/png", &image, json!({}))
        .unwrap();
    let rejected = server
        .resource_service
        .ingest("not-an-image.png", "image/png", b"plain text", json!({}))
        .unwrap();
    let chat = server.db.create_conversation("private chat").unwrap().id;
    let approval = server.approval_store.create(
        chat.clone(),
        "tool-call".into(),
        "write_file".into(),
        json!({"fixture_secret":"never projected"}),
        RiskLevel::High,
        "reason".into(),
        "local-user".into(),
    );
    let snap = ok(&routes, "GET", "", Value::Null).await;
    let scope = &snap["scope"];
    assert!(!snap.to_string().contains("fixture_secret"));
    let mut layout = snap["layout"].clone();
    let p = &mut layout["pages"][0];
    p["monitor_id"] = json!("private-monitor");
    p["cover_id"] = json!(picture.id);
    p["density"] = json!("compact");
    p["groups"] = json!([{"id":"g","name":"本周"}]);
    p["cards"] = json!([
        {"id":"p","kind":"approval","resource_id":approval.approval_id,"x":0,"y":0,"w":1,"h":1},
        {"id":"c","kind":"conversation","resource_id":chat,"group_id":"g","x":0,"y":0,"w":1,"h":1}]);
    ok(&routes, "PUT", "", put(scope, 0, &layout)).await;
    for (id, code) in [
        (&picture.id, StatusCode::OK),
        (&rejected.id, StatusCode::NOT_FOUND),
    ] {
        let resp = request(
            &routes,
            "GET",
            &format!("{API}/cover/{id}?scope={}", scope.as_str().unwrap()),
            Value::Null,
            true,
        )
        .await;
        assert_eq!(resp.0, code);
        if code == StatusCode::OK {
            assert_eq!(resp.1, image);
        }
    }
    let open = |kind: &str, id: &str| json!({"scope":scope,"kind":kind,"resource_id":id});
    assert_eq!(
        ok(&routes, "POST", "/open", open("conversation", &chat)).await["route"],
        format!("/chat/{chat}")
    );
    assert_eq!(
        ok(
            &routes,
            "POST",
            "/open",
            open("approval", &approval.approval_id)
        )
        .await["route"],
        format!("/system?card=approvals&approval={}", approval.approval_id)
    );
    server
        .approval_store
        .consume_for_rejection(&approval.approval_id, &chat)
        .unwrap();
    assert_eq!(
        call(
            &routes,
            "POST",
            "/open",
            open("approval", &approval.approval_id)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let settled = ok(&routes, "GET", "", Value::Null).await;
    assert!(settled["catalog"]["approvals"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        settled["catalog"]["settled_approvals"][0]["status"],
        "rejected"
    );
    let template = ok(
        &routes,
        "POST",
        "/templates",
        json!({"scope":scope,"name":"本地桌面","layout":layout}),
    )
    .await;
    let portable = template["layout"].to_string();
    for id in [&picture.id, &chat, &approval.approval_id] {
        assert!(!portable.contains(id));
    }
    assert!(!portable.contains("private-monitor"));
    let public_layout = &template["layout"];
    assert_eq!(public_layout["pages"][0]["groups"][0]["name"], "本周");
    let other_fixture = Fixture::new();
    let other = build_router(other_fixture.server());
    assert_eq!(
        call(
            &other,
            "GET",
            &format!("/history/1?scope={}", scope.as_str().unwrap()),
            Value::Null
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert!(ok(&other, "GET", "/templates", Value::Null)
        .await
        .as_array()
        .unwrap()
        .is_empty());
    let other_scope = ok(&other, "GET", "", Value::Null).await["scope"].clone();
    assert_eq!(
        call(&other, "PUT", "", put(&other_scope, 0, &layout))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    ok(&other, "PUT", "", put(&other_scope, 0, public_layout)).await;
    let mut changed = server.scoped_db.lease();
    changed.generation = "changed".into();
    server.scoped_db.activate_lease(changed);
    assert_eq!(
        call(&routes, "GET", "", Value::Null).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&routes, "POST", "/open", open("conversation", &chat))
            .await
            .0,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn pinned_resources_outlive_the_recent_window_and_show_removal() {
    let fixture = Fixture::new();
    let server = fixture.server();
    server.db.conn().execute_batch("WITH RECURSIVE rows(n) AS (
        VALUES(0) UNION ALL SELECT n+1 FROM rows WHERE n<205)
        INSERT INTO workspaces(id,name,status,created_at,updated_at)
        SELECT CASE WHEN n=0 THEN '桌面 +0' ELSE 'workspace-'||n END, 'workspace '||n, CASE WHEN n=0 THEN 'archived' ELSE 'active' END, n,n FROM rows;").unwrap();
    let routes = build_router(server.clone());
    let snap = ok(&routes, "GET", "", Value::Null).await;
    let entries = snap["catalog"]["workspaces"].as_array().unwrap();
    assert_eq!(entries.len(), 200);
    assert!(!entries.iter().any(|w| w["id"] == "桌面 +0"));
    let scope = &snap["scope"];
    let mut layout = snap["layout"].clone();
    layout["pages"][0]["cards"] =
        json!([{"id":"pinned","kind":"workspace","resource_id":"桌面 +0","x":0,"y":0,"w":2,"h":1}]);
    let saved = ok(&routes, "PUT", "", put(scope, 0, &layout)).await;
    let pinned = saved["catalog"]["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == "桌面 +0")
        .unwrap();
    assert_eq!(pinned["status"], "archived");
    let bound = json!({"scope":scope,"kind":"workspace","resource_id":"桌面 +0"});
    assert_eq!(
        ok(&routes, "POST", "/open", bound.clone()).await["route"],
        "/workspaces/%E6%A1%8C%E9%9D%A2%20%2B0"
    );
    server
        .db
        .conn()
        .execute(
            "UPDATE workspaces SET status='deleted' WHERE id='桌面 +0'",
            [],
        )
        .unwrap();
    assert_eq!(
        call(&routes, "POST", "/open", bound).await.0,
        StatusCode::NOT_FOUND
    );
    layout["pages"][0]["name"] = json!("改名");
    let updated = ok(&routes, "PUT", "", put(scope, 1, &layout)).await;
    assert_eq!(
        updated["layout"]["pages"][0]["cards"][0]["resource_id"],
        "桌面 +0"
    );
    assert!(!updated["catalog"]["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["id"] == "桌面 +0"));
}

#[tokio::test]
async fn upgrading_an_unversioned_layout_preserves_the_original_revision() {
    let fixture = Fixture::new();
    let old = r#"{"pages":[{"id":"old","name":"归档","groups":[],"cards":[]}]}"#;
    {
        let server = fixture.server();
        let conn = server.db.conn();
        conn.execute(
            "INSERT INTO desktop_layout_revisions VALUES(1,42,'save',?1)",
            [old],
        )
        .unwrap();
        conn.execute("DELETE FROM schema_migrations WHERE version=1151", [])
            .unwrap();
    }
    let server = fixture.server();
    let original: String = server
        .db
        .conn()
        .query_row(
            "SELECT layout_json FROM desktop_layout_revisions WHERE revision=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(original, old);
    let routes = build_router(server);
    let upgraded = ok(&routes, "GET", "", Value::Null).await;
    assert_eq!(upgraded["revision"], 2);
    assert_eq!(upgraded["layout"]["version"], 1);
    assert_eq!(upgraded["layout"]["pages"][0]["name"], "归档");
    assert_eq!(
        ok(&routes, "GET", "/history/2", Value::Null).await["reason"],
        "upgrade:1"
    );
    let restored = ok(
        &routes,
        "POST",
        "/restore",
        json!({"scope":upgraded["scope"],"expected_revision":2,"revision":1}),
    )
    .await;
    assert_eq!(restored["revision"], 3);
    assert_eq!(restored["layout"], upgraded["layout"]);
}
