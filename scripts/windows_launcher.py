"""Compatibility entry point for the Windows BAT launcher."""
from contextlib import contextmanager
import os
from pathlib import Path

from scripts.local_launcher import main


@contextmanager
def _console_icon():
    """Brand the visible console only while this launcher owns it."""
    icons = []
    try:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes as win

            kernel = ctypes.WinDLL("kernel32")
            user = ctypes.WinDLL("user32")
            kernel.GetConsoleWindow.restype = win.HWND
            hwnd = kernel.GetConsoleWindow()
            user.IsWindowVisible.argtypes = [win.HWND]
            if hwnd and user.IsWindowVisible(hwnd):
                icon_path = str(Path(__file__).resolve().parents[1] / "static" / "favicon.ico")
                user.LoadImageW.argtypes = [win.HINSTANCE, win.LPCWSTR, win.UINT, win.INT, win.INT, win.UINT]
                user.LoadImageW.restype = win.HICON
                user.SendMessageW.argtypes = [win.HWND, win.UINT, win.WPARAM, win.LPARAM]
                user.SendMessageW.restype = win.LPARAM
                user.DestroyIcon.argtypes = [win.HICON]
                for kind, metric in ((0, 49), (1, 11)):  # ICON_SMALL / BIG at system DPI
                    size = user.GetSystemMetrics(metric)
                    icon = user.LoadImageW(None, icon_path, 1, size, size, 0x10)  # IMAGE_ICON, LR_LOADFROMFILE
                    if icon:
                        previous = user.SendMessageW(hwnd, 0x80, kind, icon)  # WM_SETICON
                        icons.append((kind, previous, icon))
    except (AttributeError, OSError):
        pass  # Optional on consoles without an independent window.
    try:
        yield
    finally:
        for kind, previous, icon in icons:
            user.SendMessageW(hwnd, 0x80, kind, previous)
            user.DestroyIcon(icon)


if __name__ == "__main__":
    with _console_icon():
        raise SystemExit(main())
