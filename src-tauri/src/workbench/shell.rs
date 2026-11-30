use super::{geometry::Rect, region_geometry::physical_rect, strerr, Region};
use tauri::WebviewWindow;
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::{
            ClientToScreen, CombineRgn, CreateRectRgn, DeleteObject, ScreenToClient, SetWindowRgn,
            HRGN, RGN_OR,
        },
        UI::{
            HiDpi::{
                AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext,
                GetWindowDpiAwarenessContext,
            },
            WindowsAndMessaging::{
                FindWindowExW, GetAncestor, GetClientRect, GetShellWindow, GetWindow,
                GetWindowRect, GetWindowThreadProcessId, IsWindowVisible, SetParent, SetWindowPos,
                GA_PARENT, GW_HWNDPREV, HWND_TOP, SWP_FRAMECHANGED, SWP_NOACTIVATE,
            },
        },
    },
};

unsafe fn process_id(hwnd: HWND) -> u32 {
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    pid
}

unsafe fn desktop_view(owner: HWND, shell_pid: u32) -> Option<HWND> {
    if process_id(owner) != shell_pid || !IsWindowVisible(owner).as_bool() {
        return None;
    }
    let view = FindWindowExW(Some(owner), None, w!("SHELLDLL_DefView"), PCWSTR::null()).ok()?;
    (process_id(view) == shell_pid).then_some(view)
}

unsafe fn desktop() -> Option<(HWND, HWND)> {
    // Explorer places DefView directly under Progman or one of its top-level WorkerW windows.
    let shell = GetShellWindow();
    #[cfg(all(debug_assertions, feature = "native-browser-fixture"))]
    let shell = if shell.is_invalid() && crate::browser::fixture_root().is_some() {
        FindWindowExW(None, None, w!("Progman"), PCWSTR::null()).ok()?
    } else {
        shell
    };
    let shell_pid = process_id(shell);
    if shell_pid == 0 {
        return None;
    }
    let mut fallback = desktop_view(shell, shell_pid).map(|view| (shell, view));
    if fallback.is_some_and(|(_, view)| IsWindowVisible(view).as_bool()) {
        return fallback;
    }
    let mut previous = None;
    while let Ok(owner) = FindWindowExW(None, previous, w!("WorkerW"), PCWSTR::null()) {
        if let Some(view) = desktop_view(owner, shell_pid) {
            if IsWindowVisible(view).as_bool() {
                return Some((owner, view));
            }
            fallback.get_or_insert((owner, view));
        }
        previous = Some(owner);
    }
    // A desktop that hides its icons still has a valid icon host.
    fallback
}

async fn on_window<T: Send + 'static>(
    win: &WebviewWindow,
    run: impl FnOnce(HWND) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let board = win.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    win.run_on_main_thread(move || {
        let result = board.hwnd().map_err(strerr).and_then(run);
        let _ = send.send(result);
    })
    .map_err(strerr)?;
    receive.await.map_err(|_| "桌面工作台窗口已关闭")?
}

pub(super) async fn project(
    win: &WebviewWindow,
    area: Rect,
    initialize: bool,
) -> Result<Rect, String> {
    on_window(win, move |hwnd| unsafe {
        if initialize {
            set_regions(hwnd, &[], [1.0, 1.0])?;
        }
        let (parent, icons) = desktop().ok_or("找不到 Windows Explorer 的桌面窗口")?;
        let reparent = GetAncestor(hwnd, GA_PARENT) != parent;
        if reparent {
            // Reparenting across DPI awareness modes can change the entire app's DPI mode.
            if !AreDpiAwarenessContextsEqual(
                GetWindowDpiAwarenessContext(parent),
                GetWindowDpiAwarenessContext(hwnd),
            )
            .as_bool()
            {
                return Err("工作台和 Windows 桌面的 DPI 模式不一致".into());
            }
            let result = SetParent(hwnd, Some(parent));
            if GetAncestor(hwnd, GA_PARENT) != parent {
                return Err(result
                    .err()
                    .map(strerr)
                    .unwrap_or_else(|| "无法挂载到 Windows 桌面".into()));
            }
        }
        let mut current = RECT::default();
        GetWindowRect(hwnd, &mut current).map_err(strerr)?;
        let intended = RECT {
            left: area.x,
            top: area.y,
            right: area.x + area.width as i32,
            bottom: area.y + area.height as i32,
        };
        let mut previous = GetWindow(icons, GW_HWNDPREV);
        while let Ok(sibling) = previous {
            if sibling == hwnd {
                break;
            }
            previous = GetWindow(sibling, GW_HWNDPREV);
        }
        if reparent || current != intended || previous.is_err() {
            let mut point = POINT {
                x: area.x,
                y: area.y,
            };
            ScreenToClient(parent, &mut point).ok().map_err(strerr)?;
            SetWindowPos(
                hwnd,
                Some(HWND_TOP),
                point.x,
                point.y,
                area.width as i32,
                area.height as i32,
                SWP_NOACTIVATE | SWP_FRAMECHANGED,
            )
            .map_err(strerr)?;
        }
        Ok(area)
    })
    .await
}

/// A window region owns only the visible card geometry. The rest of Explorer's icon view
/// remains unobstructed for normal desktop input and paint.
unsafe fn set_regions(hwnd: HWND, regions: &[Region], viewport: [f64; 2]) -> Result<(), String> {
    let mut client = RECT::default();
    let mut outer = RECT::default();
    let mut offset = POINT::default();
    GetClientRect(hwnd, &mut client).map_err(strerr)?;
    GetWindowRect(hwnd, &mut outer).map_err(strerr)?;
    ClientToScreen(hwnd, &mut offset).ok().map_err(strerr)?;
    let size = [client.right, client.bottom];
    let offset_x = offset.x - outer.left;
    let offset_y = offset.y - outer.top;
    let combined = OwnedRegion::create([0, 0, 0, 0])?;
    for region in regions {
        if let Some([left, top, right, bottom]) = physical_rect(
            [region.x, region.y, region.width, region.height],
            viewport,
            size,
        ) {
            let rect = OwnedRegion::create([
                left + offset_x,
                top + offset_y,
                right + offset_x,
                bottom + offset_y,
            ])?;
            if CombineRgn(Some(combined.0), Some(combined.0), Some(rect.0), RGN_OR).0 == 0 {
                return Err("无法合并桌面卡片区域".into());
            }
        }
    }
    if SetWindowRgn(hwnd, Some(combined.0), true) == 0 {
        return Err("无法应用桌面卡片区域".into());
    }
    // Windows takes ownership of a successfully installed region.
    std::mem::forget(combined);
    Ok(())
}

struct OwnedRegion(HRGN);
impl OwnedRegion {
    fn create([left, top, right, bottom]: [i32; 4]) -> Result<Self, String> {
        let handle = unsafe { CreateRectRgn(left, top, right, bottom) };
        if handle.is_invalid() {
            Err("无法创建桌面卡片区域".into())
        } else {
            Ok(Self(handle))
        }
    }
}
impl Drop for OwnedRegion {
    fn drop(&mut self) {
        let _ = unsafe { DeleteObject(self.0.into()) };
    }
}

pub(super) async fn regions(
    win: &WebviewWindow,
    regions: Vec<Region>,
    viewport: [f64; 2],
) -> Result<(), String> {
    on_window(win, move |hwnd| unsafe {
        set_regions(hwnd, &regions, viewport)
    })
    .await
}

pub(super) async fn parent(app: &tauri::AppHandle) -> Result<Option<isize>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = unsafe {
            if let Some((parent, _)) = desktop() {
                // Create the workbench as a child so Tao keeps WS_CHILD when it shows the window.
                if AreDpiAwarenessContextsEqual(
                    GetWindowDpiAwarenessContext(parent),
                    GetThreadDpiAwarenessContext(),
                )
                .as_bool()
                {
                    Ok(Some(parent.0 as isize))
                } else {
                    Err("工作台和 Windows 桌面的 DPI 模式不一致".into())
                }
            } else {
                Ok(None)
            }
        };
        let _ = send.send(result);
    })
    .map_err(strerr)?;
    receive.await.map_err(strerr)?
}
