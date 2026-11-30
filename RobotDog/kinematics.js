
RobotDog/kinematics.js

let legAngles = { hl: 90, hr: 90, ll: 90, lr: 90 };
let legOffsets = { hl: 0, hr: 0, ll: 0, lr: 11 };

let legNames = {
  hl: "Front Left (HL)",
  hr: "Front Right (HR)",
  ll: "Back Left (LL)",
  lr: "Back Right (LR)"
};

let hardwarePins = {
  srv_ll: 1,
  srv_hr: 2,
  srv_hl: 3,
  srv_lr: 4,
  sens_trig: 5,
  sens_echo: 6,
  aud_bclk: 10,
  aud_lrc: 11,
  aud_din: 12
};

let syncFrontActive = false;
let syncBackActive = false;
let syncAllActive = false;
let isOffsetMode = false;

let pendingLeg = {};
let legThrottleTimer = null;
let lastLocalOffsetChangeMs = 0;

function initLegStorage() {
  try {
    const off = localStorage.getItem("esp32_leg_offsets");
    if (off) legOffsets = Object.assign(legOffsets, JSON.parse(off));
    const ang = localStorage.getItem("esp32_leg_angles");
    if (ang) legAngles = Object.assign(legAngles, JSON.parse(ang));
    const nms = localStorage.getItem("esp32_leg_names");
    if (nms) legNames = Object.assign(legNames, JSON.parse(nms));
    const pins = localStorage.getItem("esp32_hw_pins");
    if (pins) hardwarePins = Object.assign(hardwarePins, JSON.parse(pins));
  } catch (e) {}
  updateAllLegUI();
}

function formatOffsetDisplay(val) {
  const num = parseInt(val, 10) || 0;
  return (num > 0 ? "+" : "") + num;
}

function updateLegOffsetDisplays(k) {
  const num = parseInt(legOffsets[k], 10) || 0;
  legOffsets[k] = num;

  const offEl = document.getElementById(`o${k}-val`);
  if (offEl) offEl.innerText = String(num);

  if (isOffsetMode) {
    const sl = document.getElementById(`${k}-slider`);
    if (sl && parseInt(sl.value, 10) !== num) sl.value = String(num);

    const valEl = document.getElementById(`${k}-val`);
    if (valEl) valEl.innerText = formatOffsetDisplay(num);
  }
}

function updateAllLegUI() {
  ["hl", "hr", "ll", "lr"].forEach(k => {
    const numOffset = parseInt(legOffsets[k], 10) || 0;
    legOffsets[k] = numOffset;

    const offEl = document.getElementById(`o${k}-val`);
    if (offEl) offEl.innerText = String(numOffset);

    const sl = document.getElementById(`${k}-slider`);
    const hdrEl = document.getElementById(`${k}-header`);
    const nudgeMinusBtn = document.getElementById(`${k}-nudge-minus`);
    const nudgePlusBtn = document.getElementById(`${k}-nudge-plus`);
    const displayName = legNames[k] || k.toUpperCase();

    if (isOffsetMode) {
      if (sl) { sl.classList.add("offset-slider"); sl.min = "-45"; sl.max = "45"; sl.value = String(numOffset); }
      if (hdrEl) hdrEl.innerHTML = `${displayName} Trim: <span id="${k}-val" style="color:#f59e0b; font-family:monospace; font-weight:700;">${formatOffsetDisplay(numOffset)}</span>`;
      if (nudgeMinusBtn) nudgeMinusBtn.innerText = "-5 Offset";
      if (nudgePlusBtn) nudgePlusBtn.innerText = "+5 Offset";
    } else {
      if (sl) { sl.classList.remove("offset-slider"); sl.min = "0"; sl.max = "180"; sl.value = String(legAngles[k]); }
      if (hdrEl) hdrEl.innerHTML = `${displayName}: <span id="${k}-val" style="color:#38bdf8; font-family:monospace; font-weight:700;">${legAngles[k]} deg</span>`;
      if (nudgeMinusBtn) nudgeMinusBtn.innerText = "-5 deg";
      if (nudgePlusBtn) nudgePlusBtn.innerText = "+5 deg";
    }
  });
}

function toggleOffsetMode() {
  isOffsetMode = !isOffsetMode;
  const btn = document.getElementById("offset-mode-btn");
  if (btn) {
    if (isOffsetMode) {
      btn.innerText = "Offset Mode: ON (TRIM)";
      btn.style.background = "#f59e0b";
      btn.style.color = "#000000";
      btn.style.borderColor = "#f59e0b";
      showToast("Offset Trim Mode Active", "warn");
    } else {
      btn.innerText = "Offset Mode: OFF";
      btn.style.background = "#1e293b";
      btn.style.color = "#f59e0b";
      btn.style.borderColor = "#f59e0b";
      showToast("Joint Control Mode Active", "info");
    }
  }
  updateAllLegUI();
}

function getSyncedLegs(primaryLeg) {
  if (syncAllActive) return ["hl", "hr", "ll", "lr"];
  if (syncFrontActive && (primaryLeg === "hl" || primaryLeg === "hr")) return ["hl", "hr"];
  if (syncBackActive && (primaryLeg === "ll" || primaryLeg === "lr")) return ["ll", "lr"];
  return [primaryLeg];
}

function scheduleLegCommandFlush() {
  if (legThrottleTimer) return;
  legThrottleTimer = setTimeout(async () => {
    legThrottleTimer = null;
    const cmds = Object.values(pendingLeg);
    pendingLeg = {};
    for (let i = 0; i < cmds.length; i++) {
      await sendCommand(cmds[i]);
      if (i < cmds.length - 1) {
        await new Promise(r => setTimeout(r, 35));
      }
    }
    if (Object.keys(pendingLeg).length > 0) {
      scheduleLegCommandFlush();
    }
  }, 45);
}

function onLegSlider(leg, val) {
  const parsedVal = parseInt(val, 10);
  if (isNaN(parsedVal)) return;

  if (isOffsetMode) {
    lastLocalOffsetChangeMs = Date.now();
    const targetLegs = getSyncedLegs(leg);
    targetLegs.forEach(k => {
      legOffsets[k] = Math.max(-45, Math.min(45, parsedVal));
      updateLegOffsetDisplays(k);
      pendingLeg[`offset_${k}`] = `offset ${k} ${legOffsets[k]}`;
    });
    try { localStorage.setItem("esp32_leg_offsets", JSON.stringify(legOffsets)); } catch (e) {}
  } else {
    if (syncAllActive) {
      ["hl", "hr", "ll", "lr"].forEach(k => {
        legAngles[k] = parsedVal;
        const valEl = document.getElementById(`${k}-val`);
        if (valEl) valEl.innerText = `${parsedVal} deg`;
        const sl = document.getElementById(`${k}-slider`);
        if (sl && sl.value != parsedVal) sl.value = parsedVal;
      });
      pendingLeg = { all: `all ${parsedVal}` };
      try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
    } else if (syncFrontActive && (leg === "hl" || leg === "hr")) {
      ["hl", "hr"].forEach(k => {
        legAngles[k] = parsedVal;
        const valEl = document.getElementById(`${k}-val`);
        if (valEl) valEl.innerText = `${parsedVal} deg`;
        const sl = document.getElementById(`${k}-slider`);
        if (sl && sl.value != parsedVal) sl.value = parsedVal;
      });
      pendingLeg = { hl: `hl ${parsedVal}` };
      try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
    } else if (syncBackActive && (leg === "ll" || leg === "lr")) {
      ["ll", "lr"].forEach(k => {
        legAngles[k] = parsedVal;
        const valEl = document.getElementById(`${k}-val`);
        if (valEl) valEl.innerText = `${parsedVal} deg`;
        const sl = document.getElementById(`${k}-slider`);
        if (sl && sl.value != parsedVal) sl.value = parsedVal;
      });
      pendingLeg = { ll: `ll ${parsedVal}` };
      try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
    } else {
      legAngles[leg] = parsedVal;
      const valEl = document.getElementById(`${leg}-val`);
      if (valEl) valEl.innerText = `${parsedVal} deg`;
      pendingLeg[leg] = `${leg} ${parsedVal}`;
      try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
    }
  }

  scheduleLegCommandFlush();
}

function nudgeLegAngle(leg, delta) {
  if (isOffsetMode) {
    adjustOffset(leg, delta);
    return;
  }

  if (syncAllActive) {
    let next = (parseInt(legAngles["hl"], 10) || 90) + delta;
    if (next < 0) next = 0;
    if (next > 180) next = 180;
    ["hl", "hr", "ll", "lr"].forEach(k => {
      legAngles[k] = next;
      const sl = document.getElementById(`${k}-slider`); if (sl) sl.value = String(next);
      const valEl = document.getElementById(`${k}-val`); if (valEl) valEl.innerText = `${next} deg`;
    });
    pendingLeg = { all: `all ${next}` };
    try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
    scheduleLegCommandFlush();
    return;
  }

  const targetLegs = getSyncedLegs(leg);
  targetLegs.forEach(k => {
    let next = (parseInt(legAngles[k], 10) || 90) + delta;
    if (next < 0) next = 0;
    if (next > 180) next = 180;
    legAngles[k] = next;
    const sl = document.getElementById(`${k}-slider`); if (sl) sl.value = String(next);
    const valEl = document.getElementById(`${k}-val`); if (valEl) valEl.innerText = `${next} deg`;
    pendingLeg[k] = `${k} ${next}`;
  });
  try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
  scheduleLegCommandFlush();
}

function adjustOffset(leg, delta) {
  lastLocalOffsetChangeMs = Date.now();
  const targetLegs = getSyncedLegs(leg);

  targetLegs.forEach(k => {
    let next = (parseInt(legOffsets[k], 10) || 0) + delta;
    if (next < -45) next = -45;
    if (next > 45) next = 45;
    legOffsets[k] = next;
    updateLegOffsetDisplays(k);
    pendingLeg[`offset_${k}`] = `offset ${k} ${next}`;
    appendLog("Trim", `${k.toUpperCase()} Offset -> ${next}`);
  });

  try { localStorage.setItem("esp32_leg_offsets", JSON.stringify(legOffsets)); } catch (e) {}
  scheduleLegCommandFlush();
}

async function saveCalibrationOffsets() {
  const btn = document.getElementById("save-cal-btn");
  const txt = document.getElementById("save-cal-text");
  if (txt) txt.innerText = "Saving to Flash...";
  if (btn) btn.style.background = "#0284c7";

  lastLocalOffsetChangeMs = Date.now();
  ["hl","hr","ll","lr"].forEach(k => { legAngles[k] = 90; });
  try {
    localStorage.setItem("esp32_leg_offsets", JSON.stringify(legOffsets));
    localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles));
  } catch (e) {}

  const cmd = `cal_set offsets ${legOffsets.ll} ${legOffsets.hr} ${legOffsets.hl} ${legOffsets.lr}`;
  await sendCommand(cmd);
  await new Promise(r => setTimeout(r, 40));
  await sendCommand("stand");

  if (isOffsetMode) toggleOffsetMode();
  else updateAllLegUI();

  appendLog("Calibration", `Offsets Saved: LL=${legOffsets.ll}, HR=${legOffsets.hr}, HL=${legOffsets.hl}, LR=${legOffsets.lr}`);
  showToast("Offsets saved to Flash (NVS)! Reset to 90 deg Stand", "success");

  if (txt) txt.innerText = "Saved to Flash (NVS)";
  if (btn) btn.style.background = "#059669";
  setTimeout(() => {
    if (txt) txt.innerText = "Save Calibration to Flash (NVS)";
    if (btn) btn.style.background = "#10b981";
  }, 1600);
}

function resetToStandPose() {
  ["hl","hr","ll","lr"].forEach(k => { legAngles[k] = 90; });
  try { localStorage.setItem("esp32_leg_angles", JSON.stringify(legAngles)); } catch (e) {}
  if (isOffsetMode) {
    isOffsetMode = false;
    const btn = document.getElementById("offset-mode-btn");
    if (btn) { btn.innerText = "Offset Mode: OFF"; btn.style.background = "#1e293b"; btn.style.color = "#f59e0b"; }
  }
  updateAllLegUI();
  sendCommand("stand");
  showToast("Aligned to 90 deg Stand Pose", "info");
  appendLog("Action", "Set joints to 90 deg Stand Pose");
}

function requestCalibrationSync() {
  lastLocalOffsetChangeMs = 0;
  sendCommand("cal_get");
  sendCommand("status");
  sendCommand("gethw");
  showToast("Syncing offsets and hardware from ESP32...", "info");
  appendLog("Sync", "Requested calibration offsets and hardware config.");
}

function toggleSyncFront() {
  syncFrontActive = !syncFrontActive;
  if (syncFrontActive && syncAllActive) syncAllActive = false;
  sendCommand(syncFrontActive ? "sync_front on" : "sync_front off");
  updateSyncUI();
  appendLog("Sync", `Front Legs Sync: ${syncFrontActive ? "ENABLED" : "DISABLED"}`);
}

function toggleSyncBack() {
  syncBackActive = !syncBackActive;
  if (syncBackActive && syncAllActive) syncAllActive = false;
  sendCommand(syncBackActive ? "sync_back on" : "sync_back off");
  updateSyncUI();
  appendLog("Sync", `Back Legs Sync: ${syncBackActive ? "ENABLED" : "DISABLED"}`);
}

function toggleSyncAll() {
  syncAllActive = !syncAllActive;
  syncFrontActive = syncAllActive;
  syncBackActive = syncAllActive;
  sendCommand(syncAllActive ? "sync_all on" : "sync_all off");
  updateSyncUI();
  appendLog("Sync", `All 4 Legs Sync: ${syncAllActive ? "ENABLED" : "DISABLED"}`);
}

function updateSyncUI() {
  const btnF = document.getElementById("sync-front-btn");
  const btnB = document.getElementById("sync-back-btn");
  const btnA = document.getElementById("sync-all-btn");
  const ind = document.getElementById("sync-status-indicator");

  if (syncFrontActive) btnF.classList.add("active"); else btnF.classList.remove("active");
  if (syncBackActive) btnB.classList.add("active"); else btnB.classList.remove("active");
  if (syncAllActive) btnA.classList.add("active"); else btnA.classList.remove("active");

  if (syncAllActive) { ind.innerText = "All 4 Synced (Staggered)"; ind.style.color = "#38bdf8"; }
  else if (syncFrontActive && syncBackActive) { ind.innerText = "Front & Back Synced"; ind.style.color = "#38bdf8"; }
  else if (syncFrontActive) { ind.innerText = "Front Synced"; ind.style.color = "#a855f7"; }
  else if (syncBackActive) { ind.innerText = "Back Synced"; ind.style.color = "#a855f7"; }
  else { ind.innerText = "Independent"; ind.style.color = "rgba(255,255,255,0.5)"; }
}

function applyReceivedAngles(hl, hr, ll, lr) {
  legAngles.hl = hl; legAngles.hr = hr; legAngles.ll = ll; legAngles.lr = lr;
  ["hl", "hr", "ll", "lr"].forEach(k => {
    if (document.activeElement !== document.getElementById(`${k}-slider`)) {
      const sl = document.getElementById(`${k}-slider`); if (sl) sl.value = legAngles[k];
      const lbl = document.getElementById(`${k}-val`); if (lbl) lbl.innerText = `${legAngles[k]} deg`;
    }
  });
}

function applyReceivedOffsets(text) {
  if (Date.now() - lastLocalOffsetChangeMs < 3000) {
    return;
  }

  const moHL = text.match(/ohl=(-?\d+)/);
  const moHR = text.match(/ohr=(-?\d+)/);
  const moLL = text.match(/oll=(-?\d+)/);
  const moLR = text.match(/olr=(-?\d+)/);
  if (moHL) { legOffsets.hl = parseInt(moHL[1], 10); updateLegOffsetDisplays("hl"); }
  if (moHR) { legOffsets.hr = parseInt(moHR[1], 10); updateLegOffsetDisplays("hr"); }
  if (moLL) { legOffsets.ll = parseInt(moLL[1], 10); updateLegOffsetDisplays("ll"); }
  if (moLR) { legOffsets.lr = parseInt(moLR[1], 10); updateLegOffsetDisplays("lr"); }
}

function applyReceivedHardwarePins(text) {
  const srvM = text.match(/srv=(\d+),(\d+),(\d+),(\d+)/);
  if (srvM) {
    hardwarePins.srv_ll = parseInt(srvM[1], 10);
    hardwarePins.srv_hr = parseInt(srvM[2], 10);
    hardwarePins.srv_hl = parseInt(srvM[3], 10);
    hardwarePins.srv_lr = parseInt(srvM[4], 10);
  }
  const sensM = text.match(/sens=(\d+),(\d+)/);
  if (sensM) {
    hardwarePins.sens_trig = parseInt(sensM[1], 10);
    hardwarePins.sens_echo = parseInt(sensM[2], 10);
  }
  const audM = text.match(/aud=(\d+),(\d+),(\d+)/);
  if (audM) {
    hardwarePins.aud_bclk = parseInt(audM[1], 10);
    hardwarePins.aud_lrc  = parseInt(audM[2], 10);
    hardwarePins.aud_din  = parseInt(audM[3], 10);
  }
  try { localStorage.setItem("esp32_hw_pins", JSON.stringify(hardwarePins)); } catch (e) {}
  populateHardwareModalInputs();
}

function applyReceivedHardwareNames(text) {
  const mHl = text.match(/hl=([^;]+)/);
  const mHr = text.match(/hr=([^;]+)/);
  const mLl = text.match(/ll=([^;]+)/);
  const mLr = text.match(/lr=([^;\n\r]+)/);
  if (mHl && mHl[1].trim()) legNames.hl = mHl[1].trim();
  if (mHr && mHr[1].trim()) legNames.hr = mHr[1].trim();
  if (mLl && mLl[1].trim()) legNames.ll = mLl[1].trim();
  if (mLr && mLr[1].trim()) legNames.lr = mLr[1].trim();
  try { localStorage.setItem("esp32_leg_names", JSON.stringify(legNames)); } catch (e) {}
  updateAllLegUI();
  populateHardwareModalInputs();
}

function openHardwareModal() {
  populateHardwareModalInputs();
  const m = document.getElementById("hw-config-modal");
  if (m) m.style.display = "flex";
}

function closeHardwareModal() {
  const m = document.getElementById("hw-config-modal");
  if (m) m.style.display = "none";
}

function populateHardwareModalInputs() {
  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
  setVal("modal-name-hl", legNames.hl);
  setVal("modal-name-hr", legNames.hr);
  setVal("modal-name-ll", legNames.ll);
  setVal("modal-name-lr", legNames.lr);

  setVal("modal-pin-ll", hardwarePins.srv_ll);
  setVal("modal-pin-hr", hardwarePins.srv_hr);
  setVal("modal-pin-hl", hardwarePins.srv_hl);
  setVal("modal-pin-lr", hardwarePins.srv_lr);

  setVal("modal-pin-trig", hardwarePins.sens_trig);
  setVal("modal-pin-echo", hardwarePins.sens_echo);

  setVal("modal-pin-bclk", hardwarePins.aud_bclk);
  setVal("modal-pin-lrc",  hardwarePins.aud_lrc);
  setVal("modal-pin-din",  hardwarePins.aud_din);
}

async function saveAllHardwareConfig() {
  const getNum = (id, def) => { const v = parseInt(document.getElementById(id)?.value, 10); return isNaN(v) ? def : v; };
  const getStr = (id, def) => { const v = document.getElementById(id)?.value.trim(); return v || def; };

  legNames.hl = getStr("modal-name-hl", "Front Left (HL)");
  legNames.hr = getStr("modal-name-hr", "Front Right (HR)");
  legNames.ll = getStr("modal-name-ll", "Back Left (LL)");
  legNames.lr = getStr("modal-name-lr", "Back Right (LR)");

  hardwarePins.srv_ll = getNum("modal-pin-ll", 1);
  hardwarePins.srv_hr = getNum("modal-pin-hr", 2);
  hardwarePins.srv_hl = getNum("modal-pin-hl", 3);
  hardwarePins.srv_lr = getNum("modal-pin-lr", 4);

  hardwarePins.sens_trig = getNum("modal-pin-trig", 5);
  hardwarePins.sens_echo = getNum("modal-pin-echo", 6);

  hardwarePins.aud_bclk = getNum("modal-pin-bclk", 10);
  hardwarePins.aud_lrc  = getNum("modal-pin-lrc", 11);
  hardwarePins.aud_din  = getNum("modal-pin-din", 12);

  try {
    localStorage.setItem("esp32_leg_names", JSON.stringify(legNames));
    localStorage.setItem("esp32_hw_pins", JSON.stringify(hardwarePins));
  } catch (e) {}

  updateAllLegUI();

  await sendCommand(`setnames ${legNames.hl.replace(/\s+/g, "_")} ${legNames.hr.replace(/\s+/g, "_")} ${legNames.ll.replace(/\s+/g, "_")} ${legNames.lr.replace(/\s+/g, "_")}`);
  await new Promise(r => setTimeout(r, 25));
  await sendCommand(`setpins leg ${hardwarePins.srv_ll} ${hardwarePins.srv_hr} ${hardwarePins.srv_hl} ${hardwarePins.srv_lr}`);
  await new Promise(r => setTimeout(r, 25));
  await sendCommand(`setpins sens ${hardwarePins.sens_trig} ${hardwarePins.sens_echo}`);
  await new Promise(r => setTimeout(r, 25));
  await sendCommand(`setpins aud ${hardwarePins.aud_bclk} ${hardwarePins.aud_lrc} ${hardwarePins.aud_din}`);

  showToast("Hardware Pins & Names Saved!", "success");
  appendLog("Config", `GPIOs updated: Legs(${hardwarePins.srv_ll},${hardwarePins.srv_hr},${hardwarePins.srv_hl},${hardwarePins.srv_lr}) Sens(${hardwarePins.sens_trig},${hardwarePins.sens_echo}) Aud(${hardwarePins.aud_bclk},${hardwarePins.aud_lrc},${hardwarePins.aud_din})`);
  closeHardwareModal();
}

async function resetHardwareDefaults() {
  legNames = {
    hl: "Front Left (HL)",
    hr: "Front Right (HR)",
    ll: "Back Left (LL)",
    lr: "Back Right (LR)"
  };
  hardwarePins = {
    srv_ll: 1, srv_hr: 2, srv_hl: 3, srv_lr: 4,
    sens_trig: 5, sens_echo: 6,
    aud_bclk: 10, aud_lrc: 11, aud_din: 12
  };
  try {
    localStorage.setItem("esp32_leg_names", JSON.stringify(legNames));
    localStorage.setItem("esp32_hw_pins", JSON.stringify(hardwarePins));
  } catch (e) {}
  populateHardwareModalInputs();
  updateAllLegUI();
  await sendCommand("setpins leg 1 2 3 4");
  await new Promise(r => setTimeout(r, 25));
  await sendCommand("setpins sens 5 6");
  await new Promise(r => setTimeout(r, 25));
  await sendCommand("setpins aud 10 11 12");
  showToast("Restored GPIO Pin Defaults", "info");
}
