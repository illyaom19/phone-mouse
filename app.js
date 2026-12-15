(() => {
  const SCROLL_DEADZONE_PX = 12;
  const AXIS_LOCK_RATIO = 1.15;
  const WHEEL_STEP_PX = 34;
  const MOMENTUM_DECAY = 0.9;
  const MOMENTUM_MIN_SPEED = 0.035;
  const TRACKPAD_DEADZONE_PX = 8;
  const TRACKPAD_BASE_SPEED = 1.65;
  const TRACKPAD_MAX_ACCELERATION = 1.35;
  const LONG_PRESS_MS = 520;
  const DOUBLE_TAP_MS = 350;
  const DOUBLE_TAP_RADIUS_PX = 28;
  const MULTI_TOUCH_DEADZONE_PX = 9;
  const PINCH_DEADZONE_PX = 24;
  const EDGE_ZONE_PX = 48;
  const EDGE_DWELL_MS = 140;
  const EDGE_MIN_SPEED = 70;
  const EDGE_MAX_SPEED = 480;
  const DRAG_HEARTBEAT_MS = 2000;

  const key = new URLSearchParams(location.search).get("key");
  const surface = document.querySelector("#surface");
  const connection = document.querySelector("#connection");
  const connectionLabel = document.querySelector("#connection-label");
  const setupNotice = document.querySelector("#setup-notice");
  const modeToggle = document.querySelector("#mode-toggle");
  const keyboardToggle = document.querySelector("#keyboard-toggle");
  const keyboardDock = document.querySelector("#keyboard-dock");
  const keyboardInput = document.querySelector("#keyboard-input");
  const firstUseGuide = document.querySelector("#first-use-guide");
  const modeToggleLabel = modeToggle.querySelector("span");
  const setupMessage = setupNotice.querySelector("p");
  const guideLines = firstUseGuide.querySelectorAll("p");
  const pointers = new Map();
  let trackpadMode = false;
  let multiTouchGesture = null;
  let scrollRemainder = 0;
  let momentumFrame = null;
  let pendingTrackpadClick = null;
  let keyboardLastValue = "";
  let activeDragPointer = null;
  let dragHeartbeat = null;
  let edgeMotionFrame = null;
  let edgeMotionState = null;
  let unavailable = false;
  let invalidPairing = false;
  let inputQueue = [];
  let flushingInputs = false;

  const modeStorageKey = (mode) => `phone-mouse-used-${mode}`;

  const hasUsedMode = (mode) => {
    try {
      return window.localStorage.getItem(modeStorageKey(mode)) === "true"
        || (mode === "scroll" && window.localStorage.getItem("phone-mouse-used") === "true");
    } catch {
      return false;
    }
  };

  const getCenter = () => {
    const activePointers = [...pointers.values()];
    if (activePointers.length < 2) return null;
    return {
      x: (activePointers[0].x + activePointers[1].x) / 2,
      y: (activePointers[0].y + activePointers[1].y) / 2,
    };
  };

  const beginMultiTouchGesture = () => {
    const center = getCenter();
    const distance = getDistance();
    if (!center || distance === null) return;
    multiTouchGesture = {
      kind: null,
      axis: null,
      startCenter: center,
      lastCenter: center,
      startDistance: distance,
      lastDistance: distance,
      startPositions: new Map(
        [...pointers].map(([id, pointer]) => [id, { x: pointer.x, y: pointer.y }]),
      ),
    };
  };

  const trackpadSpeed = (pointer, dx, dy, now) => {
    const elapsed = Math.max(8, now - pointer.lastMoveTime);
    pointer.lastMoveTime = now;
    const speed = Math.hypot(dx, dy) / elapsed;
    return TRACKPAD_BASE_SPEED + Math.min(TRACKPAD_MAX_ACCELERATION, speed * 0.8);
  };

  const sendTrackpadMove = (pointer, dx, dy, now) => {
    const speed = trackpadSpeed(pointer, dx, dy, now);
    send({ type: "move", dx: Math.round(dx * speed), dy: Math.round(dy * speed) });
  };

  const stopEdgeMotion = () => {
    if (edgeMotionFrame !== null) cancelAnimationFrame(edgeMotionFrame);
    edgeMotionFrame = null;
    edgeMotionState = null;
  };

  const getEdgeAxis = (position, size, lastDelta) => {
    const leadingDistance = position;
    const trailingDistance = size - position;
    const towardLeading = lastDelta < 0 && leadingDistance < EDGE_ZONE_PX;
    const towardTrailing = lastDelta > 0 && trailingDistance < EDGE_ZONE_PX;
    if (!towardLeading && !towardTrailing) return { direction: 0, proximity: 0 };
    const proximity = 1 - Math.min(leadingDistance, trailingDistance) / EDGE_ZONE_PX;
    return {
      direction: towardLeading ? -1 : 1,
      proximity: Math.max(0, Math.min(1, proximity)),
    };
  };

  const updateEdgeMotion = (pointer, now) => {
    const x = getEdgeAxis(pointer.x, window.innerWidth, pointer.lastDirectionX);
    const y = getEdgeAxis(pointer.y, window.innerHeight, pointer.lastDirectionY);
    if (!x.direction && !y.direction) {
      stopEdgeMotion();
      return;
    }

    if (!edgeMotionState || edgeMotionState.pointerId !== pointer.id) {
      stopEdgeMotion();
      edgeMotionState = { pointerId: pointer.id, enteredAt: now, lastFrameAt: now, remainderX: 0, remainderY: 0 };
    }
    edgeMotionState.directionX = x.direction;
    edgeMotionState.directionY = y.direction;
    edgeMotionState.speedX = EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * x.proximity ** 2;
    edgeMotionState.speedY = EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * y.proximity ** 2;
    if (edgeMotionFrame !== null) return;

    const tick = (frameTime) => {
      edgeMotionFrame = null;
      const state = edgeMotionState;
      if (
        !state
        || !trackpadMode
        || !pointers.has(state.pointerId)
      ) {
        stopEdgeMotion();
        return;
      }

      const elapsed = Math.min(frameTime - state.lastFrameAt, 32);
      state.lastFrameAt = frameTime;
      if (frameTime - state.enteredAt >= EDGE_DWELL_MS) {
        state.remainderX += state.directionX * state.speedX * elapsed / 1000;
        state.remainderY += state.directionY * state.speedY * elapsed / 1000;
        const dx = Math.trunc(state.remainderX);
        const dy = Math.trunc(state.remainderY);
        if (dx || dy) {
          state.remainderX -= dx;
          state.remainderY -= dy;
          send({ type: "move", dx, dy });
        }
      }
      edgeMotionFrame = requestAnimationFrame(tick);
    };
    edgeMotionFrame = requestAnimationFrame(tick);
  };

  const cancelPendingTrackpadClick = () => {
    if (!pendingTrackpadClick) return;
    window.clearTimeout(pendingTrackpadClick.timer);
    pendingTrackpadClick = null;
  };

  const flushPendingTrackpadClick = () => {
    if (!pendingTrackpadClick) return;
    cancelPendingTrackpadClick();
    send({ type: "click", button: "left" });
  };

  const deferTrackpadClick = (pointer) => {
    if (pendingTrackpadClick) flushPendingTrackpadClick();
    const pending = { x: pointer.startX, y: pointer.startY, time: Date.now(), timer: null };
    pending.timer = window.setTimeout(() => {
      if (pendingTrackpadClick !== pending) return;
      pendingTrackpadClick = null;
      send({ type: "click", button: "left" });
    }, DOUBLE_TAP_MS);
    pendingTrackpadClick = pending;
  };

  const sendKeyboardText = (text) => {
    for (let offset = 0; offset < text.length; offset += 512) {
      send({ type: "text", text: text.slice(offset, offset + 512) });
    }
  };

  const sendKeyboardKey = (keyName, repeat) => {
    while (repeat > 0) {
      const count = Math.min(repeat, 64);
      send({ type: "key", key_name: keyName, repeat: count });
      repeat -= count;
    }
  };

  const setKeyboardOpen = (open) => {
    keyboardDock.hidden = !open;
    keyboardToggle.setAttribute("aria-expanded", String(open));
    keyboardToggle.setAttribute("aria-label", open ? "Close keyboard" : "Open keyboard for PC");
    keyboardToggle.classList.toggle("is-focused", open && document.activeElement === keyboardInput);
    if (open) {
      keyboardInput.focus();
    } else {
      keyboardInput.blur();
    }
  };

  const sendKeyboardChanges = () => {
    const currentValue = keyboardInput.value;
    if (currentValue === keyboardLastValue) return;
    let prefixLength = 0;
    while (
      prefixLength < keyboardLastValue.length
      && prefixLength < currentValue.length
      && keyboardLastValue[prefixLength] === currentValue[prefixLength]
    ) {
      prefixLength += 1;
    }
    const removed = keyboardLastValue.length - prefixLength;
    const inserted = currentValue.slice(prefixLength);
    if (removed > 0) sendKeyboardKey("backspace", removed);
    if (inserted) sendKeyboardText(inserted);
    keyboardLastValue = currentValue;
  };

  const showModeGuide = () => {
    const mode = trackpadMode ? "trackpad" : "scroll";
    guideLines[0].textContent = trackpadMode
      ? "Move pointer · tap to click · hold for right-click"
      : "Swipe up/down or side to side to scroll · pinch to zoom";
    guideLines[1].textContent = trackpadMode
      ? "Two fingers scroll · pinch to zoom · double-tap then drag"
      : "Tap to click · use Trackpad for pointer control";
    firstUseGuide.hidden = !key || hasUsedMode(mode);
  };

  const markModeUsed = (mode) => {
    firstUseGuide.hidden = true;
    try {
      window.localStorage.setItem(modeStorageKey(mode), "true");
    } catch {
      // The guide still dismisses for this page session when storage is unavailable.
    }
  };

  const setConnection = (connected, label) => {
    connection.classList.toggle("is-connected", connected);
    connectionLabel.textContent = label;
    setupNotice.hidden = Boolean(key);
  };

  const request = async (path, body, keepalive = false) => {
    if (!key) return;
    const options = body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, key }),
          keepalive,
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

  const flushInputs = async () => {
    if (flushingInputs || unavailable || invalidPairing) return;
    flushingInputs = true;
    while (inputQueue.length && !unavailable && !invalidPairing) {
      const payload = inputQueue.shift();
      try {
        await request("/api/input", payload);
      } catch (error) {
        inputQueue = [];
        if (error.status === 401) {
          showPairingIssue();
        } else {
          unavailable = true;
          setConnection(false, "Bridge unavailable");
        }
      }
    }
    flushingInputs = false;
  };

  const send = (payload) => {
    if (!key || unavailable || invalidPairing) return;
    const previous = inputQueue[inputQueue.length - 1];
    if (payload.type === "move" && previous?.type === "move") {
      previous.dx += payload.dx;
      previous.dy += payload.dy;
    } else if (
      payload.type === "scroll"
      && previous?.type === "scroll"
      && previous.dx === payload.dx
      && previous.dy === payload.dy
    ) {
      previous.dx += payload.dx;
      previous.dy += payload.dy;
    } else {
      inputQueue.push(payload);
    }
    void flushInputs();
  };

  const showPairingIssue = () => {
    unavailable = true;
    invalidPairing = true;
    inputQueue = [];
    firstUseGuide.hidden = true;
    setConnection(false, "Link expired");
    setupMessage.textContent =
      "This link does not match the running companion. Scan its current QR code or reopen the full link printed by the PC.";
    setupNotice.hidden = false;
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
      showModeGuide();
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

  const cancelMomentum = () => {
    if (momentumFrame !== null) {
      cancelAnimationFrame(momentumFrame);
      momentumFrame = null;
    }
  };

  const sendScroll = (axis, delta) => {
    if (delta === 0) return;
    send({
      type: "scroll",
      dx: axis === "horizontal" ? delta : 0,
      dy: axis === "vertical" ? delta : 0,
    });
  };

  const startMomentum = (axis, velocity) => {
    if (Math.abs(velocity) < MOMENTUM_MIN_SPEED) {
      scrollRemainder = 0;
      return;
    }
    let lastFrameTime = performance.now();
    const tick = (now) => {
      const elapsed = Math.min(now - lastFrameTime, 32);
      lastFrameTime = now;
      velocity *= MOMENTUM_DECAY ** (elapsed / 16);
      scrollRemainder += velocity * elapsed;
      const steps = Math.trunc(scrollRemainder / WHEEL_STEP_PX);
      sendScroll(axis, steps);
      scrollRemainder -= steps * WHEEL_STEP_PX;
      if (Math.abs(velocity) >= MOMENTUM_MIN_SPEED && !unavailable) {
        momentumFrame = requestAnimationFrame(tick);
      } else {
        momentumFrame = null;
        scrollRemainder = 0;
      }
    };
    momentumFrame = requestAnimationFrame(tick);
  };

  const startDragHeartbeat = () => {
    if (dragHeartbeat !== null) return;
    dragHeartbeat = window.setInterval(() => {
      if (activeDragPointer !== null) send({ type: "move", dx: 0, dy: 0 });
    }, DRAG_HEARTBEAT_MS);
  };

  const stopDragHeartbeat = () => {
    if (dragHeartbeat !== null) {
      window.clearInterval(dragHeartbeat);
      dragHeartbeat = null;
    }
  };

  const releaseMouseDrag = (pointerId) => {
    if (activeDragPointer !== pointerId) return;
    stopEdgeMotion();
    activeDragPointer = null;
    stopDragHeartbeat();
    send({ type: "button", button: "left", pressed: false });
  };

  const startMouseDrag = (pointer, dx, dy) => {
    pointer.dragging = true;
    activeDragPointer = pointer.id;
    send({ type: "button", button: "left", pressed: true });
    startDragHeartbeat();
    send({ type: "move", dx, dy });
  };

  const stopPointerTimer = (pointer) => {
    if (pointer.holdTimer !== null) {
      window.clearTimeout(pointer.holdTimer);
      pointer.holdTimer = null;
    }
  };

  const endPointer = (event, canceled = false) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    stopPointerTimer(pointer);
    pointers.delete(event.pointerId);
    if (pointers.size < 2) multiTouchGesture = null;

    if (pointer.dragging) {
      releaseMouseDrag(pointer.id);
      return;
    }
    if (edgeMotionState?.pointerId === pointer.id) stopEdgeMotion();
    if (canceled) {
      if (pointer.dragEligible) flushPendingTrackpadClick();
      return;
    }
    if (pointer.pinched) return;
    if (pointer.rightClicked) {
      return;
    }

    const heldFor = Date.now() - pointer.startedAt;
    if (trackpadMode) {
      if (pointer.dragEligible) {
        if (pointer.moved < TRACKPAD_DEADZONE_PX) {
          cancelPendingTrackpadClick();
          send({ type: "click", button: "left" });
          send({ type: "click", button: "left" });
        } else {
          flushPendingTrackpadClick();
        }
        markModeUsed("trackpad");
      } else if (pointer.moved < TRACKPAD_DEADZONE_PX && heldFor < LONG_PRESS_MS) {
        deferTrackpadClick(pointer);
        markModeUsed("trackpad");
      }
      return;
    }

    if (pointer.axis && pointers.size === 0 && !pointer.pinched && !canceled) {
      startMomentum(pointer.axis, pointer.velocity);
    } else if (pointer.moved < SCROLL_DEADZONE_PX && heldFor < 280) {
      send({ type: "click", button: "left" });
      markModeUsed("scroll");
    }
    if (pointers.size === 0 && !pointer.axis) scrollRemainder = 0;
  };

  const scrollWithAxisLock = (pointer, event, now) => {
    let axisJustLocked = false;
    if (pointer.axis === null) {
      const totalX = event.clientX - pointer.startX;
      const totalY = event.clientY - pointer.startY;
      if (Math.max(Math.abs(totalX), Math.abs(totalY)) < SCROLL_DEADZONE_PX) return;
      if (Math.abs(totalY) >= Math.abs(totalX) * AXIS_LOCK_RATIO) {
        pointer.axis = "vertical";
        pointer.axisPosition = pointer.startY;
        axisJustLocked = true;
      } else if (Math.abs(totalX) >= Math.abs(totalY) * AXIS_LOCK_RATIO) {
        pointer.axis = "horizontal";
        pointer.axisPosition = pointer.startX;
        axisJustLocked = true;
      } else {
        return;
      }
    }

    const position = pointer.axis === "vertical" ? event.clientY : event.clientX;
    const delta = position - pointer.axisPosition;
    pointer.axisPosition = position;
    const elapsed = Math.max(8, now - pointer.lastSampleTime);
    const velocityDelta = axisJustLocked ? 0 : position - pointer.axisVelocityPosition;
    const sampleVelocity = velocityDelta / elapsed;
    pointer.velocity = pointer.velocity * 0.65 + sampleVelocity * 0.35;
    pointer.lastSampleTime = now;
    pointer.axisVelocityPosition = position;
    scrollRemainder += delta;
    const steps = Math.trunc(scrollRemainder / WHEEL_STEP_PX);
    sendScroll(pointer.axis, steps);
    scrollRemainder -= steps * WHEEL_STEP_PX;
  };

  const handleMultiTouchMove = () => {
    if (!multiTouchGesture) return;
    const center = getCenter();
    const distance = getDistance();
    if (!center || distance === null) return;

    const gesture = multiTouchGesture;
    const totalX = center.x - gesture.startCenter.x;
    const totalY = center.y - gesture.startCenter.y;
    const totalDistance = distance - gesture.startDistance;

    if (gesture.kind === null) {
      const fingerTravel = [...pointers].map(([id, pointer]) => {
        const start = gesture.startPositions.get(id);
        return Math.hypot(pointer.x - start.x, pointer.y - start.y);
      });
      if (!fingerTravel.every((travel) => travel >= 4)) return;

      if (Math.abs(totalDistance) >= PINCH_DEADZONE_PX) {
        gesture.kind = "pinch";
      } else if (
        trackpadMode
        && Math.max(Math.abs(totalX), Math.abs(totalY)) >= MULTI_TOUCH_DEADZONE_PX
      ) {
        const axis = Math.abs(totalY) >= Math.abs(totalX) * AXIS_LOCK_RATIO
          ? "vertical"
          : Math.abs(totalX) >= Math.abs(totalY) * AXIS_LOCK_RATIO
            ? "horizontal"
            : null;
        if (axis === null) return;
        gesture.kind = "scroll";
        gesture.axis = axis;
        gesture.lastCenter = gesture.startCenter;
      } else {
        return;
      }
    }

    if (gesture.kind === "pinch") {
      const distanceDelta = distance - gesture.lastDistance;
      if (Math.abs(distanceDelta) >= PINCH_DEADZONE_PX) {
        send({ type: "zoom", delta: distanceDelta > 0 ? 1 : -1 });
        gesture.lastDistance = distance;
      }
      return;
    }

    const axisPosition = gesture.axis === "vertical" ? center.y : center.x;
    const previousPosition = gesture.axis === "vertical"
      ? gesture.lastCenter.y
      : gesture.lastCenter.x;
    scrollRemainder += axisPosition - previousPosition;
    gesture.lastCenter = center;
    const steps = Math.trunc(scrollRemainder / WHEEL_STEP_PX);
    sendScroll(gesture.axis, steps);
    scrollRemainder -= steps * WHEEL_STEP_PX;
  };

  modeToggle.addEventListener("pointerdown", (event) => event.stopPropagation());
  modeToggle.addEventListener("click", () => {
    markModeUsed(trackpadMode ? "trackpad" : "scroll");
    flushPendingTrackpadClick();
    stopEdgeMotion();
    if (activeDragPointer !== null) releaseMouseDrag(activeDragPointer);
    cancelMomentum();
    trackpadMode = !trackpadMode;
    multiTouchGesture = null;
    surface.classList.toggle("is-trackpad-mode", trackpadMode);
    modeToggle.setAttribute("aria-pressed", String(trackpadMode));
    modeToggle.setAttribute(
      "aria-label",
      trackpadMode ? "Switch to scroll mode" : "Switch to trackpad mode",
    );
    modeToggleLabel.textContent = trackpadMode ? "Scroll" : "Trackpad";
    showModeGuide();
  });

  keyboardToggle.addEventListener("pointerdown", (event) => event.stopPropagation());
  keyboardToggle.addEventListener("click", () => {
    setKeyboardOpen(keyboardDock.hidden);
  });
  keyboardInput.addEventListener("focus", () => {
    keyboardToggle.classList.add("is-focused");
  });
  keyboardInput.addEventListener("blur", () => {
    keyboardToggle.classList.remove("is-focused");
  });
  keyboardInput.addEventListener("input", (event) => {
    if (!event.isComposing) sendKeyboardChanges();
  });
  keyboardInput.addEventListener("compositionend", sendKeyboardChanges);
  keyboardInput.addEventListener("beforeinput", (event) => {
    if (
      keyboardInput.value.length === 0
      && event.inputType === "deleteContentBackward"
    ) {
      event.preventDefault();
      sendKeyboardKey("backspace", 1);
    } else if (
      keyboardInput.value.length === 0
      && event.inputType === "deleteContentForward"
    ) {
      event.preventDefault();
      sendKeyboardKey("delete", 1);
    }
  });
  keyboardInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendKeyboardKey("enter", 1);
    } else if (event.key === "Escape") {
      setKeyboardOpen(false);
    }
  });

  surface.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    cancelMomentum();
    if (pointers.size === 0) scrollRemainder = 0;
    if (activeDragPointer !== null) releaseMouseDrag(activeDragPointer);
    markModeUsed(trackpadMode ? "trackpad" : "scroll");
    const now = Date.now();
    const previousTap = pendingTrackpadClick;
    const dragEligible = trackpadMode
      && previousTap
      && now - previousTap.time <= DOUBLE_TAP_MS
      && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) <= DOUBLE_TAP_RADIUS_PX;
    if (dragEligible) {
      window.clearTimeout(previousTap.timer);
      previousTap.timer = null;
    } else if (previousTap) {
      flushPendingTrackpadClick();
    }
    const pointer = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      moved: 0,
      startedAt: now,
      lastSampleTime: performance.now(),
      lastMoveTime: performance.now(),
      lastSentX: event.clientX,
      lastSentY: event.clientY,
      axis: null,
      axisPosition: null,
      axisVelocityPosition: null,
      velocity: 0,
      pinched: false,
      dragEligible: Boolean(dragEligible),
      dragging: false,
      rightClicked: false,
      holdTimer: null,
    };
    surface.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, pointer);
    if (pointers.size > 1) {
      scrollRemainder = 0;
      flushPendingTrackpadClick();
      stopEdgeMotion();
      for (const activePointer of pointers.values()) activePointer.pinched = true;
      beginMultiTouchGesture();
    } else if (trackpadMode && !pointer.dragEligible) {
      pointer.holdTimer = window.setTimeout(() => {
        if (
          pointers.has(pointer.id)
          && pointers.size === 1
          && !pointer.pinched
          && pointer.moved < TRACKPAD_DEADZONE_PX
        ) {
          pointer.rightClicked = true;
          send({ type: "click", button: "right" });
          markModeUsed("trackpad");
        }
      }, LONG_PRESS_MS);
    }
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
    const now = performance.now();

    if (pointers.size >= 2) {
      for (const activePointer of pointers.values()) activePointer.pinched = true;
      handleMultiTouchMove();
      return;
    }

    if (trackpadMode) {
      if (pointer.rightClicked) return;
      if (pointer.moved >= TRACKPAD_DEADZONE_PX) {
        stopPointerTimer(pointer);
        if (pointer.dragEligible && !pointer.dragging) {
          cancelPendingTrackpadClick();
          const scale = trackpadSpeed(
            pointer,
            event.clientX - pointer.startX,
            event.clientY - pointer.startY,
            now,
          );
          pointer.lastSentX = event.clientX;
          pointer.lastSentY = event.clientY;
          startMouseDrag(
            pointer,
            Math.round((event.clientX - pointer.startX) * scale),
            Math.round((event.clientY - pointer.startY) * scale),
          );
        } else if (pointer.dragging) {
          sendTrackpadMove(pointer, dx, dy, now);
        } else {
          cancelPendingTrackpadClick();
          const moveX = event.clientX - pointer.lastSentX;
          const moveY = event.clientY - pointer.lastSentY;
          pointer.lastSentX = event.clientX;
          pointer.lastSentY = event.clientY;
          sendTrackpadMove(pointer, moveX, moveY, now);
        }
      }
      if (dx !== 0) pointer.lastDirectionX = Math.sign(dx);
      if (dy !== 0) pointer.lastDirectionY = Math.sign(dy);
      updateEdgeMotion(pointer, now);
      return;
    }

    scrollWithAxisLock(pointer, event, now);
  });

  surface.addEventListener("pointerup", (event) => endPointer(event));
  surface.addEventListener("pointercancel", (event) => endPointer(event, true));
  surface.addEventListener("lostpointercapture", (event) => endPointer(event, true));
  surface.addEventListener("contextmenu", (event) => event.preventDefault());
  window.addEventListener("pagehide", () => {
    if (activeDragPointer === null || !key) return;
    void request("/api/input", { type: "button", button: "left", pressed: false }, true)
      .catch(() => {});
  });

  showModeGuide();
  checkConnection();
  window.setInterval(checkConnection, 2500);
})();
