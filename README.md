# phone-mouse

Use your phone as a scroll controller for your PC, with an optional trackpad mode.

## Start the controller

Once enabled, GitHub Pages hosts the interface and setup instructions, but a browser cannot send mouse input to a PC by itself. Run the small companion on the PC you want to control; it serves the same interface over your local network and forwards gestures to the desktop.

1. Download the executable for your platform from [GitHub Releases](https://github.com/illyaom19/phone-mouse/releases/latest).
2. On Windows, run the `.exe`. On macOS/Linux, run the downloaded file from a terminal (use `chmod +x <file>` first if needed). Keep the terminal open; it prints the phone link and a QR code to scan.
3. On your phone, open the `http://...` link printed by the companion. Allow it through the firewall for your **private/local network** if prompted. Both devices must be on the same Wi-Fi or LAN.

The phone opens the controller directly from the PC, not the public GitHub Pages URL. Browsers block a secure GitHub Pages site from connecting to an unsecured local HTTP service.

## Run from source

If you prefer to run the Python source, install Python 3.9 or newer, clone this repository, then install its input-library dependency:

```sh
python -m pip install -r requirements.txt
```

Start the companion:

```sh
python server.py
```

Pushing a `v*` tag, or manually running the release workflow, builds the Windows x64 executable and publishes it as a GitHub Release.

## Gestures

- In scroll mode, swipe up/down or side to side to scroll; fast swipes continue with momentum.
- Pinch to zoom.
- Tap **Trackpad** in the corner to move the PC pointer with one finger.
- In trackpad mode, use one finger to move the pointer, tap to click, or hold for a right-click. A tap waits briefly for a second tap; move during the second tap to drag, while two stationary taps remain a double-click.
- Keep moving toward a screen edge and hold there to continue moving the pointer; movement speeds up closer to the edge.
- Use two fingers to scroll in trackpad mode; pinch to zoom in either mode.
- Tap **Scroll** to return to scroll mode.
- Select a text field on the PC, then tap **Keyboard** on the phone to open its keyboard and type into that field.

The pairing link contains a temporary key that changes every time the companion starts. Only share it with devices you trust on your network. Stop the companion with `Ctrl+C` when finished.

If the phone shows **Link expired**, scan the QR code from the currently running companion; old pairing links stop working when it restarts.

On macOS, grant Python accessibility permission if prompted. On Linux, pointer control requires an X11 desktop session; Wayland support varies by desktop.

## GitHub Pages

To publish the public interface, choose **Settings → Pages → Deploy from a branch**, then select `main` and `/(root)`. The hosted page explains how to start the local companion; the actual controller must be opened from the phone link printed by that companion.
