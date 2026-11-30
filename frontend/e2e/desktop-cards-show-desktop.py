"""Opt-in acceptance on a real Explorer desktop. Reads window geometry, never screen pixels."""
import argparse
import base64
import subprocess
import ctypes as c
from ctypes import wintypes as w
import json
from pathlib import Path
import time

u = c.WinDLL("user32", use_last_error=True)
g = c.WinDLL("gdi32", use_last_error=True)
dwm = c.WinDLL("dwmapi")
CALLBACK = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)

def bind(dll, name, result, *args):
    fn = getattr(dll, name)
    fn.argtypes = args
    fn.restype = result
    return fn

shell_window = bind(u, "GetShellWindow", w.HWND)
foreground = bind(u, "GetForegroundWindow", w.HWND)
get_parent = bind(u, "GetParent", w.HWND, w.HWND)
get_root = bind(u, "GetAncestor", w.HWND, w.HWND, w.UINT)
find_child = bind(u, "FindWindowExW", w.HWND, w.HWND, w.HWND, w.LPCWSTR, w.LPCWSTR)
class_name = bind(u, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
owner_pid = bind(u, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
window_rect = bind(u, "GetWindowRect", w.BOOL, w.HWND, c.POINTER(w.RECT))
window_visible = bind(u, "IsWindowVisible", w.BOOL, w.HWND)
is_child = bind(u, "IsChild", w.BOOL, w.HWND, w.HWND)
is_iconic = bind(u, "IsIconic", w.BOOL, w.HWND)
get_region = bind(u, "GetWindowRgn", c.c_int, w.HWND, w.HANDLE)
create_region = bind(g, "CreateRectRgn", w.HANDLE, c.c_int, c.c_int, c.c_int, c.c_int)
in_region = bind(g, "PtInRegion", w.BOOL, w.HANDLE, c.c_int, c.c_int)
delete_object = bind(g, "DeleteObject", w.BOOL, w.HANDLE)
hit_test = bind(u, "WindowFromPoint", w.HWND, w.POINT)
enumerate_windows = bind(u, "EnumWindows", w.BOOL, CALLBACK, w.LPARAM)
get_window_attribute = bind(dwm, "DwmGetWindowAttribute", c.c_long, w.HWND, w.DWORD, c.c_void_p, w.DWORD)

def owner(hwnd):
    pid = w.DWORD()
    owner_pid(hwnd, c.byref(pid))
    return pid.value

def window_class(hwnd):
    value = c.create_unicode_buffer(96)
    class_name(hwnd, value, len(value))
    return value.value

def desktop_host(pid):
    shell = shell_window()
    if not shell:
        raise RuntimeError("Explorer desktop unavailable")
    hosts = []
    @CALLBACK
    def collect(hwnd, _):
        if owner(hwnd) == owner(shell) and window_class(hwnd) in ("Progman", "WorkerW"):
            hosts.append(hwnd)
        return True
    enumerate_windows(collect, 0)
    for parent in hosts:
        icons = find_child(parent, None, "SHELLDLL_DefView", None)
        if not icons:
            continue
        after = None
        while True:
            board = find_child(parent, after, "Tauri Window", None)
            if not board:
                break
            if owner(board) == pid:
                return board, parent, icons
            after = board
    raise RuntimeError("No card host belonging to the specified process beside Explorer's icon view")

def card_centres(board):
    # UI Automation reports physical bounds. Read only the card list within our own WebView.
    command = r"""
$ProgressPreference = "SilentlyContinue"
Add-Type -AssemblyName UIAutomationClient
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hostHandle)
$condition = [Windows.Automation.PropertyCondition]::new(
  [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem)
$points = @(foreach ($item in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
  $r = $item.Current.BoundingRectangle
  if (!$r.IsEmpty -and $r.Width -gt 12 -and $r.Height -gt 12) {
    @{x=[int]($r.Left+$r.Width/2); y=[int]($r.Top+$r.Height/2)}
  }
})
[Console]::Write((ConvertTo-Json -InputObject $points -Compress))
"""
    encoded = base64.b64encode((f"$hostHandle={board}\n" + command).encode("utf-16le")).decode("ascii")
    out = subprocess.check_output(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                                  creationflags=subprocess.CREATE_NO_WINDOW, timeout=10)
    return json.loads(out.decode("utf8"))

def probe(pid, centres=()):
    board, parent, icons = desktop_host(pid)
    rect = w.RECT()
    if not window_rect(board, c.byref(rect)):
        raise c.WinError(c.get_last_error())
    rgn = create_region(0, 0, 0, 0)
    if not rgn:
        raise c.WinError(c.get_last_error())
    cloaked = w.DWORD()
    hr = get_window_attribute(board, 14, c.byref(cloaked), c.sizeof(cloaked))  # DWMWA_CLOAKED
    results = dict(host=window_class(parent), directly_attached=get_parent(board)==parent,
                   cloaked=bool(cloaked.value) if hr == 0 else None,
                   visible=bool(window_visible(board)) and not is_iconic(board),
                   card_points=0, gap_points=0, card_hits=0, explorer_gap_hits=0)
    try:
        if get_region(board, rgn) not in (2, 3):
            return results
        results["semantic_card_centres"] = len(centres)
        results["semantic_card_hits"] = 0
        results["semantic_centres_in_region"] = 0
        for point in centres:
            hit = hit_test(w.POINT(point["x"],point["y"]))
            if in_region(rgn, point["x"]-rect.left, point["y"]-rect.top):
                results["semantic_centres_in_region"] += 1
                if hit == board or is_child(board, hit):
                    results["semantic_card_hits"] += 1
        width, height = rect.right - rect.left, rect.bottom - rect.top
        for y in range(12, height, 32):
            for x in range(12, width, 32):
                inside = bool(in_region(rgn, x, y))
                hit = hit_test(w.POINT(rect.left+x, rect.top+y))
                if inside:
                    results["card_points"] += 1
                    if hit == board or is_child(board, hit):
                        results["card_hits"] += 1
                else:
                    results["gap_points"] += 1
                    if hit == icons or is_child(icons, hit):
                        results["explorer_gap_hits"] += 1
    finally:
        delete_object(rgn)
    return results

def toggle():
    # Submit both key presses and releases as a single SendInput operation.
    class Key(c.Structure):
        _fields_ = [("vk", w.WORD), ("scan", w.WORD), ("flags", w.DWORD), ("time", w.DWORD), ("extra", c.c_size_t)]
    class Mouse(c.Structure):
        _fields_ = [("dx", w.LONG), ("dy", w.LONG), ("data", w.DWORD), ("flags", w.DWORD), ("time", w.DWORD), ("extra", c.c_size_t)]
    class Payload(c.Union):
        _fields_ = [("key", Key), ("mouse", Mouse)]
    class Input(c.Structure):
        _fields_ = [("type", w.DWORD), ("payload", Payload)]
    events = (Input * 4)()
    for event, (vk, flags) in zip(events, [(0x5b, 0), (0x44, 0), (0x44, 2), (0x5b, 2)]):
        event.type = 1
        event.payload.key.vk = vk
        event.payload.key.flags = flags
    send = bind(u, "SendInput", w.UINT, w.UINT, c.POINTER(Input), c.c_int)
    if send(len(events), events, c.sizeof(Input)) != len(events):
        raise c.WinError(c.get_last_error())

def desktop_foreground():
    hwnd = get_root(foreground(), 2)
    return bool(hwnd and owner(hwnd) == owner(shell_window()) and window_class(hwnd) in ("Progman", "WorkerW"))

def desktop_is_showing(original):
    if desktop_foreground():
        return True
    hwnd = foreground()
    # Windows can leave focus on the shell's tray or briefly report no foreground window.
    return bool(is_iconic(original) and (not hwnd or
                (owner(hwnd) == owner(shell_window()) and window_class(hwnd) in ("Shell_TrayWnd", "Shell_SecondaryTrayWnd"))))

def run(args):
    board, _, _ = desktop_host(args.pid)
    centres = card_centres(board)
    pre = probe(args.pid, centres)
    if not (pre["directly_attached"] and pre["visible"] and pre["cloaked"] is not True and
            pre["card_points"] and pre["gap_points"]):
        raise RuntimeError(f"Workbench is not ready in card mode: {pre}")
    report = {"attachment": pre}
    if args.win_d_and_restore:
        if not centres or pre["semantic_centres_in_region"] != len(centres):
            raise RuntimeError(f"Visible card centres could not be verified before toggling: {pre}")
        initial = foreground()
        if desktop_foreground():
            raise RuntimeError("Desktop is already foreground; first focus an ordinary window")
        toggle()
        try:
            end = time.monotonic() + 4
            while time.monotonic() < end:
                result = probe(args.pid, centres)
                if (result["visible"] and result["cloaked"] is not True and
                        result["semantic_card_hits"] == len(centres) and result["explorer_gap_hits"] and desktop_is_showing(initial)):
                    report["after_win_d"] = result
                    break
                time.sleep(.12)
            if "after_win_d" not in report:
                raise RuntimeError(f"Cards or desktop icons did not receive hits after Win+D: {result}")
        finally:
            # Do not toggle again if the user already switched away from the desktop.
            if desktop_is_showing(initial):
                toggle()
        end = time.monotonic() + 3
        while foreground() != initial and time.monotonic() < end:
            time.sleep(.08)
        report["original_foreground_restored"] = foreground() == initial
    return report

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pid", required=True, type=int)
    parser.add_argument("--win-d-and-restore", action="store_true")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    u.SetProcessDpiAwarenessContext(c.c_void_p(-4))
    result = run(args)
    data = json.dumps(result, indent=2)
    print(data)
    if args.report:
        args.report.write_text(data+"\n", encoding="utf8")
