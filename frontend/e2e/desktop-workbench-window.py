"""Build or inspect native test windows on the private workbench desktop."""
import ctypes
from ctypes import wintypes as wt
import json
import sys

user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
gdi = ctypes.WinDLL("gdi32", use_last_error=True)
WS_CHILD = 0x40000000
WS_VISIBLE = 0x10000000
WS_POPUP = 0x80000000


def bind(dll, name, result, *args):
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = args
    return function


get_thread_id = bind(kernel, "GetCurrentThreadId", wt.DWORD)
get_thread_desktop = bind(user, "GetThreadDesktop", wt.HANDLE, wt.DWORD)
get_object_info = bind(
    user, "GetUserObjectInformationW", wt.BOOL,
    wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD),
)
name = ctypes.create_unicode_buffer(256)
length = wt.DWORD()
desktop = get_thread_desktop(get_thread_id())
if not get_object_info(desktop, 2, name, ctypes.sizeof(name), ctypes.byref(length)) or not name.value.startswith("YiLianWorkbenchQA-"):
    raise SystemExit("Requires the private workbench QA desktop.")

# Match Tauri's awareness for cross-process parenting and query physical pixels.
set_dpi_context = bind(user, "SetThreadDpiAwarenessContext", wt.HANDLE, wt.HANDLE)
if not set_dpi_context(ctypes.c_void_p(-4)):
    raise ctypes.WinError(ctypes.get_last_error())

find_window = bind(user, "FindWindowW", wt.HWND, wt.LPCWSTR, wt.LPCWSTR)
find_child = bind(user, "FindWindowExW", wt.HWND, wt.HWND, wt.HWND, wt.LPCWSTR, wt.LPCWSTR)
get_pid = bind(user, "GetWindowThreadProcessId", wt.DWORD, wt.HWND, ctypes.POINTER(wt.DWORD))
get_parent = bind(user, "GetAncestor", wt.HWND, wt.HWND, wt.UINT)
get_class = bind(user, "GetClassNameW", ctypes.c_int, wt.HWND, wt.LPWSTR, ctypes.c_int)
get_foreground = bind(user, "GetForegroundWindow", wt.HWND)
get_style = bind(user, "GetWindowLongW", wt.LONG, wt.HWND, ctypes.c_int)
get_rect = bind(user, "GetWindowRect", wt.BOOL, wt.HWND, ctypes.POINTER(wt.RECT))
get_window = bind(user, "GetWindow", wt.HWND, wt.HWND, wt.UINT)
get_dpi = bind(user, "GetDpiForWindow", wt.UINT, wt.HWND)
get_monitor = bind(user, "MonitorFromWindow", wt.HMONITOR, wt.HWND, wt.DWORD)
client_to_screen = bind(user, "ClientToScreen", wt.BOOL, wt.HWND, ctypes.POINTER(wt.POINT))
get_region = bind(user, "GetWindowRgn", ctypes.c_int, wt.HWND, wt.HANDLE)
create_region = bind(gdi, "CreateRectRgn", wt.HANDLE, *[ctypes.c_int] * 4)
point_in_region = bind(gdi, "PtInRegion", wt.BOOL, wt.HANDLE, ctypes.c_int, ctypes.c_int)
read_region = bind(gdi, "GetRegionData", wt.DWORD, wt.HANDLE, wt.DWORD, ctypes.c_void_p)
delete_object = bind(gdi, "DeleteObject", wt.BOOL, wt.HANDLE)
is_visible = bind(user, "IsWindowVisible", wt.BOOL, wt.HWND)
WINDOW_TITLE = "忆涟桌面工作台"


class MonitorInfo(ctypes.Structure):
    _fields_ = [("size", wt.DWORD), ("monitor", wt.RECT), ("work", wt.RECT), ("flags", wt.DWORD)]


def rect_values(rect):
    return [rect.left, rect.top, rect.right, rect.bottom]


def window_desktop(hwnd):
    pid = wt.DWORD()
    window_thread = get_pid(hwnd, ctypes.byref(pid))
    window_desktop_handle = get_thread_desktop(window_thread)
    desktop_name = ctypes.create_unicode_buffer(256)
    size = wt.DWORD()
    if window_desktop_handle:
        get_object_info(window_desktop_handle, 2, desktop_name, ctypes.sizeof(desktop_name), ctypes.byref(size))
    return {"pid": pid.value, "desktop": desktop_name.value}


def find_children(parent, class_name=None):
    child = find_child(parent, None, class_name, None)
    while child:
        yield child
        child = find_child(parent, child, class_name, None)


def owned_window(expected_pid, known_hwnd=None):
    if known_hwnd:
        candidates = [known_hwnd]
    else:
        candidates = [find_window(None, WINDOW_TITLE)]
        for parent_class in ("WorkerW", "Progman"):
            for parent in find_children(None, parent_class):
                if find_child(parent, None, "SHELLDLL_DefView", None):
                    candidates.extend(find_children(parent))
    for hwnd in filter(None, candidates):
        pid = wt.DWORD()
        get_pid(hwnd, ctypes.byref(pid))
        if pid.value == expected_pid:
            return hwnd
    raise SystemExit("No test-owned desktop workbench window.")


def inspect(hwnd, points):
    outer = wt.RECT()
    client = wt.POINT()
    monitor = MonitorInfo(size=ctypes.sizeof(MonitorInfo))
    get_monitor_info = bind(user, "GetMonitorInfoW", wt.BOOL, wt.HMONITOR, ctypes.POINTER(MonitorInfo))
    if not (get_rect(hwnd, ctypes.byref(outer)) and client_to_screen(hwnd, ctypes.byref(client))
            and get_monitor_info(get_monitor(hwnd, 2), ctypes.byref(monitor))):
        raise ctypes.WinError(ctypes.get_last_error())

    is_child = bool(get_style(hwnd, -16) & WS_CHILD)
    parent = get_parent(hwnd, 1) if is_child else None
    parent_class = ctypes.create_unicode_buffer(256)
    if parent:
        get_class(parent, parent_class, len(parent_class))
    icon_view = find_child(parent, None, "SHELLDLL_DefView", None) if parent else None
    icon_below = False
    sibling = get_window(hwnd, 2)
    while sibling:
        if sibling == icon_view:
            icon_below = True
            break
        sibling = get_window(sibling, 2)
    foreground = get_foreground()
    foreground_class = ctypes.create_unicode_buffer(256)
    foreground_rect = wt.RECT()
    if foreground:
        get_class(foreground, foreground_class, len(foreground_class))
        get_rect(foreground, ctypes.byref(foreground_rect))

    region = create_region(0, 0, 0, 0)
    try:
        scale = get_dpi(hwnd) / 96
        region_type = get_region(hwnd, region)
        regions = []
        if region_type:
            size = read_region(region, 0, None)
            data = ctypes.create_string_buffer(size)
            if not read_region(region, size, data):
                raise ctypes.WinError(ctypes.get_last_error())
            # RGNDATAHEADER is followed by the non-overlapping RECTs in the region.
            header_size, _, count, _ = (wt.DWORD * 4).from_buffer(data)
            regions = [rect_values(rect) for rect in (wt.RECT * count).from_buffer(data, header_size)]
        hits = {
            key: bool(point_in_region(region, round(client.x + x * scale - outer.left),
                                      round(client.y + y * scale - outer.top)))
            for key, (x, y) in points.items()
        }
    finally:
        delete_object(region)
    return {
        "hwnd": hwnd, "parent": parent, "parentClass": parent_class.value, "child": is_child,
        "iconView": icon_view, "iconBelow": icon_below, "visible": bool(is_visible(hwnd)),
        "rect": rect_values(outer), "workArea": rect_values(monitor.work),
        "dpi": get_dpi(hwnd), "regionType": region_type, "regions": regions, "hits": hits,
        "foreground": {
            "hwnd": foreground, "class": foreground_class.value, "rect": rect_values(foreground_rect),
            **(window_desktop(foreground) if foreground else {}),
        },
        "desktop": name.value,
    }


def shell():
    callback_type = ctypes.WINFUNCTYPE(wt.LPARAM, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
    default_proc = bind(user, "DefWindowProcW", wt.LPARAM, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

    class WindowClass(ctypes.Structure):
        _fields_ = [
            ("style", wt.UINT), ("procedure", callback_type), ("class_extra", ctypes.c_int),
            ("window_extra", ctypes.c_int), ("instance", wt.HINSTANCE), ("icon", wt.HICON),
            ("cursor", wt.HANDLE), ("background", wt.HBRUSH), ("menu", wt.LPCWSTR), ("name", wt.LPCWSTR),
        ]

    instance = bind(kernel, "GetModuleHandleW", wt.HMODULE, wt.LPCWSTR)(None)
    register = bind(user, "RegisterClassW", wt.ATOM, ctypes.POINTER(WindowClass))
    create = bind(user, "CreateWindowExW", wt.HWND, wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                  *[ctypes.c_int] * 4, wt.HWND, wt.HMENU, wt.HINSTANCE, ctypes.c_void_p)
    metrics = bind(user, "GetSystemMetrics", ctypes.c_int, ctypes.c_int)
    procedure = callback_type(default_proc)
    virtual_area = tuple(metrics(index) for index in (76, 77, 78, 79))

    def window(class_name, style, bounds, parent=None):
        definition = WindowClass(procedure=procedure, instance=instance, background=2, name=class_name)
        if not register(ctypes.byref(definition)):
            raise ctypes.WinError(ctypes.get_last_error())
        hwnd = create(0, class_name, "YiLian isolated desktop shell", style, *bounds, parent, None, instance, None)
        if not hwnd:
            raise ctypes.WinError(ctypes.get_last_error())
        return hwnd

    progman = window("Progman", WS_POPUP | WS_VISIBLE, virtual_area)
    worker = window("WorkerW", WS_POPUP | WS_VISIBLE, virtual_area)
    icons = window("SHELLDLL_DefView", WS_CHILD | WS_VISIBLE, (0, 0, *virtual_area[2:]), worker)
    print(json.dumps({"progman": progman, "worker": worker, "icons": icons}), flush=True)
    get_message = bind(user, "GetMessageW", wt.BOOL, ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT)
    dispatch = bind(user, "DispatchMessageW", wt.LPARAM, ctypes.POINTER(wt.MSG))
    message = wt.MSG()
    while get_message(ctypes.byref(message), None, 0, 0) > 0:
        dispatch(ctypes.byref(message))


def fullscreen():
    import tkinter as tk

    root = tk.Tk()
    root.title("YiLian workbench fullscreen fixture")
    root.overrideredirect(True)
    root.geometry(f"{root.winfo_screenwidth()}x{root.winfo_screenheight()}+0+0")
    root.update()
    hwnd = int(root.frame(), 16)
    root.lift()
    bind(user, "SetForegroundWindow", wt.BOOL, wt.HWND)(hwnd)
    root.update()
    foreground = bind(user, "GetForegroundWindow", wt.HWND)
    print("foreground" if foreground() == hwnd else "background", flush=True)
    root.after(30000, root.destroy)
    root.mainloop()


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "fullscreen"
    if mode == "shell":
        shell()
    elif mode == "fullscreen":
        fullscreen()
    elif mode == "state":
        known_hwnd = int(sys.argv[4]) if len(sys.argv) > 4 else None
        hwnd = owned_window(int(sys.argv[2]), known_hwnd)
        print(json.dumps(inspect(hwnd, json.loads(sys.argv[3]))))
    else:
        raise SystemExit("Unknown workbench QA operation.")
