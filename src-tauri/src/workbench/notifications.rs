use super::Wake;
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::RemoteDesktop::{
        WTSRegisterSessionNotification, WTSUnRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
    },
    UI::{
        Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId, EVENT_OBJECT_LOCATIONCHANGE,
            EVENT_SYSTEM_FOREGROUND, OBJID_WINDOW, WINEVENT_OUTOFCONTEXT, WM_DISPLAYCHANGE,
            WM_NCDESTROY, WM_SETTINGCHANGE, WM_WTSSESSION_CHANGE,
        },
    },
};

// Out-of-context WinEvents are delivered on the installing GUI thread. One
// workbench exists per process. No event carries keystrokes or window content.
thread_local! {static ACTIVE: RefCell<Option<Hooks>>=const {RefCell::new(None)};}
struct Hooks {
    board: HWND,
    foreground_hook: HWINEVENTHOOK,
    location_hook: HWINEVENTHOOK,
    foreground: HWND,
    session_notices: bool,
    wake: Arc<Wake>,
}
impl Hooks {
    unsafe fn watch_foreground(&mut self, window: HWND) {
        if self.foreground == window {
            return;
        }
        if !self.location_hook.is_invalid() {
            let _ = UnhookWinEvent(self.location_hook);
        }
        self.foreground = window;
        self.location_hook = HWINEVENTHOOK::default();
        if window.is_invalid() || window == self.board {
            return;
        }
        // Limit resize events to the foreground thread and its top-level window.
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(window, Some(&mut pid));
        if thread != 0 && pid != 0 {
            self.location_hook = SetWinEventHook(
                EVENT_OBJECT_LOCATIONCHANGE,
                EVENT_OBJECT_LOCATIONCHANGE,
                None,
                Some(foreground_event),
                pid,
                thread,
                WINEVENT_OUTOFCONTEXT,
            );
        }
    }
}
impl Drop for Hooks {
    fn drop(&mut self) {
        unsafe {
            if !self.foreground_hook.is_invalid() {
                let _ = UnhookWinEvent(self.foreground_hook);
            }
            if !self.location_hook.is_invalid() {
                let _ = UnhookWinEvent(self.location_hook);
            }
            if self.session_notices {
                let _ = WTSUnRegisterSessionNotification(self.board);
            }
        }
    }
}
unsafe extern "system" fn foreground_event(
    hook: HWINEVENTHOOK,
    event: u32,
    window: HWND,
    object: i32,
    child: i32,
    _thread: u32,
    _time: u32,
) {
    ACTIVE.with(|cell| {
        let Ok(mut active) = cell.try_borrow_mut() else {
            return;
        };
        let Some(state) = active.as_mut() else { return };
        if event == EVENT_SYSTEM_FOREGROUND && hook == state.foreground_hook {
            state.watch_foreground(window);
            state.wake.notify.notify_one();
        } else if hook == state.location_hook
            && window == state.foreground
            && object == OBJID_WINDOW.0
            && child == 0
        {
            state.wake.notify.notify_one();
        }
    });
}
unsafe extern "system" fn window_event(
    window: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _data: usize,
) -> LRESULT {
    match msg {
        WM_DISPLAYCHANGE | WM_SETTINGCHANGE | WM_WTSSESSION_CHANGE => ACTIVE.with(|cell| {
            if let Ok(active) = cell.try_borrow() {
                if let Some(state) = active.as_ref().filter(|s| s.board == window) {
                    state.wake.system_change();
                }
            }
        }),
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(window, Some(window_event), id);
            // Release hooks outside the borrow in case Windows re-enters the window.
            let old = ACTIVE.with(|cell| cell.borrow_mut().take_if(|s| s.board == window));
            drop(old);
        }
        _ => {}
    }
    DefSubclassProc(window, msg, w, l)
}

pub(super) fn subscribe(window: &tauri::WebviewWindow, wake: Arc<Wake>) -> Arc<AtomicBool> {
    let ready = Arc::new(AtomicBool::new(false));
    let subscribed = ready.clone();
    let board = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(hwnd) = board.hwnd() else {
            return;
        };
        unsafe {
            if !SetWindowSubclass(hwnd, Some(window_event), 1, 0).as_bool() {
                return;
            }
            let mut hooks = Hooks {
                board: hwnd,
                foreground_hook: SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(foreground_event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                foreground: HWND::default(),
                location_hook: HWINEVENTHOOK::default(),
                session_notices: WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)
                    .is_ok(),
                wake: wake.clone(),
            };
            hooks.watch_foreground(GetForegroundWindow());
            let complete = !hooks.foreground_hook.is_invalid() && hooks.session_notices;
            ACTIVE.with(|cell| cell.replace(Some(hooks)));
            subscribed.store(complete, Ordering::Release);
            wake.system_change();
        }
    });
    ready
}
