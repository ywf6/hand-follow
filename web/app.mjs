import { measure, midpoint, normalize, PoseFilter, sufficient } from "./pose.mjs";

const get = id => document.getElementById(id);
const video = get("video");
const canvas = get("overlay");
const view = get("view");
const ctx = canvas.getContext("2d");
const fingers = ["小指", "无名指", "中指", "食指", "拇指屈伸", "拇指侧摆"];
const channelList = get("channels");
const poseFilter = new PoseFilter();
const channels = fingers.map(name => {
  const card = document.createElement("div");
  card.className = "channel";
  const title = document.createElement("div");
  title.className = "channel-name";
  const label = document.createElement("b");
  label.textContent = name;
  const ratio = document.createElement("span");
  title.append(label, ratio);
  const track = document.createElement("div");
  track.className = "track";
  track.setAttribute("aria-hidden", "true");
  const fill = document.createElement("span");
  track.append(fill);
  const values = document.createElement("div");
  values.className = "channel-values";
  card.append(title, track, values);
  channelList.append(card);
  return { ratio, fill, values };
});

const outline = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9],
  [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17],
  [0, 17], [17, 18], [18, 19], [19, 20],
];
const schematic = [
  [0, .36], [-.20, .25], [-.34, .13], [-.44, .03], [-.52, -.04],
  [-.25, -.11], [-.32, -.27], [-.36, -.42], [-.40, -.52],
  [-.06, -.15], [-.075, -.33], [-.085, -.50], [-.09, -.63],
  [.12, -.12], [.16, -.29], [.18, -.45], [.19, -.55],
  [.28, -.05], [.35, -.19], [.39, -.30], [.42, -.39],
];
const empty = { connected: false, armed: false, actual: null, sent: null, simulated: false };
let device = empty;
let limits = [[1690,1690,1690,1690,1330,1520], [1050,1050,1050,1050,1150,950]];
let stream, tracker, token, capture, opened, closed, calibratedHand, seenHand, features, pose;
let frameRequest, processing = false, cameraGeneration = 0;
let cameraBusy = false, busy = false, sending = false, frameTime = -1;
let lastSeen = -Infinity, lastMatch = -Infinity;
let messageText = get("message").textContent;

function message(text, error = false) {
  if (messageText === text && get("message").dataset.error === String(error)) return;
  messageText = text;
  get("message").textContent = text;
  get("message").dataset.error = String(error);
}

function status(id, label, state = "idle") {
  const node = get(id);
  if (node.textContent !== label) node.textContent = label;
  node.dataset.state = state;
}

async function api(route, data, keepalive = false) {
  const options = data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data), keepalive, signal: keepalive ? undefined : AbortSignal.timeout(3000)
  };
  const response = await fetch("/api/" + route, options);
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.error || "本地服务请求失败。");
    error.status = payload;
    throw error;
  }
  return payload;
}

function trackingReady(time = performance.now()) {
  return Boolean(stream && features && time - lastSeen < 240);
}

function calibrationReady() {
  return sufficient(opened, closed, get("side").checked);
}

function freshPose(maxAge = 180) {
  return Boolean(stream && pose && performance.now() - lastMatch < maxAge &&
    (!features || calibratedHand === seenHand));
}

function render() {
  const armed = Boolean(token);
  const active = trackingReady();
  const calibrated = calibrationReady();
  status("camera-status", cameraBusy ? "正在启动" : stream ? "已开启" : "未开启", stream ? "good" : "idle");
  status("motion-status", armed ? (device.simulated ? "模拟跟随中" : "跟随中") :
    device.simulated ? "模拟模式" : device.armed ? "另一个页面正在跟随" : "待机", armed ? "good" : device.armed ? "warn" : "idle");
  status("serial-status", device.connected ? device.port + " 已连接" : "未连接", device.connected ? "good" : "idle");
  status("cal-status", capture ? "采集中" : calibrated ? "已校准" :
    opened && closed ? "动作幅度不足" : opened || closed ? "完成 1 / 2" : "待校准",
    capture ? "warn" : calibrated ? "good" : opened && closed ? "warn" : "idle");
  get("camera").textContent = stream ? "关闭摄像头" : "开启摄像头";
  get("camera").disabled = cameraBusy;
  get("camera").classList.toggle("action", !stream);
  get("connect").textContent = device.connected ? "断开串口" : "连接串口";
  get("connect").disabled = busy || (device.armed && !armed);
  get("arm").disabled = busy || device.armed || !device.connected ||
    !calibrated || !freshPose() || Boolean(capture);
  get("stop").disabled = !armed;
  for (const id of ["port", "device-id", "baud"]) get(id).disabled = busy || device.connected;
  get("side").disabled = armed || busy || Boolean(capture);
  for (const id of ["capture-open", "capture-closed"]) get(id).disabled = !active || armed || Boolean(capture) || busy;
  const open = get("capture-open");
  const closedButton = get("capture-closed");
  open.textContent = opened ? "重采张手 ✓" : "采集张手";
  closedButton.textContent = closed ? "重采握拳 ✓" : "采集握拳";
  view.dataset.active = Boolean(stream);
  view.dataset.mirror = get("mirror").checked;
  get("view-idle").hidden = Boolean(stream);
  get("connection-hint").textContent = device.simulated ? "模拟模式会回读虚拟设备角度。" :
    device.connected ? "已收到设备回读。校准后可启用跟随。" : "请先关闭占用串口的因时上位机。";
  channels.forEach(({ ratio, fill, values }, i) => {
    const locked = i === 5 && !get("side").checked;
    const fraction = !locked && calibrated && freshPose() ? pose[i] : undefined;
    const target = fraction === undefined ? null : limits[0][i] + (limits[1][i] - limits[0][i]) * fraction;
    const actual = device.actual?.[i];
    ratio.textContent = locked ? "锁定" : fraction === undefined ? "—" : Math.round(fraction * 100) + "%";
    fill.style.width = (fraction ?? 0) * 100 + "%";
    values.textContent = [target, actual].map(value =>
      value == null ? "—" : (value / 10).toFixed(1) + "°").join(" / ");
  });
}

function draw(landmarks) {
  const box = canvas.getBoundingClientRect();
  const dpi = Math.min(2, window.devicePixelRatio || 1);
  const w = box.width, h = box.height;
  const pw = Math.round(w * dpi), ph = Math.round(h * dpi);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(dpi, 0, 0, dpi, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!stream) {
    const grid = Math.max(21, w / 27);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#204039";
    ctx.beginPath();
    for (let x = w / 2 % grid; x < w; x += grid) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    for (let y = h / 2 % grid; y < h; y += grid) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
    ctx.stroke();
  }
  if (stream && !landmarks) return;
  const scale = Math.min(w / video.videoWidth, h / video.videoHeight);
  const vw = video.videoWidth * scale, vh = video.videoHeight * scale;
  const mirror = get("mirror").checked;
  const points = landmarks ? landmarks.map(p => [(w - vw) / 2 + (mirror ? 1 - p.x : p.x) * vw,
    (h - vh) / 2 + p.y * vh]) : schematic.map(p => [w / 2 + p[0] * h * .55, h * .49 + p[1] * h * .55]);
  ctx.beginPath();
  ctx.strokeStyle = landmarks ? "#89ffd0" : "#598e7f";
  ctx.lineWidth = landmarks ? 2.5 : 1.5;
  for (const [a, b] of outline) { ctx.moveTo(...points[a]); ctx.lineTo(...points[b]); }
  ctx.stroke();
  for (const [i, point] of points.entries()) {
    ctx.beginPath();
    ctx.arc(...point, (i % 4 === 0 && i > 0) ? 4.2 : 2.6, 0, 2 * Math.PI);
    ctx.fillStyle = landmarks ? "#c9ffce" : "#aedbc6";
    ctx.fill();
  }
}

function clearTracking() {
  features = pose = seenHand = null;
  poseFilter.reset();
  lastSeen = lastMatch = -Infinity;
  get("hand-label").textContent = "等待手部";
  get("fps").textContent = "— FPS";
}

async function stopFollowing(text = "已停止跟随。", error = false, keepalive = false) {
  const previous = token;
  token = null;
  const wasBusy = busy;
  if (previous) busy = true;
  message(text, error);
  render();
  if (!previous) return;
  try {
    device = await api("stop", { token: previous }, keepalive);
    if (device.reason.includes("未收到")) message(device.reason, true);
  } catch (err) {
    device = err.status ?? device;
    if (!err.status) message("本地连接中断，无法确认设备已保持当前位置。", true);
    else if (device.reason.includes("未收到")) message(device.reason, true);
  } finally {
    busy = wasBusy;
    render();
  }
}

function stopCamera() {
  void stopFollowing("摄像头已关闭。");
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  cameraGeneration++;
  cancelAnimationFrame(frameRequest);
  video.srcObject = null;
  capture = null;
  clearTracking();
  draw();
  render();
}

function loadTracker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/tracking-worker.js");
    worker.onerror = event => {
      worker.terminate();
      if (tracker === worker) {
        tracker = null;
        processing = false;
        stopCamera();
        message("后台跟踪中断，请重新开启摄像头。", true);
      }
      reject(new Error(event.message));
    };
    worker.onmessage = ({ data }) => {
      if (data.ready) {
        worker.onmessage = receiveTracking;
        resolve(worker);
      } else if (data.startupError) {
        worker.terminate();
        reject(new Error(data.startupError));
      }
    };
  });
}

async function startCamera() {
  cameraBusy = true;
  render();
  try {
    if (!tracker) {
      message("正在加载本机手部识别模型…");
      tracker = await loadTracker();
    }
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false
    });
    stream.getVideoTracks()[0].addEventListener("ended", stopCamera, { once: true });
    video.srcObject = stream;
    await video.play();
    frameTime = -1;
    message("请将一只手放在画面中，然后采集张手和握拳。");
    frameRequest = requestAnimationFrame(frame);
  } catch (err) {
    stopCamera();
    message(err.name === "NotAllowedError" ? "浏览器未获摄像头权限。请允许访问摄像头后重试。" :
      err.name === "NotReadableError" ? "摄像头暂时无法打开。请关闭占用摄像头的软件。" :
      "摄像头或跟踪模型启动失败。 " + err.message, true);
  } finally {
    cameraBusy = false;
    render();
  }
}

let lastFrame = 0, fpsStart = 0, fpsFrames = 0;
function frame(time) {
  if (!stream) return;
  frameRequest = requestAnimationFrame(frame);
  if (processing || document.hidden || time - lastFrame < 30 ||
      video.readyState < 2 || frameTime === video.currentTime) return;

  lastFrame = time;
  frameTime = video.currentTime;
  const generation = cameraGeneration;
  processing = true;
  const width = Math.min(video.videoWidth, 480);
  const height = Math.round(video.videoHeight * width / video.videoWidth);
  createImageBitmap(video, { resizeWidth: width, resizeHeight: height }).then(bitmap => {
    if (generation === cameraGeneration && tracker) {
      tracker.postMessage({ bitmap, time, generation }, [bitmap]);
    } else {
      bitmap.close();
      processing = false;
    }
  }).catch(err => {
    processing = false;
    if (generation === cameraGeneration) {
      stopCamera();
      message("摄像头帧读取失败。 " + err.message, true);
    }
  });
}

function receiveTracking({ data: { time, generation, result, error } }) {
  processing = false;
  if (!stream || generation !== cameraGeneration) return;
  if (error) {
    tracker.terminate();
    tracker = null;
    stopCamera();
    message("视觉跟踪中断。 " + error, true);
    return;
  }
  const landmarks = result.landmarks?.length === 1 ? result.landmarks[0] : null;
  const points = result.worldLandmarks?.[0];
  const category = result.handedness?.[0]?.[0];
  features = landmarks && category?.score >= .65 ? measure(points) : null;
  seenHand = features ? category.categoryName : null;
  if (features) {
    lastSeen = time;
    if (seenHand === calibratedHand) lastMatch = time;
  }
  if (capture && time >= capture.timestamp) sample(time);
  if (features && calibrationReady() && seenHand === calibratedHand) {
    const next = normalize(features, opened, closed, get("side").checked);
    pose = poseFilter.update(next, time);
  }
  get("hand-label").textContent = features && calibratedHand && seenHand !== calibratedHand ?
    "请使用已校准的手" : features ? "手部已识别" : "未识别到手部";
  draw(landmarks);
  fpsFrames++;
  if (time - fpsStart >= 1000) {
    get("fps").textContent = Math.round(fpsFrames * 1000 / (time - fpsStart)) + " FPS";
    fpsFrames = 0;
    fpsStart = time;
  }
  render();
}

function beginCapture(kind) {
  if (!trackingReady()) return;
  capture = { kind, timestamp: performance.now(), hand: seenHand, samples: [] };
  message(kind === "open" ? "保持五指张开，正在采集…" : "保持握拳姿势，正在采集…");
  render();
}

function sample(time) {
  if (features && capture.hand === seenHand) capture.samples.push(features);
  if (time - capture.timestamp < 460 || capture.samples.length < 5) return;
  if (calibratedHand !== capture.hand) opened = closed = null;
  calibratedHand = capture.hand;
  lastMatch = time;
  const values = fingers.map((_, i) => midpoint(capture.samples, i));
  if (capture.kind === "open") opened = values;
  else closed = values;
  capture = null;
  pose = null;
  poseFilter.reset();
  if (calibrationReady()) message("校准完成。已显示目标角度，连接串口后可启用跟随。");
  else if (opened && closed) message("至少一个通道的变化量不足。请将手完全张开，再握拳重采。", true);
  else message("已采集一个姿势，请继续采集另一个。");
}

async function connect() {
  busy = true;
  render();
  try {
    if (token) await stopFollowing("已停止跟随。");
    const connecting = !device.connected;
    const options = connecting ? {
      port: get("port").value.trim(), id: Number(get("device-id").value), baud: Number(get("baud").value)
    } : {};
    device = await api(connecting ? "connect" : "disconnect", options);
    message(device.connected ? "串口已连接，已读取六个关节的实际角度。" : "串口已断开。");
  } catch (err) {
    device = err.status ?? device;
    message(err.message, true);
  } finally {
    busy = false;
    render();
  }
}

async function arm() {
  if (busy) return;
  if (document.hidden || !freshPose()) {
    message("请将已校准的手放回画面再启用。", true);
    return;
  }
  busy = true;
  render();
  try {
    const reply = await api("arm", { side: get("side").checked });
    device = reply;
    token = reply.token;
    if (!freshPose(225) || document.hidden) await stopFollowing("启用期间跟踪中断，请重新启用。", true);
    else message("跟随已启用。用停止按钮或 Esc 可结束跟随。");
  } catch (err) {
    device = err.status ?? device;
    message(err.message, true);
  } finally {
    busy = false;
    render();
  }
}

async function tick() {
  const now = performance.now();
  if (capture && now - capture.timestamp > 1200) {
    capture = null;
    message("有效帧不足，请保持同一只手和姿势后重试。", true);
    render();
  }
  if (!token || sending) return;
  if (document.hidden || now - lastMatch > 275) {
    void stopFollowing("手部跟踪中断，已停止跟随。重新识别后需要手动启用。", true);
    return;
  }
  if (!freshPose(140)) return;
  sending = true;
  const current = token;
  try {
    const reply = await api("move", { pose, token: current });
    if (current === token) device = reply;
  } catch (err) {
    if (current === token) {
      device = err.status ?? device;
      if (err.status && !device.armed) {
        token = null;
        message([err.message, device.reason].filter(Boolean).join(" "), true);
      } else void stopFollowing(err.message, true);
    }
  } finally {
    sending = false;
    render();
  }
}

get("camera").addEventListener("click", () => stream ? stopCamera() : startCamera());
get("mirror").addEventListener("change", () => { render(); if (!stream) draw(); });
get("capture-open").addEventListener("click", () => beginCapture("open"));
get("capture-closed").addEventListener("click", () => beginCapture("closed"));
get("side").addEventListener("change", () => {
  pose = null;
  poseFilter.reset();
  if (get("side").checked && opened && closed && !calibrationReady()) {
    message("侧摆校准需要张手时外展拇指，握拳时将拇指收拢。", true);
  }
  render();
});
get("connect").addEventListener("click", connect);
get("arm").addEventListener("click", arm);
get("stop").addEventListener("click", () => stopFollowing());
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && token) void stopFollowing();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && token) void stopFollowing("页面切到后台，已停止跟随。", true, true);
});
window.addEventListener("pagehide", () => {
  if (token) void stopFollowing("页面已关闭。", false, true);
});
new ResizeObserver(() => { if (!stream) draw(); }).observe(view);
setInterval(tick, 50);

try {
  const [initial, available] = await Promise.all([api("status"), api("ports")]);
  device = initial;
  limits = available.limits;
  for (const { name, description } of available.ports) {
    const option = document.createElement("option");
    option.value = name;
    option.label = description;
    get("ports").append(option);
  }
  get("port").value = initial.port || available.ports.find(p => p.ftdi)?.name || "COM21";
} catch (err) {
  message("无法连接网页后台。请先启动本地服务。", true);
}
render();
draw();
