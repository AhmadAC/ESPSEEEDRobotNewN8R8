let sensorEnabled = false;
let isObstacleTripped = false;
let telemetryPollTimer = null;
let lastOorLogMs = 0;

function initSensorStorage() {
  sensorEnabled = false;
  updateSensorState(false);

  try {
    const th = localStorage.getItem("esp32_sens_thresh");
    if (th) {
      const sl = document.getElementById("sens-dist-slider");
      const valLbl = document.getElementById("sens-dist-val");
      if (sl) sl.value = th;
      if (valLbl) valLbl.innerText = th + "cm";
    }
    const tripAct = localStorage.getItem("esp32_sens_trip_act");
    if (tripAct) {
      const el = document.getElementById("sens-trip-act");
      if (el) el.value = tripAct;
    }
    const tripAud = localStorage.getItem("esp32_sens_trip_aud");
    if (tripAud) {
      const el = document.getElementById("sens-trip-aud");
      if (el) el.value = tripAud;
    }
    const clearAct = localStorage.getItem("esp32_sens_clear_act");
    if (clearAct) {
      const el = document.getElementById("sens-clear-act");
      if (el) el.value = clearAct;
    }
    const clearAud = localStorage.getItem("esp32_sens_clear_aud");
    if (clearAud) {
      const el = document.getElementById("sens-clear-aud");
      if (el) el.value = clearAud;
    }
  } catch (e) {}
}

function updateSensorState(enabled) {
  sensorEnabled = enabled;
  const btn = document.getElementById("sensor-toggle-btn");
  const tagEl = document.getElementById("sens-source-tag");
  if (btn) {
    btn.innerText = sensorEnabled ? "ENABLED" : "DISABLED";
    btn.style.background = sensorEnabled ? "#10b981" : "#475569";
  }

  if (tagEl && !sensorEnabled && !isConnected) {
    tagEl.innerText = "STANDBY";
    tagEl.style.color = "rgba(255,255,255,0.5)";
  }

  if (!sensorEnabled) {
    isObstacleTripped = false;
  }
}

function resetSensorUIOnDisconnect() {
  sensorEnabled = false;
  isObstacleTripped = false;
  updateSensorState(false);

  const distEl = document.getElementById("sens-live-dist");
  const tagEl = document.getElementById("sens-source-tag");
  if (distEl) {
    distEl.innerText = "--";
    distEl.style.color = "rgba(255,255,255,0.4)";
  }
  if (tagEl) {
    tagEl.innerText = "STANDBY";
    tagEl.style.color = "rgba(255,255,255,0.5)";
  }
}

function updateDistanceUI(distVal, thVal, sourceLabel = "BLE") {
  const distEl = document.getElementById("sens-live-dist");
  const tagEl = document.getElementById("sens-source-tag");

  const numDist = parseFloat(distVal);
  const numTh = parseFloat(thVal) || 20.0;

  if (tagEl) {
    if (isConnected) {
      tagEl.innerText = sensorEnabled ? sourceLabel : `${sourceLabel} (MON)`;
      tagEl.style.color = sensorEnabled ? "#10b981" : "#38bdf8";
    } else {
      tagEl.innerText = "STANDBY";
      tagEl.style.color = "rgba(255,255,255,0.5)";
    }
  }

  if (!isNaN(numDist) && numDist > 0.0 && numDist <= 400.0) {
    if (distEl) {
      distEl.innerText = numDist.toFixed(1) + "cm";
      if (!sensorEnabled) {
        distEl.style.color = "#38bdf8";
      } else {
        distEl.style.color = (numDist < numTh) ? "#ef4444" : "#10b981";
      }
    }

    if (sensorEnabled) {
      if (numDist < numTh) {
        if (!isObstacleTripped) {
          isObstacleTripped = true;
          triggerObstacleTrip(numDist, numTh);
        }
      } else {
        if (isObstacleTripped) {
          isObstacleTripped = false;
          triggerObstacleClear(numDist, numTh);
        }
      }
    } else {
      isObstacleTripped = false;
    }
  } else {
    if (distEl) {
      distEl.innerText = isConnected ? "No Echo" : "--";
      distEl.style.color = isConnected ? "#f59e0b" : "rgba(255,255,255,0.4)";
    }
    if (isConnected && (Date.now() - lastOorLogMs > 15000)) {
      lastOorLogMs = Date.now();
      appendLog("Sensor", `ESP32 reported dist=${distVal} (out of range >400cm or check Trig/Echo pins)`);
    }
  }
}

function triggerObstacleTrip(dist, th) {
  const tripAct = document.getElementById("sens-trip-act")?.value || "sit";
  const tripAud = document.getElementById("sens-trip-aud")?.value || "beep";

  appendLog("Obstacle", `TRIP TRIGGERED: ${dist.toFixed(1)}cm < ${th}cm (Action: ${tripAct}, Audio: ${tripAud})`);

  if (tripAct && tripAct !== "none") {
    sendCommand(tripAct);
  }

  playSensorSound(tripAud);
}

function triggerObstacleClear(dist, th) {
  const clearAct = document.getElementById("sens-clear-act")?.value || "stand";
  const clearAud = document.getElementById("sens-clear-aud")?.value || "none";

  appendLog("Obstacle", `CLEARED: ${dist.toFixed(1)}cm >= ${th}cm (Action: ${clearAct}, Audio: ${clearAud})`);

  if (clearAct && clearAct !== "none") {
    sendCommand(clearAct);
  }

  playSensorSound(clearAud);
}

function playSensorSound(audType) {
  if (!audType || audType === "none") return;

  if (audType === "dog_bark" || audType === "bark") {
    sendCommand("bark");
  } else if (audType === "test_beep" || audType === "beep") {
    sendCommand("beep");
  } else {
    sendCommand(audType);
  }
}

function toggleSensor() {
  sensorEnabled = !sensorEnabled;
  updateSensorState(sensorEnabled);
  try {
    localStorage.setItem("esp32_sensor_enabled", sensorEnabled ? "true" : "false");
  } catch (e) {}

  if (sensorEnabled) {
    sendCommand("sensor on");
    showToast("Obstacle Safety ENABLED", "success");
    appendLog("Sensor", "Command: sensor on (ARMED)");
  } else {
    sendCommand("sensor off");
    showToast("Obstacle Safety DISARMED", "info");
    appendLog("Sensor", "Command: sensor off (STANDBY)");
  }
}

function updateSensorConfig() {
  const th = parseInt(document.getElementById("sens-dist-slider")?.value || 20, 10);
  const trip = document.getElementById("sens-trip-act")?.value || "sit";
  const clear = document.getElementById("sens-clear-act")?.value || "stand";

  const tripAudEl = document.getElementById("sens-trip-aud");
  const clearAudEl = document.getElementById("sens-clear-aud");
  const atrip = tripAudEl ? tripAudEl.value : "beep";
  const aclear = clearAudEl ? clearAudEl.value : "none";

  try {
    localStorage.setItem("esp32_sens_thresh", th);
    localStorage.setItem("esp32_sens_trip_act", trip);
    localStorage.setItem("esp32_sens_trip_aud", atrip);
    localStorage.setItem("esp32_sens_clear_act", clear);
    localStorage.setItem("esp32_sens_clear_aud", aclear);
  } catch (e) {}

  sendCommand(`sens_thresh ${th}`);
  sendCommand(`sens_actions ${trip} ${clear}`);
  sendCommand(`sens_audio ${atrip} ${aclear}`);
  appendLog("Config", `Sensor set -> Thresh: ${th}cm, Trip: ${trip}/${atrip}, Clear: ${clear}/${aclear}`);
}

function syncSensorToRobot() {
  const th = parseInt(document.getElementById("sens-dist-slider")?.value || 20, 10);
  const trip = document.getElementById("sens-trip-act")?.value || "sit";
  const clear = document.getElementById("sens-clear-act")?.value || "stand";
  const tripAud = document.getElementById("sens-trip-aud")?.value || "beep";
  const clearAud = document.getElementById("sens-clear-aud")?.value || "none";

  sendCommand(`sens_thresh ${th}`);
  sendCommand(`sens_actions ${trip} ${clear}`);
  sendCommand(`sens_audio ${tripAud} ${clearAud}`);

  if (sensorEnabled) {
    sendCommand("sensor on");
  } else {
    sendCommand("sensor off");
  }
}

function startActivePolling() {
  if (telemetryPollTimer) clearInterval(telemetryPollTimer);
  telemetryPollTimer = setInterval(async () => {
    if (!isConnected) return;
    await sendCommand("status");
    if (Date.now() - lastSensorRxMs > 1800 && typeof readSensorCharacteristic === "function") {
      await readSensorCharacteristic();
    }
  }, 1500);
}

function stopTelemetryTimers() {
  if (telemetryPollTimer) {
    clearInterval(telemetryPollTimer);
    telemetryPollTimer = null;
  }
}