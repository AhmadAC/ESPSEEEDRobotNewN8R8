const UART_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const UART_RX_CHAR_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const UART_TX_CHAR_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";

let isConnected = false;
let isConnecting = false;
let bleBackend = null;
let nativeDeviceId = null;
let nativeListenersRegistered = false;
let webDevice = null;
let webServer = null;
let webTxChar = null;
let webRxNotifyChar = null;

let rxCount = 0;
let txCount = 0;
let rawLogLines = [];
let rxLineBuffer = "";
let lastSensorRxMs = 0;
let isReadingSensor = false;
let cmdQueue = [];
let isProcessingQueue = false;
let toastTimeout = null;

function updateCounterDisplay() {
  const el = document.getElementById("ble-counters");
  if (el) el.innerText = `RX: ${rxCount} | TX: ${txCount}`;
}

function showToast(msg, type = "info") {
  const toast = document.getElementById("toast-notification");
  const text = document.getElementById("toast-message");
  const icon = document.getElementById("toast-icon");
  if (!toast || !text) return;

  text.innerText = msg;
  if (type === "success") {
    toast.style.borderColor = "#10b981";
    if (icon) icon.style.color = "#10b981";
  } else if (type === "error") {
    toast.style.borderColor = "#ef4444";
    if (icon) icon.style.color = "#ef4444";
  } else if (type === "warn") {
    toast.style.borderColor = "#f59e0b";
    if (icon) icon.style.color = "#f59e0b";
  } else {
    toast.style.borderColor = "#38bdf8";
    if (icon) icon.style.color = "#38bdf8";
  }

  toast.classList.add("show");
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => { toast.classList.remove("show"); }, 2400);
}

function getBleBackend() {
  if (window.BluetoothLe) return { type: "capacitor", ble: window.BluetoothLe, owner: window };
  if (window.parent?.BluetoothLe) return { type: "capacitor", ble: window.parent.BluetoothLe, owner: window.parent };
  if (window.Capacitor?.Plugins?.BluetoothLe) return { type: "capacitor", ble: window.Capacitor.Plugins.BluetoothLe, owner: window };
  if (window.parent?.Capacitor?.Plugins?.BluetoothLe) return { type: "capacitor", ble: window.parent.Capacitor.Plugins.BluetoothLe, owner: window.parent };
  if (navigator.bluetooth) return { type: "web-bluetooth", owner: window };
  return null;
}

function initBackendUI() {
  const backend = getBleBackend();
  const badge = document.getElementById("backend-badge");
  if (!backend) { badge.innerText = "No BLE"; return; }
  if (backend.type === "capacitor") {
    bleBackend = "capacitor";
    badge.innerText = "iOS CoreBLE";
    badge.style.color = "#6ee7b7";
  } else {
    bleBackend = "web-bluetooth";
    badge.innerText = "Web BLE";
    badge.style.color = "#7dd3fc";
  }
}

async function toggleConnection() {
  if (isConnecting) return;
  if (isConnected) await disconnectDevice();
  else await connectDevice();
}

async function connectDevice() {
  if (isConnecting || isConnected) return;
  isConnecting = true;

  const backend = getBleBackend();
  if (!backend) {
    showToast("Bluetooth is unavailable in this environment.", "error");
    appendLog("Error", "No BluetoothLe plugin found in window or parent.");
    isConnecting = false;
    return;
  }

  setUiState("Connecting...", "#f59e0b", "Connecting");
  appendLog("BLE", "Opening BLE device picker...");

  try {
    if (backend.type === "capacitor") {
      const Ble = backend.ble;
      await Ble.initialize();

      const device = await Ble.requestDevice({ services: [UART_SERVICE_UUID] });
      if (!device || !device.deviceId) throw new Error("No device selected.");

      nativeDeviceId = device.deviceId;
      appendLog("BLE", `Connecting to ${device.name || nativeDeviceId}...`);

      try { if (Ble.stopLEScan) await Ble.stopLEScan(); } catch (e) {}

      await Ble.connect({ deviceId: nativeDeviceId });
      await new Promise(r => setTimeout(r, 600));

      if (Ble.addListener && !nativeListenersRegistered) {
        nativeListenersRegistered = true;
        try {
          await Ble.addListener("disconnected", (info) => {
            if (!info || !info.deviceId || info.deviceId === nativeDeviceId) {
              appendLog("BLE", "Received disconnect event from native layer.");
              onDisconnectedCleanup();
            }
          });
          await Ble.addListener("notification", (result) => {
            if (result) {
              const decoded = universalBleDecode(result.value !== undefined ? result.value : result);
              if (decoded) handleIncomingBleData(decoded, "NOTIF");
            }
          });
        } catch (e) {}
      }

      try {
        await Ble.startNotifications({
          deviceId: nativeDeviceId,
          service: UART_SERVICE_UUID,
          characteristic: UART_TX_CHAR_UUID
        }, (result) => {
          if (result) {
            const decoded = universalBleDecode(result.value !== undefined ? result.value : result);
            if (decoded) handleIncomingBleData(decoded, "NOTIF");
          }
        });
        appendLog("BLE", "Notifications registered on TX Characteristic.");
      } catch (notifErr) {
        appendLog("BLE Warn", `Notify registration: ${notifErr.message || notifErr}`);
      }

      onConnectedSuccess(device.name || "ESP32-Robot");

    } else if (backend.type === "web-bluetooth") {
      webDevice = await navigator.bluetooth.requestDevice({
        filters: [
          { services: [UART_SERVICE_UUID] },
          { namePrefix: "ESP" }
        ],
        optionalServices: [UART_SERVICE_UUID]
      });

      webDevice.addEventListener("gattserverdisconnected", onDisconnectedCleanup);
      webServer = await webDevice.gatt.connect();

      const service = await webServer.getPrimaryService(UART_SERVICE_UUID);
      webTxChar = await service.getCharacteristic(UART_RX_CHAR_UUID);

      try {
        webRxNotifyChar = await service.getCharacteristic(UART_TX_CHAR_UUID);
        await webRxNotifyChar.startNotifications();
        webRxNotifyChar.addEventListener("characteristicvaluechanged", (e) => {
          const decoded = universalBleDecode(e.target.value);
          if (decoded) handleIncomingBleData(decoded, "WEB-BLE");
        });
      } catch (notifErr) {
        appendLog("BLE Warn", `Web notify setup: ${notifErr.message || notifErr}`);
      }

      onConnectedSuccess(webDevice.name || "ESP32-Robot");
    }
  } catch (err) {
    if (!isConnected) {
      appendLog("Error", `Connection failed: ${err.message || err}`);
      showToast("Bluetooth failed to connect", "error");
      onDisconnectedCleanup();
    }
  } finally {
    isConnecting = false;
  }
}

async function disconnectDevice() {
  const backend = getBleBackend();
  try {
    if (backend && backend.type === "capacitor" && nativeDeviceId) {
      try {
        await backend.ble.stopNotifications({
          deviceId: nativeDeviceId,
          service: UART_SERVICE_UUID,
          characteristic: UART_TX_CHAR_UUID
        });
      } catch (e) {}
      await backend.ble.disconnect({ deviceId: nativeDeviceId });
    } else if (webDevice?.gatt?.connected) {
      await webDevice.gatt.disconnect();
    }
  } catch (e) {}
  onDisconnectedCleanup();
}

function onConnectedSuccess(name) {
  isConnected = true;
  isConnecting = false;
  rxLineBuffer = "";
  lastSensorRxMs = 0;
  document.getElementById("device-name").innerText = name;
  setUiState("Connected", "#10b981", "Disconnect");
  appendLog("BLE", `Connected to ${name}. Telemetry active.`);
  showToast(`Connected to ${name}`, "success");

  // Perform an immediate GATT characteristic read as baseline, then request full status
  setTimeout(() => {
    readSensorCharacteristic();
  }, 350);

  // Allow 1000ms for CoreBluetooth descriptor negotiation before issuing first commands
  setTimeout(() => {
    sendCommand("status");
    setTimeout(() => sendCommand("cal_get"), 350);
    setTimeout(() => sendCommand("gethw"), 700);
    setTimeout(() => sendCommand("getswitchkeys"), 1050);
  }, 1000);

  startActivePolling();
}

function onDisconnectedCleanup() {
  isConnected = false;
  isConnecting = false;
  nativeDeviceId = null;
  webDevice = null;
  webServer = null;
  webTxChar = null;
  webRxNotifyChar = null;
  rxLineBuffer = "";
  lastSensorRxMs = 0;
  isReadingSensor = false;
  cmdQueue = [];
  isProcessingQueue = false;
  document.getElementById("device-name").innerText = "None Connected";
  setUiState("Disconnected", "#f43f5e", "Connect BLE");
  appendLog("BLE", "Device disconnected.");

  if (typeof resetSensorUIOnDisconnect === "function") {
    resetSensorUIOnDisconnect();
  }
  stopTelemetryTimers();
}

async function readSensorCharacteristic() {
  if (!isConnected || isConnecting || isReadingSensor) return;
  const backend = getBleBackend();
  if (!backend) return;

  isReadingSensor = true;
  try {
    if (backend.type === "capacitor" && nativeDeviceId && backend.ble.read) {
      const res = await backend.ble.read({
        deviceId: nativeDeviceId,
        service: UART_SERVICE_UUID,
        characteristic: UART_TX_CHAR_UUID
      });
      if (res) {
        const decoded = universalBleDecode(res.value !== undefined ? res.value : res);
        if (decoded) {
          handleIncomingBleData(decoded.endsWith("\n") ? decoded : (decoded + "\n"), "READ");
        }
      }
    } else if (webRxNotifyChar && webRxNotifyChar.readValue) {
      const val = await webRxNotifyChar.readValue();
      const decoded = universalBleDecode(val);
      if (decoded) {
        handleIncomingBleData(decoded.endsWith("\n") ? decoded : (decoded + "\n"), "READ");
      }
    }
  } catch (e) {
    // Ignore transient read errors while notifications are active
  } finally {
    isReadingSensor = false;
  }
}

async function sendCommand(commandText) {
  cmdQueue.push(commandText);
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  while (cmdQueue.length > 0) {
    const nextCmd = cmdQueue.shift();
    await executeSendCommand(nextCmd);
    if (cmdQueue.length > 0) {
      await new Promise(r => setTimeout(r, 50));
    }
  }
  isProcessingQueue = false;
}

function textToHexBytes(str, spaced = true) {
  let hex = "";
  for (let i = 0; i < str.length; i++) {
    let h = str.charCodeAt(i).toString(16);
    hex += (h.length === 1 ? "0" + h : h) + (spaced ? " " : "");
  }
  return hex.trim();
}

function textToBase64(str) {
  try { return btoa(str); } catch (e) { return ""; }
}

function buildOwnerDataView(ownerWin, uint8) {
  const OwnerBuffer = (ownerWin && ownerWin.ArrayBuffer) ? ownerWin.ArrayBuffer : ArrayBuffer;
  const OwnerUint8 = (ownerWin && ownerWin.Uint8Array) ? ownerWin.Uint8Array : Uint8Array;
  const OwnerDV = (ownerWin && ownerWin.DataView) ? ownerWin.DataView : DataView;

  const buf = new OwnerBuffer(uint8.byteLength);
  new OwnerUint8(buf).set(uint8);
  return new OwnerDV(buf);
}

async function executeSendCommand(commandText) {
  if (!isConnected) {
    appendLog("Offline", commandText);
    return;
  }

  const backend = getBleBackend();
  const payload = commandText.endsWith("\n") ? commandText : (commandText + "\n");

  try {
    if (backend && backend.type === "capacitor" && nativeDeviceId) {
      const Ble = backend.ble;
      const uint8 = new TextEncoder().encode(payload);
      const dataViewPayload = buildOwnerDataView(backend.owner, uint8);
      const hexPayloadSpaced = textToHexBytes(payload, true);
      const hexPayloadCompact = textToHexBytes(payload, false);
      const b64Payload = textToBase64(payload);

      let writeSuccess = false;

      // 1. Try DataView constructed in the plugin's realm (required by @capacitor-community/bluetooth-le)
      if (Ble.writeWithoutResponse) {
        try {
          await Ble.writeWithoutResponse({
            deviceId: nativeDeviceId,
            service: UART_SERVICE_UUID,
            characteristic: UART_RX_CHAR_UUID,
            value: dataViewPayload
          });
          writeSuccess = true;
        } catch (e1) {}
      }

      // 2. Fall back to hex-encoded string formats
      if (!writeSuccess && Ble.writeWithoutResponse) {
        try {
          await Ble.writeWithoutResponse({
            deviceId: nativeDeviceId,
            service: UART_SERVICE_UUID,
            characteristic: UART_RX_CHAR_UUID,
            value: hexPayloadSpaced
          });
          writeSuccess = true;
        } catch (e2) {}
      }

      if (!writeSuccess && Ble.writeWithoutResponse) {
        try {
          await Ble.writeWithoutResponse({
            deviceId: nativeDeviceId,
            service: UART_SERVICE_UUID,
            characteristic: UART_RX_CHAR_UUID,
            value: hexPayloadCompact
          });
          writeSuccess = true;
        } catch (e2b) {}
      }

      // 3. Fall back to standard write with DataView
      if (!writeSuccess && Ble.write) {
        try {
          await Ble.write({
            deviceId: nativeDeviceId,
            service: UART_SERVICE_UUID,
            characteristic: UART_RX_CHAR_UUID,
            value: dataViewPayload
          });
          writeSuccess = true;
        } catch (e3) {}
      }

      // 4. Fall back to base64 payload
      if (!writeSuccess && Ble.write) {
        try {
          await Ble.write({
            deviceId: nativeDeviceId,
            service: UART_SERVICE_UUID,
            characteristic: UART_RX_CHAR_UUID,
            value: b64Payload
          });
          writeSuccess = true;
        } catch (e4) {
          throw e4;
        }
      }

      txCount++;
      updateCounterDisplay();
      if (commandText !== "status" && !commandText.startsWith("get")) {
        appendLog("TX", commandText);
      }

    } else if (webTxChar) {
      const encoder = new TextEncoder();
      const bytes = encoder.encode(payload);

      if (webTxChar.writeValueWithoutResponse) await webTxChar.writeValueWithoutResponse(bytes);
      else await webTxChar.writeValue(bytes);

      txCount++;
      updateCounterDisplay();
      if (commandText !== "status" && !commandText.startsWith("get")) {
        appendLog("TX", commandText);
      }
    }
  } catch (err) {
    const errMsg = err.message || String(err);
    appendLog("Send Error", errMsg);
    if (errMsg.toLowerCase().includes("not connected") || errMsg.toLowerCase().includes("disconnected")) {
      onDisconnectedCleanup();
    }
  }
}

function universalBleDecode(val) {
  if (val === null || val === undefined) return "";

  if (typeof val === "object" && val !== null && val.value !== undefined) {
    val = val.value;
  }

  if (typeof val === "object" && val !== null) {
    try {
      const tag = Object.prototype.toString.call(val);
      if (ArrayBuffer.isView(val)) {
        const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        return new TextDecoder().decode(bytes);
      }
      if (tag === "[object ArrayBuffer]" || val instanceof ArrayBuffer) {
        return new TextDecoder().decode(new Uint8Array(val));
      }
      if (Array.isArray(val)) {
        return new TextDecoder().decode(new Uint8Array(val));
      }
      if (Array.isArray(val.data)) {
        return new TextDecoder().decode(new Uint8Array(val.data));
      }
    } catch (e) {}
  }

  if (typeof val === "string") {
    let raw = val.trim();
    if (!raw) return "";

    const cleanHex = raw.replace(/[\s:]+/g, "");
    if (/^[0-9a-fA-F]+$/.test(cleanHex) && cleanHex.length >= 2 && cleanHex.length % 2 === 0) {
      let hexDecoded = "";
      for (let i = 0; i < cleanHex.length; i += 2) {
        const charCode = parseInt(cleanHex.substring(i, i + 2), 16);
        if (charCode !== 0) {
          hexDecoded += String.fromCharCode(charCode);
        }
      }
      if (hexDecoded && (/^[\x20-\x7E\r\n\t]+$/.test(hexDecoded) || hexDecoded.includes("SENS:") || hexDecoded.includes("STATUS:") || hexDecoded.includes("ANG:") || hexDecoded.includes("CAL:") || hexDecoded.includes("HWPINS:") || hexDecoded.includes("HWNAMES:"))) {
        return hexDecoded;
      }
    }

    try {
      const b64Decoded = atob(raw);
      if (b64Decoded && (/^[\x20-\x7E\r\n\t]+$/.test(b64Decoded) || b64Decoded.includes("SENS:") || b64Decoded.includes("STATUS:") || b64Decoded.includes("ANG:") || b64Decoded.includes("CAL:") || b64Decoded.includes("HWPINS:") || b64Decoded.includes("HWNAMES:"))) {
        return b64Decoded;
      }
    } catch (e) {}

    return raw;
  }

  return String(val);
}

function handleIncomingBleData(rawText, sourceTag = "BLE") {
  if (!rawText) return;

  if (typeof rawText === "string") {
    const trimmed = rawText.trim();
    if (/^[0-9a-fA-F]{4,}$/.test(trimmed) && trimmed.length % 2 === 0) {
      const decodedHex = universalBleDecode(trimmed);
      if (decodedHex !== trimmed) {
        rawText = decodedHex;
      }
    }
  }

  rxCount++;
  updateCounterDisplay();

  rxLineBuffer += String(rawText).replace(/\r/g, "");
  if (rxLineBuffer.length > 2048) {
    rxLineBuffer = rxLineBuffer.slice(-512);
  }

  const parts = rxLineBuffer.split("\n");
  rxLineBuffer = parts.pop() || "";

  parts.forEach(line => {
    let text = line.trim();
    if (!text) return;

    if (!text.startsWith("SENS:") && !text.startsWith("STATUS:") && !text.startsWith("ANG:") && !text.startsWith("HWPINS:") && !text.startsWith("HWNAMES:")) {
      appendLog(sourceTag, text);
    }

    if (text.startsWith("SENS:")) {
      const fields = text.substring(5).split(",");
      if (fields.length >= 3) {
        const dist = parseFloat(fields[0]);
        const en = (fields[1] === "1");
        const th = parseInt(fields[2], 10);
        lastSensorRxMs = Date.now();
        updateSensorState(en);
        updateDistanceUI(dist, th, sourceTag);
      }
      return;
    }

    if (text.startsWith("ANG:")) {
      const fields = text.substring(4).split(",");
      if (fields.length >= 4 && !isOffsetMode) {
        applyReceivedAngles(parseInt(fields[0], 10), parseInt(fields[1], 10), parseInt(fields[2], 10), parseInt(fields[3], 10));
      }
      return;
    }

    if (text.startsWith("HWPINS:")) {
      applyReceivedHardwarePins(text);
      return;
    }

    if (text.startsWith("HWNAMES:")) {
      applyReceivedHardwareNames(text);
      return;
    }

    if (text.startsWith("STATUS:")) {
      const matchV = text.match(/vol=(\d+)/i);
      if (matchV) updateVolDisplay(matchV[1]);

      const mDist = text.match(/dist=([-\d.]+)/i);
      const mSen = text.match(/sen=(\d+)/i);
      const mTh = text.match(/th=(\d+)/i);

      if (mSen) {
        updateSensorState(mSen[1] === "1");
      }
      if (mDist) {
        const distVal = parseFloat(mDist[1]);
        const sliderTh = parseInt(document.getElementById("sens-dist-slider")?.value, 10);
        const thVal = mTh ? parseInt(mTh[1], 10) : (!isNaN(sliderTh) ? sliderTh : 20);
        lastSensorRxMs = Date.now();
        updateDistanceUI(distVal, thVal, sourceTag);
      }
    }
    else if (text.startsWith("CAL:")) {
      applyReceivedOffsets(text);
    }
  });
}

function setUiState(statusText, dotColor, btnText) {
  document.getElementById("status-text").innerText = statusText;
  const dot = document.getElementById("status-dot");
  dot.style.background = dotColor;
  dot.style.boxShadow = `0 0 6px ${dotColor}`;
  const btn = document.getElementById("connect-btn");
  btn.querySelector("span").innerText = btnText;
}

function appendLog(sender, text) {
  const term = document.getElementById("terminal");
  if (!term) return;
  const time = new Date().toLocaleTimeString().split(" ")[0];
  const entry = `[${time}] ${sender}: ${text}`;
  rawLogLines.push(entry);
  if (rawLogLines.length > 250) rawLogLines.shift();

  const div = document.createElement("div");
  let senderColor = "#38bdf8";
  if (sender === "ESP32" || sender === "NOTIF" || sender === "READ") senderColor = "#34d399";
  if (sender === "Switch") senderColor = "#c084fc";
  if (sender === "Sync") senderColor = "#f472b6";
  if (sender === "Calibration" || sender === "Trim") senderColor = "#f59e0b";
  if (sender.includes("Error") || sender.includes("Warn")) senderColor = "#f87171";
  if (sender === "TX") senderColor = "#fbbf24";
  if (sender === "Obstacle") senderColor = "#f43f5e";
  if (sender === "Sensor") senderColor = "#a855f7";
  if (sender === "Config") senderColor = "#38bdf8";

  div.innerHTML = `<span style="color:rgba(255,255,255,0.3);">[${time}]</span> <span style="color:${senderColor}; font-weight:700;">${sender}:</span> <span>${escapeHtml(text)}</span>`;
  term.appendChild(div);
  term.scrollTop = term.scrollHeight;
}

function clearLogs() {
  rawLogLines = [];
  rxCount = 0;
  txCount = 0;
  updateCounterDisplay();
  document.getElementById("terminal").innerHTML = '<div style="color:rgba(255,255,255,0.4); font-style:italic;">Logs cleared. Ready...</div>';
}

function escapeHtml(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function exportTerminalLogs() {
  const header = `ROBOT DIAGNOSTIC LOG\nExported: ${new Date().toISOString()}\nBackend: ${bleBackend || "None"}\nRX: ${rxCount} | TX: ${txCount}\n\n`;
  const fullText = header + rawLogLines.join("\n");
  const filename = `robot-log-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;

  if (navigator.share && navigator.canShare) {
    try {
      const file = new File([fullText], filename, { type: "text/plain" });
      if (navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: "Robot Log" }).catch(() => {});
        return;
      }
    } catch (e) {}
  }

  const blob = new Blob([fullText], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}