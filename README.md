# phone-mouse

Use your phone as a scroll controller for your PC, with an optional trackpad mode.

## Start the controller

Once enabled, GitHub Pages hosts the interface and setup instructions, but a browser cannot send mouse input to a PC by itself. Run the small companion on the PC you want to control; it serves the same interface over your local network and forwards gestures to the desktop.

1. Install Python 3.9 or newer on the PC.
2. Clone this repository and install its one input-library dependency:

   ```sh
   python -m pip install -r requirements.txt
   ```

3. Start the companion:

   ```sh
   python server.py
   ```

4. On your phone, open the `http://...` link printed by the companion. Allow Python through the firewall for your **private/local network** if prompted. Both devices must be on the same Wi-Fi or LAN.

The phone opens the controller directly from the PC, not the public GitHub Pages URL. Browsers block a secure GitHub Pages site from connecting to an unsecured local HTTP service.

## Gestures

- Swipe up to scroll down; swipe down to scroll up.
- Pinch to zoom.
- Tap to click.
- Tap **Trackpad** in the corner to move the PC pointer with one finger. Tap again to return to scroll mode.

The pairing link contains a temporary key that changes every time the companion starts. Only share it with devices you trust on your network. Stop the companion with `Ctrl+C` when finished.

On macOS, grant Python accessibility permission if prompted. On Linux, pointer control requires an X11 desktop session; Wayland support varies by desktop.

## GitHub Pages

To publish the public interface, choose **Settings → Pages → Deploy from a branch**, then select `main` and `/(root)`. The hosted page explains how to start the local companion; the actual controller must be opened from the phone link printed by that companion.
