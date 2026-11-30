"""Run the Windows workbench acceptance suite on a separate, non-interactive desktop."""
import ctypes
from ctypes import wintypes as wt
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid

if sys.platform != "win32":
    raise SystemExit("Requires a Windows host with WebView2.")

class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD), ("reserved", wt.LPWSTR), ("desktop", wt.LPWSTR), ("title", wt.LPWSTR),
        ("x", wt.DWORD), ("y", wt.DWORD), ("w", wt.DWORD), ("h", wt.DWORD),
        ("cols", wt.DWORD), ("rows", wt.DWORD), ("fill", wt.DWORD), ("flags", wt.DWORD),
        ("show", wt.WORD), ("count", wt.WORD), ("bytes", ctypes.c_void_p),
        ("stdin", wt.HANDLE), ("stdout", wt.HANDLE), ("stderr", wt.HANDLE),
    ]

class ProcessInfo(ctypes.Structure):
    _fields_ = [("process", wt.HANDLE), ("thread", wt.HANDLE), ("pid", wt.DWORD), ("tid", wt.DWORD)]

def run():
    if len(sys.argv) not in (2, 3) or (len(sys.argv) == 3 and sys.argv[2] not in ("--measure-baseline", "--measure-current")):
        raise SystemExit("Pass the built desktop executable.")
    exe = Path(sys.argv[1]).resolve(strict=True)
    node = shutil.which("node")
    if not node:
        raise SystemExit("Node is required.")
    script = Path(__file__).with_name("desktop-workbench-native.mjs").resolve()
    return run_on_private_desktop([node, str(script), str(exe), *sys.argv[2:]])

def run_on_private_desktop(command):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.CreateDesktopW.argtypes = [wt.LPCWSTR, wt.LPCWSTR, ctypes.c_void_p, wt.DWORD, wt.DWORD, ctypes.c_void_p]
    user.CreateDesktopW.restype = wt.HANDLE
    user.CloseDesktop.argtypes = [wt.HANDLE]
    kernel.CreateProcessW.argtypes = [wt.LPCWSTR, wt.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wt.BOOL, wt.DWORD,
                                      ctypes.c_void_p, wt.LPCWSTR, ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInfo)]
    kernel.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
    kernel.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
    kernel.CloseHandle.argtypes = [wt.HANDLE]
    name = "YiLianWorkbenchQA-" + uuid.uuid4().hex
    desktop = user.CreateDesktopW(name, None, None, 0, 0x000F01FF, None)
    if not desktop:
        raise ctypes.WinError(ctypes.get_last_error())
    info = ProcessInfo()
    report_dir = Path(tempfile.mkdtemp(prefix="yilian-workbench-log-"))
    print(report_dir, flush=True)
    try:
        import msvcrt
        with (report_dir / "native.log").open("wb") as log, open(os.devnull, "rb") as noinput:
            out_handle = msvcrt.get_osfhandle(log.fileno())
            in_handle = msvcrt.get_osfhandle(noinput.fileno())
            os.set_handle_inheritable(out_handle, True)
            os.set_handle_inheritable(in_handle, True)
            config = StartupInfo()
            config.cb = ctypes.sizeof(config)
            config.desktop = "WinSta0\\" + name
            config.flags = 0x100
            config.stdin = in_handle
            config.stdout = config.stderr = out_handle
            args = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
            if not kernel.CreateProcessW(command[0], args, None, None, True, 0x08000000, None, None,
                                         ctypes.byref(config), ctypes.byref(info)):
                raise ctypes.WinError(ctypes.get_last_error())
            kernel.WaitForSingleObject(info.process, 0xFFFFFFFF)
            result = wt.DWORD()
            if not kernel.GetExitCodeProcess(info.process, ctypes.byref(result)):
                raise ctypes.WinError(ctypes.get_last_error())
        print((report_dir / "native.log").read_text(encoding="utf-8", errors="replace"))
        return result.value
    finally:
        if info.thread:
            kernel.CloseHandle(info.thread)
        if info.process:
            kernel.CloseHandle(info.process)
        user.CloseDesktop(desktop)

if __name__ == "__main__":
    sys.exit(run())
