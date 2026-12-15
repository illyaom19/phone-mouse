(() => {
  const key = new URLSearchParams(location.search).get("key");
  const surface = document.querySelector("#surface");
  const connection = document.querySelector("#connection");
  const connectionLabel = document.querySelector("#connection-label");
  const setupNotice = document.querySelector("#setup-notice");
  const modeToggle = document.querySelector("#mode-toggle");
  const firstUseGuide = document.querySelector("#first-use-guide");
  const modeToggleLabel = modeToggle.querySelector("span");
  const setupMessage = setupNotice.querySelector("p");
  const pointers = new Map();
  const usedStorageKey = "phone-mouse-used";
  let hasUsedController = false;
  try {
    hasUsedController = window.localStorage.getItem(usedStorageKey) === "true";
  } catch {
    hasUsedController = false;
  }
  firstUseGuide.hidden = !key || hasUsedController;
  let trackpadMode = false;
  let pinchDistance = null;
  let scrollRemainder = 0;
  let unavailable = false;
  let invalidPairing = false;

  const setConnection = (connected, label) => {
    connection.classList.toggle("is-connected", connected);
    connectionLabel.textContent = label;
    setupNotice.hidden = Boolean(key);
  };

  const markControllerUsed = () => {
    firstUseGuide.hidden = true;
    try {
      window.localStorage.setItem(usedStorageKey, "true");
    } catch {
      // The guide still dismisses for this page session when storage is unavailable.
    }
  };

  const request = async (path, body) => {
    if (!key) return;
    const options = body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, key }),
        }
      : { method: "GET" };
    const response = await fetch(path, options);
    if (!response.ok) {
      const error = new Error(`Bridge returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };

  const showPairingIssue = () => {
    unavailable = true;
    invalidPairing = true;
    firstUseGuide.hidden = true;
    setConnection(false, "Link expired");
    setupMessage.textContent =
      "This link does not match the running companion. Scan its current QR code or reopen the full link printed by the PC.";
    setupNotice.hidden = false;
  };

  const send = (payload) => {
    if (!key || unavailable) return;
    request("/api/input", payload).catch((error) => {
      if (error.status === 401) {
        showPairingIssue();
        return;
      }
      unavailable = true;
      setConnection(false, "Bridge unavailable");
    });
  };

  const checkConnection = async () => {
    if (!key) {
      setConnection(false, "Open PC link");
      return;
    }
    if (invalidPairing) return;
    try {
      await request(`/api/status?key=${encodeURIComponent(key)}`);
      unavailable = false;
      invalidPairing = false;
      setConnection(true, "Connected to PC");
      setupMessage.textContent =
        "To control your PC, run the companion on it and open the phone link it prints.";
    } catch (error) {
      if (error.status === 401) {
        showPairingIssue();
      } else {
        setConnection(false, "PC not reachable");
      }
    }
  };

  const getDistance = () => {
    const [first, second] = [...pointers.values()];
    if (!first || !second) return null;
    return Math.hypot(first.x - second.x, first.y - second.y);
  };

  modeToggle.addEventListener("pointerdown", (event) => event.stopPropagation());
  modeToggle.addEventListener("click", () => {
    markControllerUsed();
    trackpadMode = !trackpadMode;
    modeToggle.setAttribute("aria-pressed", String(trackpadMode));
    modeToggle.setAttribute(
      "aria-label",
      trackpadMode ? "Switch to scroll mode" : "Switch to trackpad mode",
    );
    modeToggleLabel.textContent = trackpadMode ? "Scroll" : "Trackpad";
  });

  surface.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    markControllerUsed();
    surface.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      moved: 0,
      time: Date.now(),
    });
    pinchDistance = pointers.size === 2 ? getDistance() : null;
  });

  surface.addEventListener("pointermove", (event) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    event.preventDefault();
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.moved += Math.hypot(dx, dy);

    if (pointers.size >= 2) {
      const distance = getDistance();
      if (distance !== null && pinchDistance !== null && Math.abs(distance - pinchDistance) >= 24) {
        send({ type: "zoom", delta: distance > pinchDistance ? 1 : -1 });
        pinchDistance = distance;
      } else if (pinchDistance === null) {
        pinchDistance = distance;
      }
      return;
    }

    if (trackpadMode) {
      send({ type: "move", dx: Math.round(dx * 1.7), dy: Math.round(dy * 1.7) });
      return;
    }

    scrollRemainder += dy;
    const steps = Math.trunc(scrollRemainder / 34);
    if (steps !== 0) {
      send({ type: "scroll", delta: steps });
      scrollRemainder -= steps * 34;
    }
  });

  const releasePointer = (event) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    pointers.delete(event.pointerId);
    pinchDistance = pointers.size === 2 ? getDistance() : null;
    if (pointers.size === 0) scrollRemainder = 0;
    if (Date.now() - pointer.time < 280 && pointer.moved < 12) {
      send({ type: "click", button: "left" });
    }
  };

  surface.addEventListener("pointerup", releasePointer);
  surface.addEventListener("pointercancel", (event) => {
    pointers.delete(event.pointerId);
    pinchDistance = pointers.size === 2 ? getDistance() : null;
  });
  surface.addEventListener("contextmenu", (event) => event.preventDefault());

  checkConnection();
  window.setInterval(checkConnection, 2500);
})();
