import io
import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import server


class FakeController:
    def __init__(self):
        self.actions = []

    def scroll(self, dx, dy):
        self.actions.append(("scroll", dx, dy))

    def move(self, dx, dy):
        self.actions.append(("move", dx, dy))

    def click(self, button):
        self.actions.append(("click", button))

    def press(self, button):
        self.actions.append(("press", button))

    def release(self, button):
        self.actions.append(("release", button))

    def type_text(self, text):
        self.actions.append(("text", text))

    def press_key(self, key, repeat):
        self.actions.append(("key", key, repeat))

    def zoom(self, delta):
        self.actions.append(("zoom", delta))


class InputValidationTests(unittest.TestCase):
    def test_dispatches_each_supported_action(self):
        controller = FakeController()
        for action in (
            {"type": "scroll", "dx": 0, "dy": -3},
            {"type": "move", "dx": 2.5, "dy": -4},
            {"type": "click", "button": "right"},
            {"type": "button", "button": "left", "pressed": True},
            {"type": "button", "button": "left", "pressed": False},
            {"type": "text", "text": "Hi there!"},
            {"type": "key", "key_name": "enter", "repeat": 1},
            {"type": "key", "key_name": "backspace", "repeat": 3},
            {"type": "zoom", "delta": 1},
        ):
            server.dispatch_input(action, controller)
        self.assertEqual(controller.actions, [
            ("scroll", 0, -3), ("move", 2.5, -4), ("click", "right"),
            ("press", "left"), ("release", "left"), ("text", "Hi there!"),
            ("key", "enter", 1), ("key", "backspace", 3), ("zoom", 1),
        ])

    def test_rejects_malformed_and_unsafe_values(self):
        for action in (
            {"type": "scroll", "delta": True},
            {"type": "scroll", "delta": 1001},
            {"type": "scroll", "dx": 2, "dy": -1},
            {"type": "move", "dx": float("inf"), "dy": 0},
            {"type": "move", "dx": 10001, "dy": 0},
            {"type": "move", "dx": 10 ** 1000, "dy": 0},
            {"type": "click", "button": "middle"},
            {"type": "button", "button": "left", "pressed": 1},
            {"type": "text", "text": ""},
            {"type": "text", "text": "x" * (server.MAX_TEXT_LENGTH + 1)},
            {"type": "text", "text": "bad\x00text"},
            {"type": "key", "key_name": "unsupported", "repeat": 1},
            {"type": "key", "key_name": [], "repeat": 1},
            {"type": "key", "key_name": "backspace", "repeat": 65},
            {"type": "zoom", "delta": 0},
            {"type": "click", "button": "left", "extra": 1},
        ):
            with self.subTest(action=action), self.assertRaises(server.InputValidationError):
                server.validate_input(action)


class PairingQrTests(unittest.TestCase):
    def test_prints_scannable_black_and_white_qr_matrix(self):
        output = io.StringIO()
        with patch("sys.stdout", output):
            server.print_pairing_qr("http://example.test:8000/?key=test-key")

        rendered = output.getvalue()
        self.assertIn("Scan this QR code with your phone", rendered)
        self.assertIn("\x1b[40m", rendered)
        self.assertIn("\x1b[47m", rendered)
        self.assertTrue(rendered.rstrip().endswith("\x1b[0m"))


class DragWatchdogTests(unittest.TestCase):
    def test_releases_buttons_left_pressed_by_a_lost_connection(self):
        class StopAfterOneCheck:
            def __init__(self):
                self.checks = 0

            def wait(self, _timeout):
                self.checks += 1
                return self.checks > 1

        class Mouse:
            def __init__(self):
                self.released = []

            def release(self, button):
                self.released.append(button)

        controller = object.__new__(server.DesktopInput)
        controller._watchdog_stop = StopAfterOneCheck()
        controller._input_lock = threading.Lock()
        controller._pressed_buttons = {"left": 0}
        controller._mouse = Mouse()

        server.DesktopInput._release_stale_buttons(controller)

        self.assertEqual(controller._mouse.released, ["left"])
        self.assertEqual(controller._pressed_buttons, {})


class HttpAuthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = "test-pairing-key"
        cls.controller = FakeController()
        handler = server.make_handler(cls.key, cls.controller, Path(__file__).parents[1])
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.httpd.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.thread.join()
        cls.httpd.server_close()

    def request(self, method, path, body=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=2)
        encoded = None if body is None else json.dumps(body)
        headers = {"Content-Type": "application/json"} if encoded is not None else {}
        conn.request(method, path, body=encoded, headers=headers)
        response = conn.getresponse()
        result = response.status, response.read()
        conn.close()
        return result

    def test_status_requires_pairing_key(self):
        self.assertEqual(self.request("GET", "/api/status")[0], 401)
        status, body = self.request("GET", f"/api/status?key={self.key}")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"connected": True})

    def test_input_requires_key_and_dispatches_after_auth(self):
        unauthorized = self.request("POST", "/api/input", {
            "key": "wrong", "type": "click", "button": "left",
        })
        self.assertEqual(unauthorized[0], 401)
        self.assertEqual(self.controller.actions, [])

        status, body = self.request("POST", "/api/input", {
            "key": self.key, "type": "scroll", "delta": 2,
        })
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"ok": True})
        self.assertEqual(self.controller.actions, [("scroll", 0, 2)])

    def test_only_allowlisted_static_routes_are_served(self):
        self.assertEqual(self.request("GET", "/README.md")[0], 404)
        self.assertEqual(self.request("GET", "/%2e%2e/README.md")[0], 404)

    def test_serves_controller_assets(self):
        status, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"<title>phone-mouse</title>", body)
        self.assertIn(b'id="keyboard-toggle"', body)

        status, body = self.request("GET", "/app.js")
        self.assertEqual(status, 200)
        self.assertIn(b"Switch to trackpad mode", body)

    def test_rejects_oversized_input_body(self):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=2)
        conn.request(
            "POST", "/api/input", body=b"", headers={
                "Content-Type": "application/json",
                "Content-Length": str(server.MAX_BODY_SIZE + 1),
            },
        )
        response = conn.getresponse()
        self.assertEqual(response.status, 413)
        response.read()
        conn.close()


if __name__ == "__main__":
    unittest.main()
