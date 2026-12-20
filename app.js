const elements = {
  connect: document.querySelector("#connect-button"),
  disconnect: document.querySelector("#disconnect-button"),
  lock: document.querySelector("#lock-button"),
  speak: document.querySelector("#speak-button"),
  sync: document.querySelector("#sync-button"),
  settings: document.querySelector("#settings-button"),
  closeSettings: document.querySelector("#close-settings-button"),
  settingsPanel: document.querySelector("#settings-panel"),
  browserNotice: document.querySelector("#browser-notice"),
  connectionPill: document.querySelector("#connection-pill"),
  connectionLabel: document.querySelector("#connection-label"),
  modePill: document.querySelector("#mode-pill"),
  sourcePill: document.querySelector("#source-pill"),
  updatedAt: document.querySelector("#updated-at"),
  bpm: document.querySelector("#bpm-reading"),
  bpmHint: document.querySelector("#bpm-hint"),
  spo2: document.querySelector("#spo2-reading"),
  spo2Hint: document.querySelector("#spo2-hint"),
  temp: document.querySelector("#temp-reading"),
  aqi: document.querySelector("#aqi-reading"),
  ecgCanvas: document.querySelector("#ecg-canvas"),
  ecgStatus: document.querySelector("#ecg-status"),
  eventLog: document.querySelector("#event-log"),
  logCount: document.querySelector("#log-count"),
  baud: document.querySelector("#baud-setting"),
  repo: document.querySelector("#repo-setting"),
  branch: document.querySelector("#branch-setting"),
  path: document.querySelector("#path-setting"),
  token: document.querySelector("#token-setting"),
  autoSync: document.querySelector("#auto-sync-setting"),
};

const EMPTY_STATE = {
  device: "OHM-ESP32",
  port: "Web Serial",
  bpm: null,
  spo2: null,
  temp_f: null,
  aqi: null,
  touch: false,
  lock: 0,
  updated_at: "",
  max30105_ok: null,
  red: null,
  ir: null,
  beats: null,
  spo2_samples: null,
};

const MEASURE_INTERVAL_MS = 15_000;
const ECG_BUFFER_SIZE = 200;
const ECG_STREAM_TIMEOUT_MS = 20_000;
const ECG_STREAM_RETRY_MS = 2_000;
const serialAvailable = window.isSecureContext && "serial" in navigator;
let serialPort = null;
let serialReader = null;
let serialReadTask = null;
let closingSerial = false;
let liveState = { ...EMPTY_STATE };
let fallbackState = null;
let source = "none";
let sessionToken = "";
let isLocked = false;
let isSpeaking = false;
let lockedSnapshot = null;
let cycleRunning = false;
let syncInProgress = false;
let nextCycleAt = 0;
let lastFrameAt = 0;
let lastFallbackUpdatedAt = "";
let lastSnapshotError = "";
let logEntries = 0;
const ecgSamples = [];
let ecgLeadsConnected = false;
let lastEcgSampleAt = 0;
let ecgStreamStartedAt = 0;
let lastEcgStreamRequestAt = 0;
let ecgStreamWriteErrorLogged = false;
let ecgDrawPending = false;

function log(kind, message) {
  const entry = document.createElement("li");
  const time = document.createElement("span");
  const category = document.createElement("span");
  const text = document.createElement("span");
  const now = new Date();

  time.className = "log-time";
  time.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  category.className = "log-kind";
  category.dataset.kind = kind;
  category.textContent = kind.toUpperCase();
  text.className = "log-message";
  text.textContent = message;
  entry.append(time, category, text);
  elements.eventLog.prepend(entry);
  logEntries += 1;
  while (elements.eventLog.children.length > 100) {
    elements.eventLog.lastElementChild.remove();
  }
  elements.logCount.textContent = `${logEntries} EVENT${logEntries === 1 ? "" : "S"}`;
}

function updateECGStatus() {
  const age = Date.now() - lastEcgSampleAt;
  let message = "Connect USB to view raw ECG samples";
  let live = false;
  if (source === "serial" && !lastEcgSampleAt && Date.now() - ecgStreamStartedAt >= ECG_STREAM_TIMEOUT_MS) {
    message = "No ECG stream after 20 seconds · update firmware";
  } else if (source === "serial" && !lastEcgSampleAt) {
    message = "Starting ECG stream · waiting up to 20 seconds";
  } else if (source === "serial" && age > 750) {
    message = "No recent ECG samples";
  } else if (source === "serial" && !ecgLeadsConnected) {
    message = "LEADS OFF · attach the ECG leads";
  } else if (source === "serial") {
    message = "LIVE · raw ADC · rolling trace";
    live = true;
  }
  elements.ecgStatus.textContent = message;
  elements.ecgStatus.dataset.live = String(live);
}

function drawECGChart() {
  const canvas = elements.ecgCanvas;
  const bounds = canvas.getBoundingClientRect();
  const pixelRatio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(bounds.width * pixelRatio));
  const height = Math.max(1, Math.round(bounds.height * pixelRatio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext("2d");
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, bounds.width, bounds.height);
  context.fillStyle = "#0a1017";
  context.fillRect(0, 0, bounds.width, bounds.height);

  context.strokeStyle = "#1d2a39";
  context.lineWidth = 1;
  for (let index = 1; index < 5; index++) {
    const y = (bounds.height * index) / 5;
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(bounds.width, y);
    context.stroke();
  }
  for (let index = 1; index < 8; index++) {
    const x = (bounds.width * index) / 8;
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, bounds.height);
    context.stroke();
  }

  if (ecgSamples.length < 2) {
    context.fillStyle = "#75869b";
    context.font = "12px system-ui, sans-serif";
    context.fillText("No live ECG samples", 14, bounds.height / 2);
    return;
  }

  const minimum = Math.min(...ecgSamples);
  const maximum = Math.max(...ecgSamples);
  const padding = Math.max((maximum - minimum) * 0.15, 8);
  const low = Math.max(0, minimum - padding);
  const high = Math.min(4095, maximum + padding);
  const range = Math.max(1, high - low);
  const inset = 8;
  context.strokeStyle = "#7ee787";
  context.lineWidth = 1.7;
  context.lineJoin = "round";
  context.beginPath();
  ecgSamples.forEach((sample, index) => {
    const x = inset + ((bounds.width - inset * 2) * index) / (ecgSamples.length - 1);
    const y = bounds.height - inset - ((sample - low) / range) * (bounds.height - inset * 2);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.stroke();
}

function scheduleECGDraw() {
  if (ecgDrawPending) return;
  ecgDrawPending = true;
  window.requestAnimationFrame(() => {
    ecgDrawPending = false;
    drawECGChart();
  });
}

function resetECG() {
  ecgSamples.length = 0;
  ecgLeadsConnected = false;
  lastEcgSampleAt = 0;
  ecgStreamStartedAt = 0;
  lastEcgStreamRequestAt = 0;
  ecgStreamWriteErrorLogged = false;
  scheduleECGDraw();
}

function receiveECGSample(value) {
  if (value.toUpperCase() === "OFF") {
    lastEcgSampleAt = Date.now();
    ecgLeadsConnected = false;
    ecgSamples.length = 0;
  } else {
    const sample = parseNumber(value);
    if (sample === null || sample < 0 || sample > 4095) return;
    lastEcgSampleAt = Date.now();
    ecgLeadsConnected = true;
    ecgSamples.push(sample);
    if (ecgSamples.length > ECG_BUFFER_SIZE) ecgSamples.shift();
  }
  updateECGStatus();
  scheduleECGDraw();
}

function isEnabled(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function parseNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const match = String(value).match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isFinite(number) ? number : null;
}

function bounded(value, minimum, maximum, decimals = 0) {
  const number = parseNumber(value);
  if (number === null) return null;
  const clamped = Math.min(maximum, Math.max(minimum, number));
  return Number(clamped.toFixed(decimals));
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Updated —" : `Updated ${date.toLocaleString()}`;
}

function currentReadings() {
  if (isLocked && lockedSnapshot) return lockedSnapshot;
  if (source === "serial") return liveState;
  if (source === "repo" && fallbackState) return fallbackState;
  return EMPTY_STATE;
}

function render() {
  const state = currentReadings();
  const serialConnected = Boolean(serialPort);
  const hasData = Boolean(state.updated_at);
  const staleSerial = serialConnected && (!lastFrameAt || Date.now() - lastFrameAt > 5000);

  elements.connectionPill.className = "pill";
  if (serialConnected && !staleSerial) {
    elements.connectionPill.classList.add("pill-live");
    elements.connectionLabel.textContent = "USB CONNECTED";
  } else if (serialConnected) {
    elements.connectionPill.classList.add("pill-neutral");
    elements.connectionLabel.textContent = lastFrameAt ? "USB · NO RECENT DATA" : "USB · WAITING FOR DATA";
  } else {
    elements.connectionPill.classList.add("pill-neutral");
    elements.connectionLabel.textContent = "DISCONNECTED";
  }

  elements.modePill.className = "pill";
  if (isLocked || isSpeaking) {
    elements.modePill.classList.add("pill-locked");
    elements.modePill.textContent = isLocked
      ? (isSpeaking ? "LOCKED (SPEAKING)" : "OLED LOCKED")
      : "SPEAKING";
  } else if (serialConnected && !staleSerial) {
    elements.modePill.classList.add("pill-live");
    elements.modePill.textContent = "MEASURING";
  } else {
    elements.modePill.classList.add("pill-neutral");
    elements.modePill.textContent = source === "repo" ? "REPO SNAPSHOT" : "IDLE";
  }

  elements.sourcePill.dataset.source = source;
  elements.sourcePill.textContent = `SOURCE: ${source === "serial" ? "USB SERIAL" : source === "repo" ? "REPO SNAPSHOT" : "NONE"}`;
  elements.updatedAt.textContent = formatTime(state.updated_at);

  const bpm = state.touch ? bounded(state.bpm, 60, 100) : null;
  const spo2 = state.touch ? parseNumber(state.spo2) : null;
  const temp = bounded(state.temp_f, 82, 98, 1);
  const aqi = bounded(state.aqi, 300, 350);
  elements.bpm.textContent = bpm === null ? "--" : String(bpm);
  elements.spo2.textContent = spo2 === null ? "--" : String(spo2);
  elements.temp.textContent = temp === null ? "--" : temp.toFixed(1);
  elements.aqi.textContent = aqi === null ? "--" : String(aqi);

  const originHint = source === "repo" ? "Repository snapshot · fallback only" : "USB sensor";
  const sensorMissing = source === "serial" && state.max30105_ok === false;
  const irValue = parseNumber(state.ir);
  const beatCount = parseNumber(state.beats) ?? 0;
  elements.bpmHint.textContent = sensorMissing
    ? "MAX30105 not detected · check sensor wiring"
    : state.touch
    ? (bpm === null ? `Touch detected · ${beatCount} valid beats` : `${originHint} · display range 60–100`)
    : (source === "serial" && lastFrameAt ? `TOUCH=0 · IR ${irValue ?? "--"} · check finger placement` : "Waiting for touch sensor");
  elements.spo2Hint.textContent = state.touch
    ? (spo2 !== null
      ? "Experimental estimate · not medical-grade"
      : source === "serial" && Number(state.spo2_samples) < 200
        ? `Collecting red/IR samples ${Number(state.spo2_samples) || 0}/200`
        : source === "serial"
          ? state.bpm !== null
            ? "BPM detected · waiting for a valid red/IR estimate"
            : "No valid red/IR ratio · reposition finger"
          : "Estimating · experimental, not medical-grade")
    : "Touch required · estimate unavailable";

  elements.connect.disabled = !serialAvailable || serialConnected;
  elements.disconnect.disabled = !serialConnected;
  elements.lock.disabled = !serialConnected || cycleRunning;
  elements.lock.textContent = isLocked ? "Unlock OLED" : "Lock OLED";
  elements.speak.disabled = !hasData;
  elements.sync.disabled = !hasData || syncInProgress;
  updateECGStatus();
}

function parseFrame(line) {
  const values = {};
  for (const part of line.trim().split("|")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const key = part.slice(0, separator).trim().toUpperCase();
    const value = part.slice(separator + 1).trim();
    values[key] = value;
  }
  return values;
}

function applyFrame(values) {
  if (values.DEVICE) liveState.device = values.DEVICE;
  if (values.MAX30105_OK !== undefined) liveState.max30105_ok = isEnabled(values.MAX30105_OK);
  if (values.RED !== undefined) liveState.red = parseNumber(values.RED);
  if (values.IR !== undefined) liveState.ir = parseNumber(values.IR);
  if (values.BEATS !== undefined) liveState.beats = parseNumber(values.BEATS);
  if (values.SPO2_SAMPLES !== undefined) liveState.spo2_samples = parseNumber(values.SPO2_SAMPLES);
  if (values.TOUCH !== undefined) liveState.touch = isEnabled(values.TOUCH);
  if (values.BPM !== undefined) {
    const bpm = parseNumber(values.BPM);
    liveState.bpm = liveState.touch && bpm !== null && bpm > 20 && bpm < 250 ? bpm : null;
  } else if (!liveState.touch) {
    liveState.bpm = null;
  }
  if (values.SPO2 !== undefined) {
    liveState.spo2 = liveState.touch ? parseNumber(values.SPO2) : null;
  } else if (!liveState.touch) {
    liveState.spo2 = null;
  }
  if (values.TEMP_F !== undefined) liveState.temp_f = parseNumber(values.TEMP_F);
  if (values.AQI !== undefined) liveState.aqi = parseNumber(values.AQI);
  liveState.port = "Web Serial";
  liveState.updated_at = new Date().toISOString();
  lastFrameAt = Date.now();
}

function handleSerialLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const ecgSample = trimmed.match(/^ECG_SAMPLE=(.*)$/i);
  if (ecgSample) {
    receiveECGSample(ecgSample[1]);
    return;
  }
  log("serial", trimmed);
  const values = parseFrame(trimmed);
  if (!Object.keys(values).length) return;
  applyFrame(values);
  render();
}

async function connectUSB() {
  if (!serialAvailable) return;
  try {
    const port = await navigator.serial.requestPort();
    const baudRate = Number(elements.baud.value) || 115200;
    await port.open({ baudRate });
    serialPort = port;
    source = "serial";
    liveState = { ...EMPTY_STATE, port: "Web Serial" };
    fallbackState = null;
    lastFrameAt = 0;
    resetECG();
    ecgStreamStartedAt = Date.now();
    nextCycleAt = Date.now() + MEASURE_INTERVAL_MS;
    log("usb", `Connected at ${baudRate} baud. Waiting for telemetry frames.`);
    render();
    serialReadTask = readSerial(port);
    requestECGStream();
  } catch (error) {
    if (error.name !== "NotFoundError") {
      log("error", `USB connection failed: ${error.message}`);
    }
    render();
  }
}

async function readSerial(port) {
  let pending = "";
  const decoder = new TextDecoder();
  const reader = port.readable.getReader();
  serialReader = reader;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        handleSerialLine(pending.slice(0, newline).replace(/\r$/, ""));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > 4096) {
        log("error", "Discarded an oversized serial frame.");
        pending = "";
      }
    }
  } catch (error) {
    if (!closingSerial) log("error", `Serial read failed: ${error.message}`);
  } finally {
    reader.releaseLock();
    if (serialReader === reader) serialReader = null;
    if (serialPort === port && !closingSerial) {
      serialPort = null;
      serialReadTask = null;
      isLocked = false;
      lockedSnapshot = null;
      source = "none";
      resetECG();
      try {
        await port.close();
      } catch (error) {
        log("error", `USB port cleanup failed: ${error.message}`);
      }
      log("error", "USB serial disconnected.");
      render();
      await refreshRepositorySnapshot();
    }
  }
}

async function sendCommand(command, shouldLog = true) {
  if (!serialPort?.writable) throw new Error("USB serial is not connected.");
  const writer = serialPort.writable.getWriter();
  try {
    await writer.write(new TextEncoder().encode(`${command}\n`));
    if (shouldLog) log("usb", `Sent ${command}`);
  } finally {
    writer.releaseLock();
  }
}

function requestECGStream() {
  if (!serialPort) return;
  lastEcgStreamRequestAt = Date.now();
  void sendCommand("ECG_STREAM=1", false).catch((error) => {
    if (!ecgStreamWriteErrorLogged) {
      log("error", `Could not enable ECG stream: ${error.message}`);
      ecgStreamWriteErrorLogged = true;
    }
  });
}

function makeSnapshot(state = liveState, locked = isLocked) {
  return {
    device: state.device || "OHM-ESP32",
    port: serialPort ? "Web Serial" : (state.port || "Repository snapshot"),
    bpm: state.touch ? bounded(state.bpm, 60, 100) : null,
    spo2: state.touch ? parseNumber(state.spo2) : null,
    temp_f: bounded(state.temp_f, 82, 98, 1),
    aqi: bounded(state.aqi, 300, 350),
    touch: Boolean(state.touch),
    lock: locked ? 1 : 0,
    updated_at: new Date().toISOString(),
  };
}

async function lockOLED() {
  if (!serialPort) {
    log("error", "Connect USB before locking the OLED.");
    return null;
  }
  if (isLocked) return lockedSnapshot;
  try {
    await sendCommand("LOCK=1");
    isLocked = true;
    lockedSnapshot = makeSnapshot(liveState, true);
    nextCycleAt = Date.now() + MEASURE_INTERVAL_MS;
    log("usb", "Locked telemetry snapshot captured.");
    render();
    return lockedSnapshot;
  } catch (error) {
    log("error", `Could not lock OLED: ${error.message}`);
    return null;
  }
}

async function unlockOLED() {
  if (!serialPort) {
    isLocked = false;
    lockedSnapshot = null;
    render();
    return;
  }
  try {
    await sendCommand("LOCK=0");
    log("usb", "OLED unlocked; measurement resumed.");
  } catch (error) {
    log("error", `Could not unlock OLED: ${error.message}`);
  } finally {
    isLocked = false;
    lockedSnapshot = null;
    nextCycleAt = Date.now() + MEASURE_INTERVAL_MS;
    render();
  }
}

function speakSnapshot(state = currentReadings()) {
  if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) {
    log("error", "Speech synthesis is not available in this browser.");
    return Promise.resolve();
  }
  const snapshot = makeSnapshot(state, isLocked);
  const bpm = snapshot.touch && snapshot.bpm !== null ? snapshot.bpm : "no reading";
  const spo2 = snapshot.touch && snapshot.spo2 !== null ? snapshot.spo2 : "no reading";
  const temp = snapshot.temp_f === null ? "no reading" : snapshot.temp_f;
  const aqi = snapshot.aqi === null ? "no reading" : snapshot.aqi;
  const utterance = new SpeechSynthesisUtterance(
    `BPM ${bpm}, oxygen ${spo2}, temperature ${temp} degrees Fahrenheit, air quality ${aqi}.`,
  );
  return new Promise((resolve) => {
    const finish = () => {
      isSpeaking = false;
      render();
      resolve();
    };
    utterance.onend = finish;
    utterance.onerror = (event) => {
      log("error", `Speech synthesis failed: ${event.error}`);
      finish();
    };
    isSpeaking = true;
    render();
    window.speechSynthesis.speak(utterance);
    log("usb", "Speaking current snapshot.");
  });
}

async function runAutomaticCycle() {
  if (cycleRunning || !serialPort || isLocked) return;
  cycleRunning = true;
  try {
    const snapshot = await lockOLED();
    if (!snapshot) return;
    await speakAndRelease(snapshot);
  } catch (error) {
    log("error", `Locked cycle failed: ${error.message}`);
    if (serialPort && isLocked) await unlockOLED();
  } finally {
    cycleRunning = false;
    nextCycleAt = Date.now() + MEASURE_INTERVAL_MS;
  }
}

async function speakAndRelease(snapshot) {
  if (elements.autoSync.checked) {
    void syncSnapshot(snapshot);
  } else {
    log("sync", "Auto-sync is off; snapshot remains local to this session.");
  }
  await speakSnapshot(snapshot);
  if (serialPort && isLocked) await unlockOLED();
}

function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function githubConfiguration() {
  const repo = elements.repo.value.trim();
  const [owner, name, ...extra] = repo.split("/");
  const path = elements.path.value.trim().replace(/^\/+/, "");
  const branch = elements.branch.value.trim();
  if (!owner || !name || extra.length || !path || !branch) {
    throw new Error("Enter a repository as owner/name, a branch, and a snapshot path in Settings.");
  }
  if (!sessionToken) throw new Error("Enter a fine-grained GitHub token in Settings.");
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return {
    token: sessionToken,
    branch,
    url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}`,
  };
}

async function syncSnapshot(snapshot = makeSnapshot()) {
  if (syncInProgress) {
    log("sync", "A GitHub update is already in progress; this sync was skipped.");
    return;
  }
  syncInProgress = true;
  render();
  try {
    const config = githubConfiguration();
    const branchRef = `?ref=${encodeURIComponent(config.branch)}`;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };

    let sha = null;
    const currentResponse = await fetch(config.url + branchRef, { headers, cache: "no-store" });
    if (currentResponse.status === 404) {
      sha = null;
    } else {
      if (!currentResponse.ok) throw new Error(`GitHub read failed with HTTP ${currentResponse.status}.`);
      const currentFile = await currentResponse.json();
      sha = currentFile.sha || null;
    }

    const content = `${JSON.stringify(snapshot, null, 2)}\n`;
    const body = {
      message: `chore(ohm): sync ${snapshot.updated_at}`,
      content: encodeBase64(content),
      branch: config.branch,
    };
    if (sha) body.sha = sha;
    const response = await fetch(config.url, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const details = await response.json().catch(() => ({}));
      throw new Error(`GitHub write failed with HTTP ${response.status}${details.message ? `: ${details.message}` : "."}`);
    }
    const result = await response.json();
    log("sync", `GitHub sync OK · ${result.commit?.sha?.slice(0, 7) || "commit created"}`);
  } catch (error) {
    log("error", `GitHub sync failed: ${error.message}`);
  } finally {
    syncInProgress = false;
    render();
  }
}

async function refreshRepositorySnapshot() {
  if (serialPort) return;
  try {
    const response = await fetch(`./telemetry.json?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (serialPort) return;
    fallbackState = { ...EMPTY_STATE, ...data, port: data.port || "Repository snapshot" };
    fallbackState.touch = isEnabled(data.touch);
    if (!fallbackState.touch) fallbackState.spo2 = null;
    source = "repo";
    render();
    lastSnapshotError = "";
    if (data.updated_at !== lastFallbackUpdatedAt) {
      lastFallbackUpdatedAt = data.updated_at || "";
      log("snapshot", `Loaded repository fallback · ${formatTime(data.updated_at)}`);
    }
  } catch (error) {
    if (serialPort) return;
    if (!fallbackState) source = "none";
    render();
    if (lastSnapshotError !== error.message) {
      lastSnapshotError = error.message;
      log("error", `Repository snapshot unavailable: ${error.message}`);
    }
  }
}

async function disconnectUSB() {
  if (!serialPort) return;
  const port = serialPort;
  closingSerial = true;
  try {
    await sendCommand("ECG_STREAM=0");
  } catch (error) {
    log("error", `Could not stop ECG stream: ${error.message}`);
  }
  if (isLocked) {
    try {
      await sendCommand("LOCK=0");
    } catch (error) {
      log("error", `Could not release OLED lock: ${error.message}`);
    }
  }
  window.speechSynthesis?.cancel();
  if (serialReader) {
    try {
      await serialReader.cancel();
    } catch (error) {
      log("error", `Serial reader shutdown failed: ${error.message}`);
    }
  }
  if (serialReadTask) await serialReadTask;
  try {
    await port.close();
  } catch (error) {
    log("error", `USB port close failed: ${error.message}`);
  }
  serialPort = null;
  serialReader = null;
  serialReadTask = null;
  closingSerial = false;
  isLocked = false;
  isSpeaking = false;
  lockedSnapshot = null;
  lastFrameAt = 0;
  source = "none";
  resetECG();
  log("usb", "Disconnected from USB serial.");
  render();
  await refreshRepositorySnapshot();
}

elements.connect.addEventListener("click", connectUSB);
elements.disconnect.addEventListener("click", disconnectUSB);
elements.lock.addEventListener("click", async () => {
  if (isLocked) {
    await unlockOLED();
    return;
  }
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    const snapshot = await lockOLED();
    if (snapshot) await speakAndRelease(snapshot);
  } catch (error) {
    log("error", `Manual lock cycle failed: ${error.message}`);
    if (serialPort && isLocked) await unlockOLED();
  } finally {
    cycleRunning = false;
    nextCycleAt = Date.now() + MEASURE_INTERVAL_MS;
    render();
  }
});
elements.speak.addEventListener("click", () => {
  void speakSnapshot(isLocked && lockedSnapshot ? lockedSnapshot : currentReadings());
});
elements.sync.addEventListener("click", () => {
  void syncSnapshot(isLocked && lockedSnapshot ? lockedSnapshot : makeSnapshot(currentReadings(), isLocked));
});
elements.settings.addEventListener("click", () => {
  const open = elements.settingsPanel.hidden;
  elements.settingsPanel.hidden = !open;
  elements.settings.setAttribute("aria-expanded", String(open));
});
elements.closeSettings.addEventListener("click", () => {
  elements.settingsPanel.hidden = true;
  elements.settings.setAttribute("aria-expanded", "false");
});
elements.token.addEventListener("input", () => {
  sessionToken = elements.token.value.trim();
});

if (serialAvailable) {
  navigator.serial.addEventListener("disconnect", (event) => {
    if (serialPort === event.target && !closingSerial) {
      log("error", "USB device was unplugged.");
      void disconnectUSB();
    }
  });
} else {
  elements.connect.disabled = true;
  elements.browserNotice.hidden = false;
  elements.browserNotice.textContent = window.isSecureContext
    ? "Web Serial is not supported in this browser. Use desktop Chrome, Edge, or Opera to connect the ESP32."
    : "Web Serial requires HTTPS or localhost. Open this console from its secure Vercel URL.";
}

log("system", serialAvailable ? "Console ready. Connect USB to begin live serial monitoring." : "Web Serial is unavailable in this browser context.");
render();
scheduleECGDraw();
void refreshRepositorySnapshot();
window.addEventListener("resize", scheduleECGDraw);
window.setInterval(() => {
  const now = Date.now();
  if (
    serialPort &&
    !lastEcgSampleAt &&
    ecgStreamStartedAt &&
    now - ecgStreamStartedAt < ECG_STREAM_TIMEOUT_MS &&
    now - lastEcgStreamRequestAt >= ECG_STREAM_RETRY_MS
  ) {
    requestECGStream();
  }
  if (serialPort && !isLocked && !cycleRunning && Date.now() >= nextCycleAt) {
    void runAutomaticCycle();
  }
  render();
}, 250);
window.setInterval(() => {
  if (!serialPort) void refreshRepositorySnapshot();
}, 5000);
