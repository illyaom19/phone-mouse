#!/usr/bin/env python3
"""Local HTTP bridge for phone-based mouse input."""

import argparse
import json
import math
import mimetypes
import os
import platform
import secrets
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import qrcode


MAX_BODY_SIZE = 16 * 1024
MAX_SCROLL_DELTA = 1000
MAX_MOVE_DELTA = 10000
MAX_TEXT_LENGTH = 512
KEYBOARD_KEYS = {"backspace", "delete", "enter", "tab"}
STATIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/styles.css": "styles.css",
    "/app.js": "app.js",
}


class InputValidationError(ValueError):
    """Raised when an input action does not match the supported contract."""


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_input(data):
    """Return a normalized input action, or raise InputValidationError."""
    if not isinstance(data, dict):
        raise InputValidationError("Request must be a JSON object")

    action_type = data.get("type")
    if action_type == "scroll":
        if set(data) == {"type", "delta"}:
            dx, dy = 0, data["delta"]
        elif set(data) == {"type", "dx", "dy"}:
            dx, dy = data["dx"], data["dy"]
        else:
            raise InputValidationError("Scroll requires type with delta or dx and dy")
        if (type(dx) is not int or type(dy) is not int
                or abs(dx) > MAX_SCROLL_DELTA or abs(dy) > MAX_SCROLL_DELTA
                or (dx and dy)):
            raise InputValidationError("Scroll needs one integer axis delta from -1000 to 1000")
        return ("scroll", dx, dy)

    if action_type == "move":
        if set(data) != {"type", "dx", "dy"}:
            raise InputValidationError("Move requires only type, dx, and dy")
        dx, dy = data["dx"], data["dy"]
        if (not _is_number(dx) or not _is_number(dy)
                or abs(dx) > MAX_MOVE_DELTA or abs(dy) > MAX_MOVE_DELTA
                or not math.isfinite(dx) or not math.isfinite(dy)):
            raise InputValidationError("Move deltas must be finite numbers from -10000 to 10000")
        return ("move", dx, dy)

    if action_type == "click":
        if set(data) != {"type", "button"} or data["button"] not in ("left", "right"):
            raise InputValidationError("Click button must be left or right")
        return ("click", data["button"])

    if action_type == "button":
        if (set(data) != {"type", "button", "pressed"}
                or data["button"] not in ("left", "right")
                or type(data["pressed"]) is not bool):
            raise InputValidationError("Button requires left/right and a boolean pressed value")
        return ("button", data["button"], data["pressed"])

    if action_type == "text":
        text = data.get("text")
        if (set(data) != {"type", "text"} or not isinstance(text, str)
                or not text or len(text) > MAX_TEXT_LENGTH
                or any(ord(char) < 32 and char not in "\n\t" for char in text)):
            raise InputValidationError("Text must contain 1 to 512 printable characters")
        return ("text", text)

    if action_type == "key":
        if (set(data) != {"type", "key_name", "repeat"}
                or not isinstance(data["key_name"], str)
                or data["key_name"] not in KEYBOARD_KEYS
                or type(data["repeat"]) is not int
                or not 1 <= data["repeat"] <= 64):
            raise InputValidationError("Key must be supported and repeat from 1 to 64")
        return ("key", data["key_name"], data["repeat"])

    if action_type == "zoom":
        if set(data) != {"type", "delta"} or type(data["delta"]) is not int or data["delta"] not in (-1, 1):
            raise InputValidationError("Zoom delta must be -1 or 1")
        return ("zoom", data["delta"])

    raise InputValidationError("Unsupported input type")


def dispatch_input(data, controller):
    """Validate and dispatch one action to a controller exposing input methods."""
    action = validate_input(data)
    if action[0] == "scroll":
        controller.scroll(action[1], action[2])
    elif action[0] == "move":
        controller.move(action[1], action[2])
    elif action[0] == "click":
        controller.click(action[1])
    elif action[0] == "button":
        (controller.press if action[2] else controller.release)(action[1])
    elif action[0] == "text":
        controller.type_text(action[1])
    elif action[0] == "key":
        controller.press_key(action[1], action[2])
    else:
        controller.zoom(action[1])


class DesktopInput:
    """Thin pynput wrapper, initialized only when starting the real server."""

    def __init__(self):
        try:
            from pynput.keyboard import Controller as KeyboardController, Key
            from pynput.mouse import Button, Controller as MouseController
            self._mouse = MouseController()
            self._keyboard = KeyboardController()
        except (ImportError, OSError, RuntimeError) as exc:
            raise RuntimeError(
                "Could not initialize pynput. Install dependencies with "
                "'python3 -m pip install -r requirements.txt' and ensure this "
                "session has access to a graphical desktop (DISPLAY/WAYLAND_DISPLAY)."
            ) from exc

        self._buttons = {"left": Button.left, "right": Button.right}
        self._keyboard_keys = {
            "backspace": Key.backspace,
            "delete": Key.delete,
            "enter": Key.enter,
            "tab": Key.tab,
        }
        self._zoom_modifier = Key.cmd if platform.system() == "Darwin" else Key.ctrl
        self._pressed_buttons = {}
        self._input_lock = threading.Lock()
        self._watchdog_stop = threading.Event()
        self._watchdog = threading.Thread(target=self._release_stale_buttons, daemon=True)
        self._watchdog.start()

    def scroll(self, dx, dy):
        self._mouse.scroll(dx, dy)

    def move(self, dx, dy):
        with self._input_lock:
            now = time.monotonic()
            for button in self._pressed_buttons:
                self._pressed_buttons[button] = now
            self._mouse.move(round(dx), round(dy))

    def click(self, button):
        self._mouse.click(self._buttons[button])

    def type_text(self, text):
        self._keyboard.type(text)

    def press_key(self, key, repeat):
        for _ in range(repeat):
            self._keyboard.press(self._keyboard_keys[key])
            self._keyboard.release(self._keyboard_keys[key])

    def press(self, button):
        native_button = self._buttons[button]
        with self._input_lock:
            self._mouse.press(native_button)
            self._pressed_buttons[native_button] = time.monotonic()

    def release(self, button):
        native_button = self._buttons[button]
        with self._input_lock:
            self._mouse.release(native_button)
            self._pressed_buttons.pop(native_button, None)

    def zoom(self, delta):
        self._keyboard.press(self._zoom_modifier)
        try:
            self._mouse.scroll(0, delta)
        finally:
            self._keyboard.release(self._zoom_modifier)

    def close(self):
        self._watchdog_stop.set()
        with self._input_lock:
            for button in tuple(self._pressed_buttons):
                self._mouse.release(button)
            self._pressed_buttons.clear()
        self._watchdog.join(timeout=1)

    def _release_stale_buttons(self):
        while not self._watchdog_stop.wait(1):
            now = time.monotonic()
            with self._input_lock:
                stale_buttons = [
                    button
                    for button, last_seen in self._pressed_buttons.items()
                    if now - last_seen > 10
                ]
                for button in stale_buttons:
                    self._mouse.release(button)
                    del self._pressed_buttons[button]


def make_handler(pairing_key, controller, static_root):
    static_root = Path(static_root).resolve()

    class RequestHandler(BaseHTTPRequestHandler):
        server_version = "PhoneMouse/1.0"

        def log_message(self, fmt, *args):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

        def log_request(self, code="-", size="-"):
            if not str(code).startswith("5"):
                return
            path = urlsplit(self.path).path
            if path not in STATIC_FILES and path not in ("/api/status", "/api/input"):
                path = "<other>"
            sys.stderr.write(
                f'{self.address_string()} - "{self.command} {path} {self.request_version}" {code}\n'
            )

        def _send_json(self, status, payload):
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self, key):
            return isinstance(key, str) and secrets.compare_digest(key, pairing_key)

        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path == "/api/status":
                values = parse_qs(parsed.query, keep_blank_values=True).get("key", [])
                if len(values) != 1 or not self._authorized(values[0]):
                    self._send_json(401, {"error": "Invalid or missing pairing key"})
                    return
                self._send_json(200, {"connected": True})
                return

            asset = STATIC_FILES.get(parsed.path)
            if asset is None:
                self.send_error(404)
                return
            file_path = (static_root / asset).resolve()
            if file_path.parent != static_root:
                self.send_error(404)
                return
            try:
                body = file_path.read_bytes()
            except OSError:
                self.send_error(404)
                return
            content_type = mimetypes.guess_type(asset)[0] or "application/octet-stream"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; connect-src 'self'; img-src 'self' data:; script-src 'self'; "
                "style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            )
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if urlsplit(self.path).path != "/api/input":
                self.send_error(404)
                return
            if self.headers.get("Transfer-Encoding"):
                self._send_json(400, {"error": "Transfer-Encoding is not supported"})
                self.close_connection = True
                return
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                self._send_json(411, {"error": "A valid Content-Length is required"})
                self.close_connection = True
                return
            if length < 0:
                self._send_json(400, {"error": "Invalid Content-Length"})
                self.close_connection = True
                return
            if length > MAX_BODY_SIZE:
                self._send_json(413, {"error": "Request body is too large"})
                self.close_connection = True
                return
            if self.headers.get_content_type() != "application/json":
                self._send_json(415, {"error": "Content-Type must be application/json"})
                self.close_connection = True
                return
            try:
                data = json.loads(self.rfile.read(length))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send_json(400, {"error": "Invalid JSON"})
                return
            if not isinstance(data, dict) or not self._authorized(data.get("key")):
                self._send_json(401, {"error": "Invalid or missing pairing key"})
                return
            action = {key: value for key, value in data.items() if key != "key"}
            try:
                dispatch_input(action, controller)
            except InputValidationError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            except Exception as exc:
                self.log_error("Input dispatch failed: %s", exc)
                self._send_json(500, {"error": "Input dispatch failed"})
                return
            self._send_json(200, {"ok": True})

        def do_PUT(self):
            self.send_error(405)

        def do_DELETE(self):
            self.send_error(405)

    return RequestHandler


def get_lan_ip():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.0.2.1", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def resource_directory():
    bundle_directory = getattr(sys, "_MEIPASS", None)
    return Path(bundle_directory) if bundle_directory else Path(__file__).parent


def enable_windows_ansi():
    if os.name != "nt" or not sys.stdout.isatty():
        return True

    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetStdHandle.argtypes = [wintypes.DWORD]
    kernel32.GetStdHandle.restype = wintypes.HANDLE
    kernel32.GetConsoleMode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetConsoleMode.restype = wintypes.BOOL
    kernel32.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.SetConsoleMode.restype = wintypes.BOOL
    handle = kernel32.GetStdHandle(-11)
    mode = wintypes.DWORD()
    if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
        return False
    return bool(kernel32.SetConsoleMode(handle, mode.value | 0x0004))


def print_pairing_qr(url):
    if not enable_windows_ansi():
        print("QR display unavailable in this console; use the pairing URL above.")
        return

    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, border=4)
    qr.add_data(url)
    qr.make(fit=True)
    matrix = qr.get_matrix()

    print("\nScan this QR code with your phone:")
    for row in matrix:
        parts = []
        current_background = None
        for dark in row:
            background = "\x1b[40m" if dark else "\x1b[47m"
            if background != current_background:
                parts.append(background)
                current_background = background
            parts.append("  ")
        print("".join(parts) + "\x1b[0m")


def main():
    parser = argparse.ArgumentParser(description="Run the phone-mouse local input bridge.")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")

    try:
        controller = DesktopInput()
    except RuntimeError as exc:
        print(f"Startup error: {exc}", file=sys.stderr)
        return 1

    pairing_key = secrets.token_urlsafe(24)
    handler = make_handler(pairing_key, controller, resource_directory())
    try:
        server = ThreadingHTTPServer(("0.0.0.0", args.port), handler)
    except OSError as exc:
        controller.close()
        print(
            f"Startup error: could not bind to 0.0.0.0:{args.port}: {exc}. "
            "Check that the port is available and permitted by your firewall.",
            file=sys.stderr,
        )
        return 1
    server.daemon_threads = True
    pairing_url = f"http://{get_lan_ip()}:{args.port}/?key={pairing_key}"
    print(
        f"Phone-mouse bridge listening on 0.0.0.0:{args.port}\n"
        f"Pair this phone at {pairing_url}",
        flush=True,
    )
    print_pairing_qr(pairing_url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping phone-mouse bridge.")
    finally:
        server.server_close()
        controller.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
