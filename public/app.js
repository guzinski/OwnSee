// Loads go2rtc's <video-stream> web component through the hub proxy, then
// builds the page from /api/sources: one selected camera in HD on the stage,
// the others live below on their sub streams, and that camera's recordings
// picked by day and hour. No build step, no external deps.
import { longDay, numericDate, shortDay, t } from "/i18n.js";

// Kick off API requests and the player module in parallel to avoid a
// 3-step sequential startup waterfall; if the hub says 401 we redirect to login.
const sourcesReq = fetch("/api/sources");
const healthReq = fetch("/api/health").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
const playerReq = import("/go2rtc/video-stream.js").catch(() => null);

const PLAYER_MODE = "mse,webrtc,mjpeg"; // MSE first so H.265 channels play
const DAYS_BACK = 60;
const $ = (id) => document.getElementById(id);

const grid = $("grid");
const statusEl = $("status");
const stage = $("stage");
const mount = $("stage-mount");
const stageTitle = $("stage-title");
const seekBox = $("seek-box");
const seek = $("seek");
const seekTime = $("seek-time");
const livePill = $("live-pill");
const backLive = $("back-live");
const pauseBtn = $("pause");
const saveBtn = $("save-photo");
const downloadBtn = $("download");
const daysEl = $("days");
const hoursEl = $("hours");
const recStatus = $("rec-status");
const blocksBox = $("blocks-box");
const blocksEl = $("blocks");
const blocksTitle = $("blocks-title");
const ptzToggle = $("ptz-toggle");
const ptzPad = $("ptz-pad");
const qualityBtn = $("quality");

let cameras = [];
let currentCam = null;
let date = ""; // selected day, YYYY-MM-DD
let recordings = []; // that day's segments, sorted by start time
let playingIndex = -1; // into recordings; -1 means live
let sdMode = localStorage.getItem("ownsee_sd") === "1";

// Auto-hide stage controls after a few seconds of playback (like YouTube/Netflix).
const CONTROLS_HIDE_MS = 3500;
let controlsTimer = null;

function shouldKeepControls() {
  if (seeking) return true;
  const vid = mount.querySelector("video");
  return !!(playingIndex >= 0 && vid?.paused);
}

function hideControls() {
  clearTimeout(controlsTimer);
  controlsTimer = null;
  if (!shouldKeepControls()) stage.classList.add("controls-hidden");
}

function showControls(autoHide = true) {
  clearTimeout(controlsTimer);
  controlsTimer = null;
  stage.classList.remove("controls-hidden");
  if (autoHide && !shouldKeepControls()) {
    controlsTimer = setTimeout(hideControls, CONTROLS_HIDE_MS);
  }
}

function renderQuality() {
  qualityBtn.textContent = sdMode ? "SD" : "HD";
  qualityBtn.setAttribute("aria-pressed", String(sdMode));
  const label = t(sdMode ? "qualityHd" : "qualitySd");
  qualityBtn.setAttribute("aria-label", label);
  qualityBtn.title = label;
}
renderQuality();
stage.querySelector(".stage-bar").addEventListener("pointerdown", () => showControls());

// Dates are ISO (YYYY-MM-DD) in the NVR's local wall-clock time. Never use
// toISOString() here: it's UTC and can be a day ahead in the evening.
const pad2 = (n) => String(n).padStart(2, "0");
const isoDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const localToday = () => isoDate(new Date());

function makePlayer(streamId) {
  const v = document.createElement("video-stream");
  v.mode = PLAYER_MODE;
  v.background = true; // keep buffering when offscreen so tiles stay warm
  v.src = `/go2rtc/api/ws?src=${encodeURIComponent(streamId)}`;
  // Open silent by default (camera audio off). The component only creates its
  // <video> when added to the page (oninit), so mute it there; setting it here
  // would find no video yet and the sound would play.
  const init = v.oninit.bind(v);
  let catchup = null;
  v.oninit = () => {
    init();
    v.video.muted = true;
    // Keep MSE live streams close to real time after network hiccups or tab switches.
    clearInterval(catchup);
    catchup = setInterval(() => {
      if (!v.isConnected) {
        clearInterval(catchup);
        catchup = null;
        return;
      }
      const vid = v.video;
      const b = vid?.buffered;
      if (!b || !b.length || vid.paused) return;
      const edge = b.end(b.length - 1);
      const lag = edge - vid.currentTime;
      if (lag > 2.5) {
        vid.currentTime = Math.max(b.start(0), edge - 0.3);
        vid.playbackRate = 1;
      } else if (lag > 1.0 && vid.playbackRate === 1) {
        vid.playbackRate = 1.2;
      } else if (lag < 0.35 && vid.playbackRate !== 1) {
        vid.playbackRate = 1;
      }
    }, 1000);
  };
  return v;
}

/** Pick the stream id for a camera at the requested quality, with fallback. */
function streamFor(cam, quality) {
  const want = cam.streams.find((s) => s.quality === quality);
  return (want ?? cam.streams[0]).id;
}

function makeTile(cam) {
  const tile = document.createElement("button");
  tile.className = "tile";
  tile.setAttribute("aria-label", t("openCamera", { name: cam.name }));
  const label = document.createElement("span");
  label.className = "tile-label";
  label.textContent = cam.name;
  tile.append(makePlayer(streamFor(cam, "sub")), label);
  tile.addEventListener("click", () => {
    const previous = currentCam;
    selectCamera(cam);
    tile.replaceWith(makeTile(previous)); // the other tiles keep their streams
    stage.scrollIntoView({ block: "nearest" });
  });
  return tile;
}

function selectCamera(cam) {
  currentCam = cam;
  showLive();
  loadRecordings();
}

function showLive() {
  stopPlayback();
  playingIndex = -1;
  mount.replaceChildren();
  resetZoom();
  const player = makePlayer(streamFor(currentCam, sdMode ? "sub" : "main"));
  mount.append(player);
  if (player.video) player.video.controls = false; // the stage has its own
  stageTitle.hidden = false; // empty spacer: no camera name over the video
  seekBox.hidden = true;
  livePill.hidden = false;
  backLive.hidden = true;
  pauseBtn.hidden = true;
  downloadBtn.hidden = true;
  saveBtn.hidden = false;
  showPtz();
  showControls();
  renderHours();
  renderBlocks();
}

// Pan/tilt, for cameras the hub found to have it, on live view only. While a
// button is held the move is repeated; the hub stops the camera by itself if
// the repeats stop arriving (a dropped connection can't leave it turning).
const PTZ_REPEAT_MS = 400;
let ptzOn = false; // pad shown (the toggle), kept across cameras
let ptzHeld = null; // { cam, move, timer, button } while a button is down

function showPtz() {
  ptzStop();
  const can = !!currentCam?.ptz && playingIndex === -1;
  ptzToggle.hidden = !can;
  ptzToggle.setAttribute("aria-pressed", String(ptzOn));
  ptzPad.hidden = !(can && ptzOn);
}

function ptzSend(camId, move) {
  return fetch(`/api/ptz?camera=${encodeURIComponent(camId)}&move=${move}`, { method: "POST" }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  });
}

function ptzFailed() {
  const before = statusEl.textContent;
  statusEl.textContent = t("moveFailed");
  setTimeout(() => {
    if (statusEl.textContent === t("moveFailed")) statusEl.textContent = before;
  }, 4000);
}

function ptzStart(move, button) {
  ptzStop();
  const cam = currentCam.id;
  button.classList.add("held");
  const send = () => ptzSend(cam, move);
  send().catch(() => {
    ptzStop();
    ptzFailed();
  });
  ptzHeld = { cam, move, button, timer: setInterval(() => send().catch(() => {}), PTZ_REPEAT_MS) };
}

function ptzStop() {
  if (!ptzHeld) return;
  clearInterval(ptzHeld.timer);
  ptzHeld.button.classList.remove("held");
  ptzSend(ptzHeld.cam, "stop").catch(() => {});
  ptzHeld = null;
}

ptzToggle.addEventListener("click", () => {
  ptzOn = !ptzOn;
  showPtz();
});
for (const btn of ptzPad.querySelectorAll(".ptz-btn")) {
  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    btn.setPointerCapture(e.pointerId);
    ptzStart(btn.dataset.move, btn);
  });
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) btn.addEventListener(ev, ptzStop);
  btn.addEventListener("contextmenu", (e) => e.preventDefault()); // long press on phones
  btn.addEventListener("keydown", (e) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      ptzStart(btn.dataset.move, btn);
    }
  });
  btn.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") ptzStop();
  });
  btn.addEventListener("blur", ptzStop);
}
document.addEventListener("visibilitychange", () => document.hidden && ptzStop());
window.addEventListener("blur", ptzStop);

// Zoom into the stage video: pinch (touch or trackpad), double tap/click to
// jump in or back out, drag to look around while zoomed. Only the picture
// scales; the controls stay put. Each new stream starts unzoomed.
const ZOOM_MAX = 6;
const ZOOM_STEP = 2.5; // double tap
let zoom = { s: 1, x: 0, y: 0 }; // scale, then offset in px from the centre
const touches = new Map(); // pointerId -> {x, y} for pointers down on the mount
let gesture = null; // { dist, mid } of the last two-finger frame
let lastTap = { t: 0, x: 0, y: 0 };
let tapStart = null;

function applyZoom() {
  const { width: w, height: h } = mount.getBoundingClientRect();
  zoom.s = Math.min(Math.max(zoom.s, 1), ZOOM_MAX);
  // Keep the picture covering the stage: no panning past its edges.
  const mx = ((zoom.s - 1) * w) / 2;
  const my = ((zoom.s - 1) * h) / 2;
  zoom.x = Math.min(Math.max(zoom.x, -mx), mx);
  zoom.y = Math.min(Math.max(zoom.y, -my), my);
  const zoomed = zoom.s > 1.001;
  mount.style.transform = zoomed ? `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})` : "";
  mount.classList.toggle("zoomed", zoomed);
}

function resetZoom() {
  zoom = { s: 1, x: 0, y: 0 };
  applyZoom();
}

/** Scale by `f` keeping the point (cx, cy), in client px, where it is. */
function zoomAt(f, cx, cy) {
  const r = stage.getBoundingClientRect();
  const px = cx - (r.left + r.width / 2);
  const py = cy - (r.top + r.height / 2);
  const s = Math.min(Math.max(zoom.s * f, 1), ZOOM_MAX);
  const k = s / zoom.s;
  zoom = { s, x: px - (px - zoom.x) * k, y: py - (py - zoom.y) * k };
  applyZoom();
}

function twoFingers() {
  const [a, b] = [...touches.values()];
  return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

mount.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  mount.setPointerCapture(e.pointerId);
  if (touches.size === 2) gesture = twoFingers();
  tapStart = touches.size === 1 ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
});
mount.addEventListener("pointermove", (e) => {
  const prev = touches.get(e.pointerId);
  if (!prev) return;
  const now = { x: e.clientX, y: e.clientY };
  touches.set(e.pointerId, now);
  if (touches.size >= 2 && gesture) {
    const g = twoFingers();
    zoom.x += g.mid.x - gesture.mid.x;
    zoom.y += g.mid.y - gesture.mid.y;
    if (gesture.dist > 0) zoomAt(g.dist / gesture.dist, g.mid.x, g.mid.y);
    else applyZoom();
    gesture = g;
  } else if (touches.size === 1 && zoom.s > 1) {
    zoom.x += now.x - prev.x;
    zoom.y += now.y - prev.y;
    applyZoom();
  }
});
function pointerEnd(e) {
  if (!touches.delete(e.pointerId)) return;
  gesture = touches.size === 2 ? twoFingers() : null;
  if (e.type !== "pointerup" || !tapStart || touches.size) return;
  const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 10;
  const quick = e.timeStamp - tapStart.t < 300;
  tapStart = null;
  if (moved || !quick) return;
  // Double tap: on recordings, left half skips -10s and right half skips +10s;
  // on live view, zooms in on that spot or back out. Single tap toggles controls.
  if (e.timeStamp - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    if (playingIndex >= 0) {
      const r = stage.getBoundingClientRect();
      skipRecording(e.clientX >= r.left + r.width / 2 ? 10 : -10);
    } else if (zoom.s > 1) {
      resetZoom();
    } else {
      zoomAt(ZOOM_STEP, e.clientX, e.clientY);
    }
    lastTap = { t: 0, x: 0, y: 0 };
  } else {
    lastTap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    if (stage.classList.contains("controls-hidden")) showControls();
    else hideControls();
  }
}
for (const ev of ["pointerup", "pointercancel"]) mount.addEventListener(ev, pointerEnd);
mount.addEventListener("dblclick", (e) => e.preventDefault());
// Trackpad pinch arrives as ctrl+wheel; a mouse wheel zooms too once zoomed in.
stage.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey && zoom.s <= 1) return;
    e.preventDefault();
    zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
  },
  { passive: false },
);
window.addEventListener("resize", applyZoom);

function renderDays() {
  const today = new Date();
  const buttons = [];
  for (let back = 0; back < DAYS_BACK; back++) { // newest first; the row runs right to left
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
    const iso = isoDate(d);
    const b = document.createElement("button");
    b.type = "button";
    b.className = "day";
    b.setAttribute("aria-pressed", String(iso === date));
    b.setAttribute("aria-label", longDay(d));
    const name = document.createElement("span");
    name.textContent = shortDay(d);
    const num = document.createElement("b");
    num.textContent = d.getDate();
    b.append(name, num);
    b.addEventListener("click", () => {
      date = iso;
      renderDays();
      showLive();
      loadRecordings();
    });
    buttons.push(b);
  }
  const keep = daysEl.scrollLeft;
  daysEl.replaceChildren(...buttons);
  daysEl.scrollLeft = keep;
}

/** First segment of each hour that has any, keyed by hour number. */
function segmentsByHour() {
  const first = new Map();
  recordings.forEach((r, i) => {
    const h = Number(r.begin.slice(11, 13));
    if (!first.has(h)) first.set(h, i);
  });
  return first;
}

function renderHours(loaded = true) {
  const now = new Date();
  const first = segmentsByHour();
  const playing = recordings[playingIndex];
  const playingHour = playing ? Number(playing.begin.slice(11, 13)) : -1;
  const buttons = [];
  for (let h = 0; h < 24; h++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "hour";
    b.textContent = pad2(h);
    b.setAttribute("aria-pressed", String(h === playingHour));
    const future = date === localToday() && h > now.getHours();
    if (first.has(h)) {
      b.setAttribute("aria-label", t("playFrom", { time: `${pad2(h)}:00` }));
      b.addEventListener("click", () => playIndex(first.get(h)));
    } else {
      b.disabled = true;
      // Dashed = time that has passed with nothing on the NVR.
      if (loaded && !future) {
        b.classList.add("missing");
        b.setAttribute("aria-label", t("noRecordingAt", { time: `${pad2(h)}:00` }));
      }
    }
    buttons.push(b);
  }
  hoursEl.replaceChildren(...buttons);
}

/** One block per 5 minutes of the playing hour: click to jump, gaps stay blank. */
function renderBlocks() {
  const rec = recordings[playingIndex];
  blocksBox.hidden = !rec;
  if (!rec) return;
  const hour = rec.begin.slice(11, 13);
  const slot = (r) => Math.floor(Number(r.begin.slice(14, 16)) / 5);
  const bySlot = new Map();
  recordings.forEach((r, i) => {
    if (r.begin.slice(11, 13) === hour && !bySlot.has(slot(r))) bySlot.set(slot(r), i);
  });
  blocksTitle.textContent = t("withinHour", { from: `${hour}:00`, to: `${pad2(Number(hour) + 1)}:00` });
  const buttons = [];
  for (let i = 0; i < 12; i++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "block";
    const index = bySlot.get(i);
    b.setAttribute("aria-label", `${hour}:${pad2(i * 5)}`);
    if (index === undefined) b.disabled = true;
    else {
      if (i === slot(rec)) b.classList.add("now");
      else if (i < slot(rec)) b.classList.add("past");
      b.addEventListener("click", () => playIndex(index));
    }
    buttons.push(b);
  }
  blocksEl.replaceChildren(...buttons);
}

async function loadRecordings() {
  recordings = [];
  renderHours(false);
  recStatus.hidden = false;
  recStatus.textContent = t("loadingRecordings");
  const cam = currentCam;
  const day = date;
  try {
    const res = await fetch(`/api/recordings?camera=${encodeURIComponent(cam.id)}&date=${day}`);
    if (!res.ok) throw new Error(`hub returned ${res.status}`);
    const recs = await res.json();
    if (cam !== currentCam || day !== date) return; // a newer request won
    recordings = Array.isArray(recs) ? recs : [];
    recStatus.hidden = recordings.length > 0;
    recStatus.textContent = t("noRecordings");
  } catch {
    if (cam !== currentCam || day !== date) return;
    recStatus.textContent = t("recordingsFailed");
  }
  renderHours();
}

function dayLabel() {
  const today = localToday();
  const [y, m, d] = date.split("-").map(Number);
  const when = new Date(y, m - 1, d);
  if (date === today) return t("today");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (date === isoDate(yesterday)) return t("yesterday");
  return `${shortDay(when)} ${d}`;
}

function setPauseIcon(paused) {
  $("pause-icon").setAttribute("d", paused ? "M7 4l13 8-13 8z" : "M6 4h4v16H6zM14 4h4v16h-4z");
  pauseBtn.setAttribute("aria-label", t(paused ? "play" : "pause"));
}

/** Length of a recording in seconds, from its begin/end wall-clock times. */
function recSeconds(rec) {
  const s = (x) => new Date(x.replace(" ", "T")).getTime();
  return Math.max(1, (s(rec.end) - s(rec.begin)) / 1000) || 300;
}

// Where the playing stream starts within its file, in seconds. A seek past
// what has arrived asks the hub to start the file there (offset), so the
// video's own clock is 0 at this point; the seek bar adds it back.
let segOffset = 0;

function playIndex(i, offset = 0) {
  const rec = recordings[i];
  if (!rec) return;
  playingIndex = i;
  segOffset = offset;
  livePill.hidden = true;
  backLive.hidden = false;
  pauseBtn.hidden = false;
  saveBtn.hidden = true;
  downloadBtn.hidden = false;
  showPtz();
  // The selected hour/block and the camera's own clock show the time; the
  // bar shows the seek bar instead of a title.
  stageTitle.hidden = true;
  seekBox.hidden = false;
  setPauseIcon(false);
  renderHours();
  renderBlocks();

  mount.replaceChildren();
  resetZoom();
  const video = document.createElement("video");
  video.autoplay = true;
  video.muted = true; // recordings have no audio yet; muted lets autoplay start
  video.playsInline = true;
  const msg = document.createElement("div");
  msg.className = "mount-msg";
  msg.textContent = t("loadingRecording");
  mount.append(video, msg);
  attachSeek(video, recSeconds(rec));
  video.addEventListener("playing", () => {
    msg.remove();
    setPauseIcon(false);
    showControls();
  });
  video.addEventListener("pause", () => {
    setPauseIcon(true);
    showControls(false);
  });
  video.addEventListener("error", () => {
    const e = video.error;
    const why = { 1: "playAborted", 2: "playNetwork", 3: "playDecode", 4: "playFormat" };
    const reason = t(why[e?.code] ?? "playUnknown");
    msg.textContent = t("cantPlay", { reason: e?.message ? `${reason}, ${e.message}` : reason });
  });
  // Continuous viewing: roll into the next 5-minute segment when one ends.
  video.addEventListener("ended", () => {
    if (playingIndex === i && recordings[i + 1]) playIndex(i + 1);
  });
  const q = new URLSearchParams({ camera: currentCam.id, file: rec.fileName, begin: rec.begin, end: rec.end });
  if (offset > 0) q.set("offset", String(offset));
  if (sdMode) q.set("quality", "sd");
  showControls();
  streamIntoVideo(video, `/api/playback?${q}`, msg);
}

// Seek bar for recordings, in seconds of the whole file. The NVR streams the
// file forward, so a jump within what has arrived (the lighter part of the
// track) moves within the buffer; a jump anywhere else restarts the stream
// from that point (see segOffset).
const clock = (s) => `${Math.floor(s / 60)}:${pad2(Math.floor(s % 60))}`;
let seeking = false;

function attachSeek(video, max) {
  seek.max = String(max);
  seek.value = String(segOffset);
  const paint = () => {
    if (!video.isConnected) return; // replaced by a seek; its last events are stale
    const now = segOffset + video.currentTime;
    if (!seeking) seek.value = String(now);
    const b = video.buffered;
    const loaded = b.length ? segOffset + b.end(b.length - 1) : segOffset;
    seek.style.setProperty("--played", `${(now / max) * 100}%`);
    seek.style.setProperty("--loaded", `${(Math.max(loaded, now) / max) * 100}%`);
    seekTime.textContent = `${clock(seeking ? Number(seek.value) : now)} / ${clock(max)}`;
  };
  for (const ev of ["timeupdate", "progress", "durationchange", "loadedmetadata"]) video.addEventListener(ev, paint);
  paint();
}

function seekRecordingTo(targetSec) {
  const video = mount.querySelector("video");
  if (!video || playingIndex < 0) return;
  const last = Math.max(0, Math.floor(Number(seek.max)) - 2); // the hub needs some file left
  const clamped = Math.min(Math.max(0, targetSec), last);
  const want = clamped - segOffset; // in the stream's own clock
  const b = video.buffered;
  // Already here (ahead, or up to 2 min back): just move.
  if (b.length && want >= b.start(0) && want <= b.end(b.length - 1) - 0.5) {
    video.currentTime = want;
    return;
  }
  // Not here: load the file from that point.
  const wasPaused = video.paused;
  playIndex(playingIndex, Math.floor(clamped));
  if (wasPaused) mount.querySelector("video")?.addEventListener("playing", (e) => e.target.pause(), { once: true });
}

let skipBadgeTimer = null;
function showSkipBadge(deltaSec) {
  stage.querySelector(".skip-badge")?.remove();
  clearTimeout(skipBadgeTimer);
  const badge = document.createElement("div");
  badge.className = `skip-badge ${deltaSec > 0 ? "right" : "left"}`;
  badge.textContent = deltaSec > 0 ? `+${deltaSec}s` : `${deltaSec}s`;
  stage.append(badge);
  skipBadgeTimer = setTimeout(() => badge.remove(), 700);
}

function skipRecording(deltaSec) {
  const video = mount.querySelector("video");
  if (!video || playingIndex < 0) return;
  showSkipBadge(deltaSec);
  seekRecordingTo(segOffset + video.currentTime + deltaSec);
}

seek.addEventListener("input", () => {
  seeking = true;
  showControls(false);
  seekTime.textContent = `${clock(Number(seek.value))} / ${clock(Number(seek.max))}`;
});
seek.addEventListener("change", () => {
  seeking = false;
  showControls();
  seekRecordingTo(Number(seek.value));
});

pauseBtn.addEventListener("click", () => {
  const video = mount.querySelector("video");
  if (video) video.paused ? video.play().catch(() => {}) : video.pause();
});
backLive.addEventListener("click", showLive);
qualityBtn.addEventListener("click", () => {
  sdMode = !sdMode;
  localStorage.setItem("ownsee_sd", sdMode ? "1" : "0");
  renderQuality();
  showControls();
  if (!currentCam) return;
  if (playingIndex < 0) {
    showLive();
  } else {
    const video = mount.querySelector("video");
    const pos = video ? Math.floor(segOffset + video.currentTime) : segOffset;
    const wasPaused = video?.paused ?? false;
    const last = Math.max(0, Math.floor(Number(seek.max)) - 2);
    playIndex(playingIndex, Math.min(Math.max(0, pos), last));
    if (wasPaused) mount.querySelector("video")?.addEventListener("playing", (e) => e.target.pause(), { once: true });
  }
});

function clickDownload(href, name) {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  a.click();
}

// Download the playing segment as an MP4 file, with a progress bar on the
// video, just above the controls. A plain link would only show "45 MB" in the browser's downloads:
// the hub can't know the final size up front, but the NVR reports each file's
// size, which is close enough for a percentage. The NVR sends at about
// real-time speed, so 5 minutes of video takes ~5 minutes.
let download = null; // { abort, box } while one is running

function downloadBox() {
  const box = document.createElement("div");
  box.className = "dl";
  box.innerHTML = `<div class="dl-row"><span class="dl-text"></span>
    <button type="button" class="dl-cancel">${t("cancel")}</button></div>
    <progress class="dl-bar" max="1"></progress>`;
  stage.append(box);
  return box;
}

// The page holds the download, so leaving or reloading would lose it: ask first.
window.addEventListener("beforeunload", (e) => {
  if (download) e.preventDefault();
});

const mbOf = (n) => `${Math.round(n / (1024 * 1024))} MB`;

downloadBtn.addEventListener("click", async () => {
  const rec = recordings[playingIndex];
  if (!rec || download) return;
  const cam = currentCam;
  const label = `${cam.name}, ${numericDate(new Date(`${rec.begin.slice(0, 10)}T00:00:00`))} ${rec.begin.slice(11, 16)}`;
  const q = new URLSearchParams({ camera: cam.id, file: rec.fileName, begin: rec.begin, end: rec.end, download: "1" });
  const abort = new AbortController();
  const box = downloadBox();
  const text = box.querySelector(".dl-text");
  const bar = box.querySelector(".dl-bar");
  const cancel = box.querySelector(".dl-cancel");
  download = { abort, box };
  downloadBtn.disabled = true;
  cancel.addEventListener("click", () => abort.abort());
  text.textContent = t("dlWaiting", { label });

  const finish = (msg, keep = 8000) => {
    download = null;
    downloadBtn.disabled = false;
    text.textContent = msg;
    cancel.remove();
    bar.remove();
    setTimeout(() => box.remove(), keep);
  };
  try {
    const res = await fetch(`/api/playback?${q}`, { signal: abort.signal });
    if (!res.ok || !res.body) throw new Error(t("errHubStatus", { status: res.status }));
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "recording.mp4";
    const chunks = [];
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (rec.size) {
        const f = Math.min(got / rec.size, 0.99);
        bar.value = f;
        text.textContent = t("dlProgress", { label, percent: Math.round(f * 100), got: mbOf(got), total: mbOf(rec.size) });
      } else {
        text.textContent = t("dlBytes", { label, got: mbOf(got) });
      }
    }
    if (!got) throw new Error(t("errNoVideo"));
    const blob = new Blob(chunks, { type: "video/mp4" });
    chunks.length = 0; // release chunk references immediately to lower peak RAM
    const url = URL.createObjectURL(blob);
    clickDownload(url, name);
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    finish(t("dlSaved", { name }));
  } catch (e) {
    finish(abort.signal.aborted ? t("dlCancelled", { label }) : t("dlFailed", { reason: e.message }), 15000);
  }
});

saveBtn.addEventListener("click", () => {
  const stream = streamFor(currentCam, "main");
  const now = new Date();
  const time = `${isoDate(now)}_${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
  const name = `${currentCam.name.replace(/[^A-Za-z0-9_-]+/g, "_")}_${time}.jpg`;
  clickDownload(`/go2rtc/api/frame.jpeg?src=${encodeURIComponent(stream)}`, name);
});

// Abort controller for the playback download currently in progress, so that
// switching segment or closing the viewer stops the NVR transfer.
let playbackAbort = null;

function stopPlayback() {
  playbackAbort?.abort();
  playbackAbort = null;
}

/** Feed the hub's fragmented-MP4 stream into <video> through MediaSource.
 *  A plain <video src> can't know the length of a stream with no duration
 *  (it shows a few seconds then stops); MSE lets us declare the real
 *  segment length and append data as the NVR delivers it. */
async function streamIntoVideo(video, url, msg) {
  stopPlayback();
  const abort = new AbortController();
  playbackAbort = abort;
  let res;
  try {
    res = await fetch(url, { signal: abort.signal });
  } catch {
    return; // aborted
  }
  if (!res.ok) {
    msg.textContent = t("cantPlayHub", { status: res.status });
    return;
  }
  const codec = res.headers.get("x-codec") || "avc1.640033";
  const duration = Number(res.headers.get("x-duration")) || 300;
  const mime = `video/mp4; codecs="${codec}"`;
  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS || !MS.isTypeSupported(mime)) {
    abort.abort();
    msg.textContent = codec.startsWith("hvc1") ? t("noH265") : t("noCodec", { codec });
    return;
  }

  const ms = new MS();
  video.disableRemotePlayback = true; // required for ManagedMediaSource
  const objUrl = URL.createObjectURL(ms);
  video.src = objUrl;
  await new Promise((r) => ms.addEventListener("sourceopen", r, { once: true }));
  URL.revokeObjectURL(objUrl);
  ms.duration = duration;
  const sb = ms.addSourceBuffer(mime);
  const updated = () => new Promise((r) => sb.addEventListener("updateend", r, { once: true }));

  video.play().catch(() => (msg.textContent = t("pressPlay")));

  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (abort.signal.aborted || ms.readyState !== "open") return;
      // Keep memory bounded on phones: drop video more than 2 minutes behind
      // (the seek bar can go back that far).
      const behind = video.currentTime - 120;
      if (sb.buffered.length && sb.buffered.start(0) < behind) {
        sb.remove(0, behind);
        await updated();
      }
      try {
        sb.appendBuffer(value);
        await updated();
      } catch (err) {
        if (err.name !== "QuotaExceededError") throw err;
        // Buffer full: wait for playback to catch up, then retry once.
        await new Promise((r) => setTimeout(r, 1000));
        sb.remove(0, Math.max(0, video.currentTime - 5));
        await updated();
        sb.appendBuffer(value);
        await updated();
      }
    }
    if (ms.readyState === "open") ms.endOfStream();
  } catch (err) {
    if (!abort.signal.aborted) msg.textContent = t("playbackStopped", { reason: err.message });
  }
}

async function init() {
  date = localToday();
  renderDays();
  renderHours(false);
  try {
    const sourcesRes = await sourcesReq;
    if (sourcesRes.status === 401) {
      location.replace("/login.html");
      return;
    }
    if (!sourcesRes.ok) throw new Error(`HTTP ${sourcesRes.status}`);
    const [sources, health] = await Promise.all([sourcesRes.json(), healthReq, playerReq]);
    cameras = sources.flatMap((s) => s.cameras);
    statusEl.textContent = t(health.secure ? "awayEncrypted" : "onHomeNetwork");
    if (!cameras.length) {
      statusEl.textContent = t("noCameras");
      grid.setAttribute("aria-busy", "false");
      return;
    }
    selectCamera(cameras[0]);
    grid.replaceChildren(...cameras.slice(1).map(makeTile));
    grid.setAttribute("aria-busy", "false");
  } catch (err) {
    statusEl.textContent = t("cantReachHub");
    console.error(err);
  }
}

if ("serviceWorker" in navigator)
  navigator.serviceWorker.register("/sw.js").catch(() => {});

init();

// Fullscreen the stage, controls included. On Android, also rotate to
// landscape while fullscreen; unsupported browsers just skip that.
$("fullscreen").addEventListener("click", async () => {
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
    return;
  }
  try {
    await stage.requestFullscreen({ navigationUI: "hide" });
    await screen.orientation?.lock?.("landscape").catch(() => {});
  } catch {
    // Fallback: native fullscreen of the <video> element itself.
    mount.querySelector("video")?.requestFullscreen?.().catch(() => {});
  }
});
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) screen.orientation?.unlock?.();
});
