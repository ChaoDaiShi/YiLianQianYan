use crate::floating;
#[cfg(any(not(windows), test))]
use geometry::Placement;
use geometry::{Rect, Saved, Screen};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[cfg(not(windows))]
use tauri::{PhysicalPosition, PhysicalSize};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub(crate) mod bridge;
mod geometry;
#[cfg(windows)]
mod notifications;
#[cfg(windows)]
mod platform;
pub(crate) mod preferences;
#[cfg(windows)]
mod region_geometry;
#[cfg(windows)]
mod shell;
#[cfg(windows)]
pub(crate) mod shortcuts;
pub(crate) const LABEL: &str = floating::DESKTOP_WIDGET_LABEL;

#[derive(Default)]
pub(crate) struct Controller(Mutex<Host>);
#[derive(Default)]
struct Host {
    scope: String,
    file: PathBuf,
    saved: Saved,
    live: Option<Live>,
    #[cfg(windows)]
    enabled: bool,
}
struct Live {
    screens: Vec<Screen>,
    actual: Rect,
    policy_hidden: bool,
    session_locked: bool,
    visible: bool,
    editing: bool,
    summoned: bool,
    cancel: CancellationToken,
}

pub(super) fn trusted(view: &tauri::Webview) -> Result<(), String> {
    if !matches!(view.label(), "main" | "desktop-widget") {
        return Err("工作台命令仅对本应用的主窗口和桌面工作台开放".into());
    }
    crate::browser::trusted_app_origin(view)
}
fn strerr(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn screens(app: &AppHandle) -> Result<Vec<Screen>, String> {
    let primary = app.primary_monitor().map_err(strerr)?;
    app.available_monitors()
        .map_err(strerr)?
        .into_iter()
        .enumerate()
        .map(|(i, m)| {
            let work = m.work_area();
            let name = m.name().cloned().unwrap_or_else(|| format!("monitor-{i}"));
            #[cfg(windows)]
            let id = platform::monitor_id(&name).unwrap_or_else(|| name.clone());
            #[cfg(not(windows))]
            let id = name.clone();
            Ok(Screen {
                id,
                label: format!(
                    "显示器 {} · {} × {} · {}%",
                    i + 1,
                    m.size().width,
                    m.size().height,
                    (m.scale_factor() * 100.).round()
                ),
                scale: m.scale_factor(),
                area: Rect {
                    x: work.position.x,
                    y: work.position.y,
                    width: work.size.width,
                    height: work.size.height,
                },
                primary: primary
                    .as_ref()
                    .is_some_and(|p| p.position() == m.position() && p.size() == m.size()),
            })
        })
        .collect()
}
#[cfg(not(windows))]
fn rect(win: &WebviewWindow) -> Result<Rect, String> {
    let p = win.outer_position().map_err(strerr)?;
    let s = win.outer_size().map_err(strerr)?;
    Ok(Rect {
        x: p.x,
        y: p.y,
        width: s.width,
        height: s.height,
    })
}
async fn project(
    win: &WebviewWindow,
    screen: &Screen,
    saved: &Saved,
    initialize: bool,
) -> Result<Rect, String> {
    #[cfg(windows)]
    {
        let _ = saved;
        shell::project(win, screen.area, initialize).await
    }
    #[cfg(not(windows))]
    {
        let _ = initialize;
        let wanted = saved
            .placements
            .get(&screen.id)
            .copied()
            .unwrap_or_default()
            .project(screen);
        win.set_position(PhysicalPosition::new(wanted.x, wanted.y))
            .map_err(strerr)?;
        let size = win.inner_size().map_err(strerr)?;
        let outer = win.outer_size().map_err(strerr)?;
        let w = wanted
            .width
            .saturating_sub(outer.width.saturating_sub(size.width))
            .max(1);
        let h = wanted
            .height
            .saturating_sub(outer.height.saturating_sub(size.height))
            .max(1);
        win.set_size(PhysicalSize::new(w, h)).map_err(strerr)?;
        rect(win)
    }
}
fn screen_for_rect(screens: &[Screen], rect: Rect) -> Option<&Screen> {
    let x = i64::from(rect.x) + i64::from(rect.width) / 2;
    let y = i64::from(rect.y) + i64::from(rect.height) / 2;
    screens.iter().find(|m| {
        x >= i64::from(m.area.x)
            && x < i64::from(m.area.x) + i64::from(m.area.width)
            && y >= i64::from(m.area.y)
            && y < i64::from(m.area.y) + i64::from(m.area.height)
    })
}
fn file(app: &AppHandle, scope: &str) -> Result<PathBuf, String> {
    let root = match std::env::var_os("YILIAN_DATA_DIR") {
        Some(path) => PathBuf::from(path),
        None => app.path().app_local_data_dir().map_err(strerr)?,
    };
    let name: String = scope.bytes().map(|b| format!("{b:02x}")).collect();
    Ok(root.join("desktop-workbench").join(format!("{name}.json")))
}
impl Host {
    fn bind(&mut self, file: PathBuf, scope: String) -> Result<(), String> {
        if self.scope == scope {
            return Ok(());
        }
        self.saved = Saved::load(&file)?;
        self.file = file;
        self.scope = scope;
        if let Some(live) = &mut self.live {
            live.screens.clear();
        }
        Ok(())
    }
}
#[cfg(any(not(windows), test))]
fn remember(
    saved: &mut Saved,
    file: &std::path::Path,
    displays: &[Screen],
    current: Rect,
) -> Result<(), String> {
    if let Some(screen) = screen_for_rect(displays, current) {
        // Automatic displacement after an unplug is only a temporary projection.
        // Keep the missing monitor identity until the user picks another explicitly.
        let preference_missing = saved
            .preferred
            .as_ref()
            .is_some_and(|id| !displays.iter().any(|m| m.id == *id));
        let mut next = saved.clone();
        if !preference_missing && (saved.preferred.is_some() || !screen.primary) {
            next.preferred = Some(screen.id.clone());
        }
        next.placements
            .insert(screen.id.clone(), Placement::capture(current, screen));
        next.save(file)?;
        *saved = next;
    }
    Ok(())
}

fn fullscreen(win: &WebviewWindow) -> Result<bool, String> {
    #[cfg(windows)]
    {
        Ok(floating::foreground_fills_monitor(
            win.hwnd().map_err(strerr)?,
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = win;
        Ok(false)
    }
}

fn session_locked() -> bool {
    #[cfg(windows)]
    {
        // The fixture runs on a separate desktop and may run while the physical session is locked.
        crate::browser::fixture_root().is_none() && platform::locked()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(not(windows))]
fn save_geometry(app: &AppHandle, win: &WebviewWindow, host: &mut Host) -> Result<(), String> {
    if !win.is_minimized().map_err(strerr)? && !win.is_maximized().map_err(strerr)? {
        let current = rect(win)?;
        let displays = screens(app)?;
        if host
            .live
            .as_ref()
            .is_some_and(|l| !l.policy_hidden && l.screens == displays && l.actual != current)
        {
            remember(&mut host.saved, &host.file, &displays, current)?;
            if let Some(live) = &mut host.live {
                live.actual = current;
            }
        }
    }
    Ok(())
}

async fn sync(app: &AppHandle, refresh_system: bool) -> Result<(), String> {
    let controller = app.state::<Controller>();
    let mut host = controller.0.lock().await;
    let Host {
        live, saved, file, ..
    } = &mut *host;
    #[cfg(windows)]
    let _ = file;
    let Some(live) = live.as_mut() else {
        return Ok(());
    };
    let Some(win) = app.get_webview_window(LABEL) else {
        return Ok(());
    };
    let changed = if refresh_system || live.screens.is_empty() {
        live.session_locked = session_locked();
        let displays = screens(app)?;
        let changed = displays != live.screens;
        if changed {
            live.screens = displays;
        }
        changed
    } else {
        false
    };
    #[cfg(windows)]
    let attached = if let Some(screen) = saved.target(&live.screens) {
        match project(&win, screen, saved, false).await {
            Ok(rect) => {
                live.actual = rect;
                true
            }
            Err(e) => {
                tracing::debug!(%e, "desktop workbench shell unavailable");
                false
            }
        }
    } else {
        false
    };
    #[cfg(not(windows))]
    let attached = {
        if changed {
            if let Some(screen) = saved.target(&live.screens) {
                live.actual = project(&win, screen, saved, false).await?;
            }
        }
        true
    };
    let hidden = !attached || live.session_locked || fullscreen(&win)?;
    if hidden != live.policy_hidden {
        if hidden {
            win.hide()
        } else {
            #[cfg(not(windows))]
            win.set_always_on_bottom(!live.editing).map_err(strerr)?;
            live.summoned = false;
            win.show()
        }
        .map_err(strerr)?;
        live.policy_hidden = hidden;
    }
    let visible =
        !hidden && win.is_visible().map_err(strerr)? && !win.is_minimized().map_err(strerr)?;
    #[cfg(not(windows))]
    let active_screen_changed = if !changed && visible && !win.is_maximized().map_err(strerr)? {
        let current = rect(&win)?;
        let screen_changed =
            screen_for_rect(&live.screens, current) != screen_for_rect(&live.screens, live.actual);
        if live.actual != current {
            remember(saved, file, &live.screens, current)?;
            live.actual = current;
        }
        screen_changed
    } else {
        false
    };
    #[cfg(windows)]
    let active_screen_changed = false;
    if changed || active_screen_changed || live.visible != visible {
        live.visible = visible;
        let _ = app.emit_to(LABEL, "desktop-workbench:visibility", visible);
        let _ = app.emit_to("main", "desktop-workbench:changed", true);
    }
    #[cfg(not(windows))]
    if live.summoned && !live.editing && !win.is_focused().map_err(strerr)? {
        win.set_always_on_bottom(true).map_err(strerr)?;
        live.summoned = false;
    }
    Ok(())
}

#[derive(Default)]
struct Wake {
    notify: tokio::sync::Notify,
    system: AtomicBool,
}
impl Wake {
    fn system_change(&self) {
        self.system.store(true, Ordering::Release);
        self.notify.notify_one();
    }
}

fn watch(app: AppHandle, win: &WebviewWindow, cancel: CancellationToken) {
    let destroyed = cancel.clone();
    let owner = app.clone();
    let wake = Arc::new(Wake::default());
    let moved = wake.clone();
    #[cfg(windows)]
    let subscribed = notifications::subscribe(win, wake.clone());
    #[cfg(not(windows))]
    let subscribed = Arc::new(AtomicBool::new(false));
    win.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            destroyed.cancel();
            let _ = owner.emit_to("main", "desktop-workbench:changed", false);
            let _ = owner.emit_to("main", "floating:closed", LABEL);
        }
        tauri::WindowEvent::Moved(_)
        | tauri::WindowEvent::Resized(_)
        | tauri::WindowEvent::Focused(_) => moved.notify.notify_one(),
        tauri::WindowEvent::ScaleFactorChanged { .. } => moved.system_change(),
        _ => {}
    });
    tauri::async_runtime::spawn(async move {
        let mut last_system = tokio::time::Instant::now();
        loop {
            let fallback = Duration::from_secs(if subscribed.load(Ordering::Acquire) {
                20
            } else {
                2
            });
            let system = tokio::select! {biased;
                _=cancel.cancelled()=>break,
                _=tokio::time::sleep_until(last_system+fallback)=>true,
                _=wake.notify.notified()=>{
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    wake.system.swap(false,Ordering::AcqRel)
                }
            };
            if cancel.is_cancelled() {
                break;
            }
            if system {
                last_system = tokio::time::Instant::now();
            }
            if let Err(e) = sync(&app, system).await {
                tracing::debug!(%e,"desktop workbench state refresh");
            }
        }
        #[cfg(windows)]
        recover(&app).await;
    });
}

#[cfg(windows)]
async fn recover(app: &AppHandle) {
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let controller = app.state::<Controller>();
        let mut host = controller.0.lock().await;
        if !host.enabled || app.get_webview_window(LABEL).is_some() {
            return;
        }
        match shell::parent(app).await {
            Ok(Some(_)) => match open_window(app, &mut host).await {
                Ok(()) => return,
                Err(e) => {
                    tracing::debug!(%e, "desktop workbench could not reattach after shell restart")
                }
            },
            Ok(None) => (),
            Err(e) => {
                tracing::debug!(%e, "desktop workbench shell recovery interrupted");
                return;
            }
        }
    }
}
pub(crate) async fn set_open(app: &AppHandle, open: bool) -> Result<(), String> {
    update_open(app, open, false).await
}

pub(super) async fn set_open_restored(app: &AppHandle) -> Result<(), String> {
    update_open(app, true, true).await
}

async fn update_open(app: &AppHandle, open: bool, restore: bool) -> Result<(), String> {
    let controller = app.state::<Controller>();
    let mut host = controller.0.lock().await;
    if !open {
        if let Some(win) = app.get_webview_window(LABEL) {
            #[cfg(not(windows))]
            save_geometry(app, &win, &mut host)?;
            // The editor handles the confirmation for unpublished changes.
            if host.live.as_ref().is_some_and(|live| live.editing) {
                if !session_locked() && !fullscreen(&win)? {
                    #[cfg(not(windows))]
                    win.unminimize().map_err(strerr)?;
                    win.show().map_err(strerr)?;
                    #[cfg(not(windows))]
                    win.set_focus().map_err(strerr)?;
                }
                return win.close().map_err(strerr);
            }
            destroy(&win, &host).await?;
        } else {
            let scope = bridge::scope(app).await?;
            host.bind(file(app, &scope)?, scope)?;
        }
        return disable(&mut host);
    }
    let scope = bridge::scope(app).await?;
    host.bind(file(app, &scope)?, scope)?;
    if restore
        && !host
            .file
            .with_extension("enabled")
            .try_exists()
            .map_err(strerr)?
    {
        return Ok(());
    }
    if let Some(win) = app.get_webview_window(LABEL) {
        let locked = session_locked();
        let hidden = locked || fullscreen(&win)?;
        if let Some(live) = &mut host.live {
            live.summoned = !hidden;
            live.policy_hidden = hidden;
            live.session_locked = locked;
        }
        if hidden {
            win.hide().map_err(strerr)?;
        } else {
            #[cfg(not(windows))]
            {
                win.set_always_on_bottom(false).map_err(strerr)?;
                win.unminimize().map_err(strerr)?;
                win.set_focus().map_err(strerr)?;
            }
            win.show().map_err(strerr)?;
        }
    } else {
        open_window(app, &mut host).await?;
    }
    #[cfg(windows)]
    {
        host.enabled = true;
    }
    preferences::set_enabled(&host.file, true)
}

async fn open_window(app: &AppHandle, host: &mut Host) -> Result<(), String> {
    let displays = screens(app)?;
    let screen = host.saved.target(&displays).ok_or("找不到可用显示器")?;
    #[cfg(windows)]
    let parent = shell::parent(app)
        .await?
        .ok_or("找不到 Windows Explorer 的桌面窗口")?;
    let builder = WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("floating/desktop-widget".into()),
    )
    .title("忆涟桌面工作台")
    .inner_size(690.0, 440.0)
    .resizable(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false);
    #[cfg(windows)]
    let builder = {
        use windows::Win32::Foundation::HWND;
        builder
            .parent_raw(HWND(parent as *mut _))
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .transparent(true)
    };
    #[cfg(all(debug_assertions, feature = "native-browser-fixture"))]
    let builder = builder.data_directory(
        crate::browser::fixture_root()
            .ok_or("缺少测试资料目录")?
            .join("main-webview"),
    );
    let win = builder.build().map_err(strerr)?;
    let setup = async {
        let actual = project(&win, screen, &host.saved, true).await?;
        let locked = session_locked();
        let hidden = locked || fullscreen(&win)?;
        if !hidden {
            win.show().map_err(strerr)?;
            #[cfg(not(windows))]
            win.set_focus().map_err(strerr)?;
        }
        Ok::<_, String>((actual, hidden, locked))
    }
    .await;
    let (actual, hidden, locked) = match setup {
        Ok(actual) => actual,
        Err(e) => {
            let _ = win.destroy();
            return Err(e);
        }
    };
    let cancel = CancellationToken::new();
    host.live = Some(Live {
        screens: displays,
        actual,
        policy_hidden: hidden,
        session_locked: locked,
        visible: !hidden,
        editing: false,
        summoned: !hidden,
        cancel: cancel.clone(),
    });
    watch(app.clone(), &win, cancel);
    let _ = app.emit_to("main", "desktop-workbench:changed", true);
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorState {
    monitors: Vec<MonitorOption>,
    preferred_monitor_id: Option<String>,
    active_monitor_id: Option<String>,
    visible: bool,
    open: bool,
}
#[derive(Serialize)]
struct MonitorOption {
    id: String,
    label: String,
    scale: f64,
}
async fn monitor_state(
    app: &AppHandle,
    change: Option<Option<String>>,
) -> Result<MonitorState, String> {
    let controller = app.state::<Controller>();
    let mut host = controller.0.lock().await;
    let scope = bridge::scope(app).await?;
    host.bind(file(app, &scope)?, scope)?;
    let displays = screens(app)?;
    let win = app.get_webview_window(LABEL);
    if let Some(next) = change {
        if next
            .as_ref()
            .is_some_and(|id| !displays.iter().any(|m| &m.id == id))
        {
            return Err("目标显示器已断开".into());
        }
        let mut saved = host.saved.clone();
        #[cfg(not(windows))]
        if let Some(win) = &win {
            if !win.is_minimized().map_err(strerr)? && !win.is_maximized().map_err(strerr)? {
                let original = rect(win)?;
                if let Some(current) = screen_for_rect(&displays, original) {
                    saved
                        .placements
                        .insert(current.id.clone(), Placement::capture(original, current));
                }
            }
        }
        saved.preferred = next;
        let screen = saved.target(&displays).ok_or("找不到可用显示器")?;
        #[cfg(windows)]
        let previous = host.live.as_ref().map(|live| live.actual);
        #[cfg(not(windows))]
        let previous = win.as_ref().map(rect).transpose()?;
        let projected = match &win {
            Some(win) => Some(project(win, screen, &saved, false).await?),
            None => None,
        };
        if let Err(error) = saved.save(&host.file) {
            if let (Some(win), Some(before)) = (&win, previous) {
                if let Some(screen) = screen_for_rect(&displays, before) {
                    let rollback = host.saved.clone();
                    #[cfg(not(windows))]
                    let rollback = {
                        let mut rollback = rollback;
                        rollback
                            .placements
                            .insert(screen.id.clone(), Placement::capture(before, screen));
                        rollback
                    };
                    let _ = project(win, screen, &rollback, false).await;
                }
            }
            return Err(error);
        }
        if let (Some(live), Some(rect)) = (&mut host.live, projected) {
            live.actual = rect;
            live.screens = displays.clone();
        }
        host.saved = saved;
        let _ = app.emit_to("main", "desktop-workbench:changed", win.is_some());
        if let Some(win) = &win {
            let _ = app.emit_to(
                LABEL,
                "desktop-workbench:visibility",
                win.is_visible().map_err(strerr)? && !win.is_minimized().map_err(strerr)?,
            );
        }
    }
    #[cfg(windows)]
    let active = host.saved.target(&displays).map(|screen| screen.id.clone());
    #[cfg(not(windows))]
    let active = win
        .as_ref()
        .and_then(|w| rect(w).ok())
        .and_then(|r| screen_for_rect(&displays, r))
        .or_else(|| host.saved.target(&displays))
        .map(|s| s.id.clone());
    let visible = win
        .as_ref()
        .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true));
    Ok(MonitorState {
        monitors: displays
            .into_iter()
            .map(|s| MonitorOption {
                id: s.id,
                label: s.label,
                scale: s.scale,
            })
            .collect(),
        preferred_monitor_id: host.saved.preferred.clone(),
        active_monitor_id: active,
        visible,
        open: win.is_some(),
    })
}
#[tauri::command]
pub(crate) async fn desktop_workbench_monitors(
    view: tauri::Webview,
    app: AppHandle,
) -> Result<MonitorState, String> {
    trusted(&view)?;
    monitor_state(&app, None).await
}
#[tauri::command]
pub(crate) async fn desktop_workbench_monitor_set(
    view: tauri::Webview,
    app: AppHandle,
    monitor_id: Option<String>,
) -> Result<MonitorState, String> {
    trusted(&view)?;
    monitor_state(&app, Some(monitor_id)).await
}
#[tauri::command]
pub(crate) async fn desktop_workbench_edit(
    view: tauri::Webview,
    app: AppHandle,
    editing: bool,
) -> Result<(), String> {
    if view.label() != LABEL {
        return Err("只能从桌面工作台更改编辑状态".into());
    }
    trusted(&view)?;
    let controller = app.state::<Controller>();
    let mut host = controller.0.lock().await;
    let live = host
        .live
        .as_mut()
        .filter(|v| !v.cancel.is_cancelled())
        .ok_or("工作台未打开")?;
    #[cfg(not(windows))]
    {
        let win = view.window();
        win.set_always_on_bottom(!editing).map_err(strerr)?;
        if editing {
            win.set_focus().map_err(strerr)?;
        }
    }
    #[cfg(windows)]
    if editing {
        let win = app.get_webview_window(LABEL).ok_or("工作台未打开")?;
        shell::regions(
            &win,
            vec![Region {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            }],
            [1.0, 1.0],
        )
        .await?;
    }
    live.editing = editing;
    live.summoned = false;
    Ok(())
}

#[tauri::command]
pub(crate) async fn desktop_workbench_close(
    view: tauri::Webview,
    app: AppHandle,
) -> Result<(), String> {
    if view.label() != LABEL {
        return Err("只能关闭当前工作台".into());
    }
    trusted(&view)?;
    let controller = app.state::<Controller>();
    let mut host = controller.0.lock().await;
    if let Some(win) = app.get_webview_window(LABEL) {
        #[cfg(not(windows))]
        save_geometry(&app, &win, &mut host)?;
        destroy(&win, &host).await?;
    }
    disable(&mut host)
}

async fn destroy(win: &WebviewWindow, host: &Host) -> Result<(), String> {
    win.destroy().map_err(strerr)?;
    if let Some(live) = &host.live {
        // The native destruction event confirms Windows has dropped the card region.
        tokio::time::timeout(Duration::from_secs(5), live.cancel.cancelled())
            .await
            .map_err(|_| "桌面工作台尚未完成关闭")?;
    }
    Ok(())
}

fn disable(host: &mut Host) -> Result<(), String> {
    #[cfg(windows)]
    {
        host.enabled = false;
    }
    if !host.file.as_os_str().is_empty() {
        preferences::set_enabled(&host.file, false)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[tauri::command]
pub(crate) async fn desktop_workbench_regions(
    view: tauri::Webview,
    app: AppHandle,
    regions: Vec<Region>,
    viewport_width: f64,
    viewport_height: f64,
) -> Result<(), String> {
    if view.label() != LABEL {
        return Err("只能从桌面工作台设置卡片区域".into());
    }
    trusted(&view)?;
    #[cfg(windows)]
    {
        let controller = app.state::<Controller>();
        let _host = controller.0.lock().await;
        let win = app.get_webview_window(LABEL).ok_or("工作台未打开")?;
        shell::regions(&win, regions, [viewport_width, viewport_height]).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, regions, viewport_width, viewport_height);
        Ok(())
    }
}
