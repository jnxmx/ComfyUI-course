import { exportResolveZip, exportTimelineMp4, resetFFmpeg } from "./exporter.js?v=6";

const API_BASE = "https://ensad-finals-api.yakushev-course.workers.dev";
const PIN_STORAGE_KEY = "ensad_pin";

const state = {
  pin: localStorage.getItem(PIN_STORAGE_KEY) || "",
  projects: [],
  activeSlug: "",
  clips: [],
  audios: [],
  clipsByPath: new Map(),
  audiosByPath: new Map(),
  metaCache: new Map(), // path -> { duration, thumb, width, height }
  mediaBlobCache: new Map(), // path -> { blob, objectUrl }
  mediaFetchInFlight: new Map(), // path -> Promise<string>
  timeline: {
    clipTrackMuted: false,
    clips: [],
    bgAudio: null,
    updatedAt: 0,
  },
  selectedClipId: null,
  zoomPct: 100, // 100 = 30s window, 0 = max(120s, full timeline)
  isPlaying: false,
  loopPreview: true,
  currentTime: 0,
  activeSegmentIdx: -1,
  activeSlot: 0, // 0 = playerA, 1 = playerB
  rafId: null,
  saveTimer: null,
  exportAbort: null,
};

// DOM Elements
const el = {
  pinOverlay: document.getElementById("pin-overlay"),
  pinForm: document.getElementById("pin-form"),
  pinInput: document.getElementById("pin-input"),
  pinError: document.getElementById("pin-error"),
  app: document.getElementById("app"),
  projectTabs: document.getElementById("project-tabs"),
  saveStatus: document.getElementById("save-status"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnLock: document.getElementById("btn-lock"),
  btnExportResolve: document.getElementById("btn-export-resolve"),
  btnExport: document.getElementById("btn-export"),

  clipsCount: document.getElementById("clips-count"),
  clipDropzone: document.getElementById("clip-dropzone"),
  clipFileInput: document.getElementById("clip-file-input"),
  clipUploadStatus: document.getElementById("clip-upload-status"),
  clipUploadLabel: document.getElementById("clip-upload-label"),
  clipUploadPct: document.getElementById("clip-upload-pct"),
  clipUploadFill: document.getElementById("clip-upload-fill"),
  clipsList: document.getElementById("clips-list"),

  btnUploadAudio: document.getElementById("btn-upload-audio"),
  audioFileInput: document.getElementById("audio-file-input"),
  audioUploadStatus: document.getElementById("audio-upload-status"),
  audioUploadLabel: document.getElementById("audio-upload-label"),
  audioUploadPct: document.getElementById("audio-upload-pct"),
  audioUploadFill: document.getElementById("audio-upload-fill"),
  audiosList: document.getElementById("audios-list"),

  previewStage: document.getElementById("preview-stage"),
  playerA: document.getElementById("player-a"),
  playerB: document.getElementById("player-b"),
  bgAudioEl: document.getElementById("bg-audio-el"),
  previewEmpty: document.getElementById("preview-empty"),
  previewBuffering: document.getElementById("preview-buffering"),
  btnToStart: document.getElementById("btn-to-start"),
  btnPlay: document.getElementById("btn-play"),
  btnLoop: document.getElementById("btn-loop"),
  timecode: document.getElementById("timecode"),

  inspectorEmpty: document.getElementById("inspector-empty"),
  inspectorBody: document.getElementById("inspector-body"),
  inspName: document.getElementById("insp-name"),
  inspMeta: document.getElementById("insp-meta"),
  inspTrimStart: document.getElementById("insp-trim-start"),
  inspTrimStartNum: document.getElementById("insp-trim-start-num"),
  inspTrimEnd: document.getElementById("insp-trim-end"),
  inspTrimEndNum: document.getElementById("insp-trim-end-num"),
  inspMuteClip: document.getElementById("insp-mute-clip"),
  inspResetTrim: document.getElementById("insp-reset-trim"),
  inspDuplicate: document.getElementById("insp-duplicate"),
  inspRemove: document.getElementById("insp-remove"),

  tlSummary: document.getElementById("tl-summary"),
  tlZoom: document.getElementById("tl-zoom"),
  tlZoomLabel: document.getElementById("tl-zoom-label"),
  btnZoomFit: document.getElementById("btn-zoom-fit"),
  timelineScroll: document.getElementById("timeline-scroll"),
  timelineGrid: document.getElementById("timeline-grid"),
  timelineRuler: document.getElementById("timeline-ruler"),
  rulerTicks: document.getElementById("ruler-ticks"),
  trackV1: document.getElementById("track-v1"),
  trackA1: document.getElementById("track-a1"),
  btnMuteAllClips: document.getElementById("btn-mute-all-clips"),
  btnBgMute: document.getElementById("btn-bg-mute"),
  btnBgLoop: document.getElementById("btn-bg-loop"),
  bgVolume: document.getElementById("bg-volume"),
  playhead: document.getElementById("playhead"),

  exportModal: document.getElementById("export-modal"),
  exportModalTitle: document.getElementById("export-modal-title"),
  exportStep: document.getElementById("export-step"),
  exportProgressFill: document.getElementById("export-progress-fill"),
  exportLog: document.getElementById("export-log"),
  exportPct: document.getElementById("export-pct"),
  exportResolveGuide: document.getElementById("export-resolve-guide"),
  btnExportCancel: document.getElementById("btn-export-cancel"),
};

// Utilities
function cleanDisplayName(filename) {
  return filename.replace(/^\d{13}-/, "");
}

function formatSize(bytes) {
  if (!bytes) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(sec) {
  const s = Math.max(0, sec || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

function makeId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// API Helpers
async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.pin) {
    headers.set("X-Access-Pin", state.pin);
  }
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function uploadWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("X-Access-Pin", state.pin);
    xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // ignore
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.send(file);
  });
}

// Metadata & Thumbnail Extraction
function probeVideoMeta(item) {
  if (state.metaCache.has(item.path)) return;
  state.metaCache.set(item.path, { pending: true, duration: 0, thumb: null });

  const v = document.createElement("video");
  v.crossOrigin = "anonymous";
  v.muted = true;
  v.playsInline = true;
  v.preload = "metadata";

  let finished = false;
  const cleanup = () => {
    v.removeAttribute("src");
    v.load();
  };

  v.onloadedmetadata = () => {
    const dur = Number.isFinite(v.duration) ? v.duration : 7;
    const seekTime = Math.min(0.25, Math.max(0, dur * 0.1));
    state.metaCache.set(item.path, {
      duration: dur,
      width: v.videoWidth,
      height: v.videoHeight,
      thumb: null,
    });
    item.duration = dur;
    renderAll();
    v.currentTime = seekTime;
  };

  v.onseeked = () => {
    if (finished) return;
    finished = true;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 96;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(v, 0, 0, 96, 96);
      const thumb = canvas.toDataURL("image/jpeg", 0.72);
      const prev = state.metaCache.get(item.path) || {};
      state.metaCache.set(item.path, { ...prev, thumb });
      renderMediaBin();
      renderTimeline();
    } catch {
      // ignore canvas taint if any
    } finally {
      cleanup();
    }
  };

  v.onerror = () => {
    cleanup();
  };

  v.src = state.mediaBlobCache.get(item.path)?.objectUrl || item.url;
}

// Local In-Memory Blob Cache for Zero-Stutter Playback & Instant Export
function clearMediaBlobCache() {
  for (const entry of state.mediaBlobCache.values()) {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {
      // ignore
    }
  }
  state.mediaBlobCache.clear();
  state.mediaFetchInFlight.clear();
  for (const mediaEl of [el.playerA, el.playerB, el.bgAudioEl]) {
    mediaEl.pause();
    mediaEl.removeAttribute("src");
    mediaEl.dataset.loadedUrl = "";
    mediaEl.load();
  }
}

async function ensureMediaCached(path, remoteUrl) {
  const existing = state.mediaBlobCache.get(path);
  if (existing) return existing.objectUrl;
  if (state.mediaFetchInFlight.has(path)) {
    return state.mediaFetchInFlight.get(path);
  }

  const expectedSlug = state.activeSlug;
  const promise = (async () => {
    try {
      const res = await fetch(remoteUrl, { mode: "cors" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      if (state.activeSlug !== expectedSlug) {
        URL.revokeObjectURL(objectUrl);
        return remoteUrl;
      }
      state.mediaBlobCache.set(path, { blob, objectUrl });
      return objectUrl;
    } catch (err) {
      console.warn("Media prefetch failed, keeping streaming URL:", path, err);
      return remoteUrl;
    } finally {
      state.mediaFetchInFlight.delete(path);
    }
  })();

  state.mediaFetchInFlight.set(path, promise);
  return promise;
}

function getPlayableUrl(path, remoteUrl) {
  const cached = state.mediaBlobCache.get(path);
  if (cached) return cached.objectUrl;
  ensureMediaCached(path, remoteUrl);
  return remoteUrl;
}

async function prefetchTimelineMedia(slug) {
  const items = [];
  const seen = new Set();

  for (const tlClip of state.timeline.clips || []) {
    if (seen.has(tlClip.path) || state.mediaBlobCache.has(tlClip.path)) continue;
    const media = state.clipsByPath.get(tlClip.path);
    if (media) {
      seen.add(tlClip.path);
      items.push({ path: tlClip.path, url: media.url, kind: "clip" });
    }
  }
  if (state.timeline.bgAudio) {
    const bgPath = state.timeline.bgAudio.path;
    if (!seen.has(bgPath) && !state.mediaBlobCache.has(bgPath)) {
      const audio = state.audiosByPath.get(bgPath);
      if (audio) {
        seen.add(bgPath);
        items.push({ path: bgPath, url: audio.url, kind: "audio" });
      }
    }
  }

  if (items.length === 0) return;

  let done = 0;
  const total = items.length;
  setSaveBadge("saving", `Caching 0/${total}…`);

  let cursor = 0;
  const worker = async () => {
    while (cursor < total) {
      if (state.activeSlug !== slug) return;
      const item = items[cursor++];
      await ensureMediaCached(item.path, item.url);
      if (state.activeSlug !== slug) return;
      done++;
      setSaveBadge("saving", `Caching ${done}/${total}…`);
    }
  };

  await Promise.all([worker(), worker(), worker()]);
  if (state.activeSlug !== slug) return;

  // Upgrade audio element to blob URL if paused
  if (el.bgAudioEl.paused && state.timeline.bgAudio) {
    syncBgAudioElement();
  }
  // If paused, refresh standby preload with cached blob URL
  if (!state.isPlaying) {
    const { segments } = getSegments();
    if (state.activeSegmentIdx >= 0 && segments.length > 0) {
      preloadNextSegment(state.activeSegmentIdx + 1, segments);
    }
  }
  setSaveBadge("synced", "Synced");
}

// Timeline Computation
function getClipBounds(tlClip) {
  const meta = state.metaCache.get(tlClip.path);
  const srcDur = meta?.duration > 0 ? meta.duration : 7;
  const start = Math.max(0, Math.min(srcDur - 0.2, tlClip.trimStart || 0));
  const end =
    tlClip.trimEnd != null
      ? Math.max(start + 0.2, Math.min(srcDur, tlClip.trimEnd))
      : srcDur;
  const dur = Math.max(0.2, end - start);
  return { srcDur, start, end, dur };
}

function getSegments() {
  const segments = [];
  let cursor = 0;
  for (let i = 0; i < state.timeline.clips.length; i++) {
    const item = state.timeline.clips[i];
    const bounds = getClipBounds(item);
    segments.push({
      index: i,
      item,
      media: state.clipsByPath.get(item.path),
      startGlobal: cursor,
      endGlobal: cursor + bounds.dur,
      trimStart: bounds.start,
      trimEnd: bounds.end,
      ...bounds,
    });
    cursor += bounds.dur;
  }
  return { segments, totalDuration: cursor };
}

// Saving State
function setSaveBadge(status, text) {
  el.saveStatus.className = `status-pill ${status === "synced" ? "" : status}`;
  el.saveStatus.textContent = text;
}

function scheduleSaveTimeline() {
  setSaveBadge("saving", "Saving…");
  if (state.saveTimer) clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(async () => {
    try {
      await apiFetch(`/api/projects/${state.activeSlug}/timeline`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clipTrackMuted: state.timeline.clipTrackMuted,
          clips: state.timeline.clips,
          bgAudio: state.timeline.bgAudio,
        }),
      });
      setSaveBadge("synced", "Synced");
    } catch (err) {
      console.error(err);
      setSaveBadge("error", "Save failed");
    }
  }, 450);
}

// Auth & Init
async function unlockWithPin(pin) {
  state.pin = pin.trim();
  const res = await apiFetch("/api/auth/verify", { method: "POST" });
  localStorage.setItem(PIN_STORAGE_KEY, state.pin);
  state.projects = res.projects;
  el.pinOverlay.hidden = true;
  el.app.hidden = false;
  el.pinError.hidden = true;

  renderProjectTabs();
  const hashSlug = location.hash.replace(/^#/, "");
  const initial = state.projects.some((p) => p.slug === hashSlug)
    ? hashSlug
    : state.projects[0].slug;
  await switchProject(initial);
}

function lockApp() {
  pausePlayback();
  localStorage.removeItem(PIN_STORAGE_KEY);
  state.pin = "";
  el.app.hidden = true;
  el.pinOverlay.hidden = false;
  el.pinInput.value = "";
  el.pinInput.focus();
}

async function switchProject(slug) {
  pausePlayback();
  if (state.activeSlug && state.activeSlug !== slug) {
    clearMediaBlobCache();
  }
  state.activeSlug = slug;
  if (location.hash !== `#${slug}`) {
    history.replaceState(null, "", `#${slug}`);
  }
  state.selectedClipId = null;
  state.currentTime = 0;
  state.activeSegmentIdx = -1;
  renderProjectTabs();
  await loadProject(slug);
}

async function loadProject(slug) {
  setSaveBadge("saving", "Loading…");
  try {
    const data = await apiFetch(`/api/projects/${slug}`);
    if (state.activeSlug !== slug) return;

    state.clips = data.clips || [];
    state.audios = data.audios || [];
    state.clipsByPath = new Map(
      state.clips.map((c) => {
        const enriched = {
          ...c,
          displayName: cleanDisplayName(c.name),
          duration: state.metaCache.get(c.path)?.duration || 0,
        };
        return [c.path, enriched];
      })
    );
    state.audiosByPath = new Map(
      state.audios.map((a) => [
        a.path,
        { ...a, displayName: cleanDisplayName(a.name) },
      ])
    );

    state.timeline = data.timeline || {
      clipTrackMuted: false,
      clips: [],
      bgAudio: null,
      updatedAt: 0,
    };

    for (const c of state.clips) {
      probeVideoMeta(c);
    }

    syncBgAudioElement();
    renderAll();
    seekTo(0, false);
    setSaveBadge("synced", "Synced");
    prefetchTimelineMedia(slug);
  } catch (err) {
    console.error(err);
    setSaveBadge("error", "Load error");
    if (err.status === 401) {
      lockApp();
    }
  }
}

// Rendering
function renderAll() {
  renderMediaBin();
  renderInspector();
  renderTimeline();
  renderTransport();
}

function renderProjectTabs() {
  el.projectTabs.innerHTML = "";
  for (const proj of state.projects) {
    const btn = document.createElement("button");
    btn.className = `project-tab${proj.slug === state.activeSlug ? " active" : ""}`;
    btn.textContent = proj.name;
    btn.onclick = () => switchProject(proj.slug);
    el.projectTabs.appendChild(btn);
  }
}

function renderMediaBin() {
  el.clipsCount.textContent = String(state.clips.length);
  el.clipsList.innerHTML = "";

  if (state.clips.length === 0) {
    const empty = document.createElement("div");
    empty.className = "inspector-empty";
    empty.textContent = "No clips uploaded yet.";
    el.clipsList.appendChild(empty);
  } else {
    for (const clip of state.clips) {
      const meta = state.metaCache.get(clip.path);
      const card = document.createElement("div");
      card.className = "media-card";

      const thumb = document.createElement("img");
      thumb.className = "media-thumb";
      thumb.alt = "";
      if (meta?.thumb) thumb.src = meta.thumb;

      const info = document.createElement("div");
      info.className = "media-info";
      const nameEl = document.createElement("div");
      nameEl.className = "media-name";
      nameEl.title = cleanDisplayName(clip.name);
      nameEl.textContent = cleanDisplayName(clip.name);
      const subEl = document.createElement("div");
      subEl.className = "media-sub";
      const durText = meta?.duration > 0 ? `${meta.duration.toFixed(1)}s` : "…";
      subEl.textContent = `${durText} · ${formatSize(clip.size)}`;
      info.append(nameEl, subEl);

      const actions = document.createElement("div");
      actions.className = "media-actions";

      const addBtn = document.createElement("button");
      addBtn.className = "btn btn-small";
      addBtn.title = "Add clip to timeline";
      addBtn.textContent = "+";
      addBtn.onclick = () => addClipToTimeline(clip.path);

      const delBtn = document.createElement("button");
      delBtn.className = "btn btn-small btn-ghost";
      delBtn.title = "Delete file from storage";
      delBtn.textContent = "×";
      delBtn.onclick = () => handleDeleteFile(clip.path, cleanDisplayName(clip.name));

      actions.append(addBtn, delBtn);
      card.append(thumb, info, actions);
      el.clipsList.appendChild(card);
    }
  }

  // Audio list
  el.audiosList.innerHTML = "";
  if (state.audios.length === 0) {
    const empty = document.createElement("div");
    empty.className = "inspector-empty";
    empty.textContent = "No audio tracks uploaded.";
    el.audiosList.appendChild(empty);
  } else {
    for (const audio of state.audios) {
      const isActive = state.timeline.bgAudio?.path === audio.path;
      const card = document.createElement("div");
      card.className = `audio-card${isActive ? " active" : ""}`;

      const info = document.createElement("div");
      info.className = "media-info";
      const nameEl = document.createElement("div");
      nameEl.className = "media-name";
      nameEl.textContent = cleanDisplayName(audio.name);
      nameEl.title = cleanDisplayName(audio.name);
      const subEl = document.createElement("div");
      subEl.className = "media-sub";
      subEl.textContent = formatSize(audio.size);
      info.append(nameEl, subEl);

      const actions = document.createElement("div");
      actions.className = "media-actions";

      const useBtn = document.createElement("button");
      useBtn.className = `btn btn-small ${isActive ? "btn-primary" : ""}`;
      useBtn.textContent = isActive ? "Active" : "Use";
      useBtn.onclick = () => selectBgAudio(audio.path);

      const delBtn = document.createElement("button");
      delBtn.className = "btn btn-small btn-ghost";
      delBtn.textContent = "×";
      delBtn.title = "Delete audio file";
      delBtn.onclick = () => handleDeleteFile(audio.path, cleanDisplayName(audio.name));

      actions.append(useBtn, delBtn);
      card.append(info, actions);
      el.audiosList.appendChild(card);
    }
  }
}

function renderInspector() {
  const selected = state.timeline.clips.find(
    (c) => c.id === state.selectedClipId
  );
  if (!selected) {
    el.inspectorEmpty.hidden = false;
    el.inspectorBody.hidden = true;
    return;
  }

  el.inspectorEmpty.hidden = true;
  el.inspectorBody.hidden = false;

  const media = state.clipsByPath.get(selected.path);
  const { srcDur, start, end, dur } = getClipBounds(selected);

  el.inspName.textContent = media ? media.displayName : selected.path;
  el.inspMeta.textContent = `Source: ${srcDur.toFixed(1)}s · Used: ${dur.toFixed(1)}s`;

  el.inspTrimStart.max = String(Math.max(0.2, srcDur - 0.2));
  el.inspTrimStart.value = start.toFixed(1);
  el.inspTrimStartNum.max = el.inspTrimStart.max;
  el.inspTrimStartNum.value = start.toFixed(1);

  el.inspTrimEnd.min = String(Math.min(srcDur, start + 0.2).toFixed(1));
  el.inspTrimEnd.max = srcDur.toFixed(1);
  el.inspTrimEnd.value = end.toFixed(1);
  el.inspTrimEndNum.max = srcDur.toFixed(1);
  el.inspTrimEndNum.value = end.toFixed(1);

  el.inspMuteClip.setAttribute("aria-pressed", String(Boolean(selected.muted)));
  el.inspMuteClip.textContent = selected.muted
    ? "🔇 Clip Audio: Muted"
    : "🔊 Clip Audio: On";
}

function getZoomMetrics(totalDuration) {
  const scrollW = el.timelineScroll?.clientWidth || 900;
  const viewportW = Math.max(400, scrollW - 170);
  const minWin = 30;
  const maxWin = Math.max(120, Math.ceil((totalDuration || 0) + 4));
  const pct = Math.max(0, Math.min(100, state.zoomPct));
  const visibleSec = maxWin - (pct / 100) * (maxWin - minWin);
  const pxPerSec = viewportW / visibleSec;
  return { viewportW, minWin, maxWin, visibleSec, pxPerSec };
}

function renderTimeline() {
  const { segments, totalDuration } = getSegments();
  const { viewportW, visibleSec, pxPerSec } = getZoomMetrics(totalDuration);
  const trackWidthPx = Math.max(
    viewportW,
    Math.ceil(Math.max(totalDuration + 4, visibleSec) * pxPerSec)
  );

  el.tlSummary.textContent = `${segments.length} clip${segments.length === 1 ? "" : "s"} · ${totalDuration.toFixed(1)}s`;
  el.tlZoomLabel.textContent = `${Math.round(visibleSec)}s`;
  el.tlZoom.value = String(Math.round(state.zoomPct));
  el.btnExport.disabled = segments.length === 0;
  el.btnExportResolve.disabled = segments.length === 0;
  el.previewEmpty.hidden = segments.length > 0;

  // Global clip mute button
  el.btnMuteAllClips.setAttribute(
    "aria-pressed",
    String(Boolean(state.timeline.clipTrackMuted))
  );
  el.btnMuteAllClips.textContent = state.timeline.clipTrackMuted
    ? "🔇 Clips Muted"
    : "🔊 Clips Audio";

  // Ruler
  el.timelineRuler.style.width = `${trackWidthPx}px`;
  el.rulerTicks.innerHTML = "";
  const totalSecCeil = Math.ceil(trackWidthPx / pxPerSec);
  const step = pxPerSec >= 24 ? 2 : pxPerSec >= 10 ? 5 : pxPerSec >= 5 ? 10 : 15;
  for (let s = 0; s <= totalSecCeil; s += step) {
    const tick = document.createElement("div");
    tick.className = "ruler-tick";
    tick.style.left = `${s * pxPerSec}px`;
    tick.textContent = `${s}s`;
    el.rulerTicks.appendChild(tick);
  }

  // Track V1
  el.trackV1.style.width = `${trackWidthPx}px`;
  el.trackV1.innerHTML = "";
  if (segments.length === 0) {
    const empty = document.createElement("div");
    empty.className = "v1-empty";
    empty.textContent = "Click + on a clip in the Media Bin to place it here.";
    el.trackV1.appendChild(empty);
  } else {
    segments.forEach((seg, idx) => {
      const w = Math.max(8, seg.dur * pxPerSec);
      const block = document.createElement("div");
      block.className = `tl-clip${seg.item.id === state.selectedClipId ? " selected" : ""}${w < 90 ? " compact" : ""}${w < 46 ? " tiny" : ""}`;
      block.style.width = `${w}px`;
      block.draggable = true;
      block.dataset.index = String(idx);

      const meta = state.metaCache.get(seg.item.path);
      if (meta?.thumb) {
        const img = document.createElement("img");
        img.className = "tl-clip-thumb";
        img.src = meta.thumb;
        img.alt = "";
        block.appendChild(img);
      }

      const info = document.createElement("div");
      info.className = "tl-clip-meta";
      const title = document.createElement("div");
      title.className = "tl-clip-name";
      title.textContent = seg.media?.displayName || cleanDisplayName(seg.item.path);
      const dur = document.createElement("div");
      dur.className = "tl-clip-dur";
      dur.textContent = `${seg.dur.toFixed(1)}s`;
      info.append(title, dur);

      const muteBtn = document.createElement("button");
      muteBtn.className = `tl-clip-mute-btn${seg.item.muted || state.timeline.clipTrackMuted ? " muted" : ""}`;
      muteBtn.title = "Toggle clip audio mute";
      muteBtn.textContent = seg.item.muted || state.timeline.clipTrackMuted ? "🔇" : "🔊";
      muteBtn.onclick = (e) => {
        e.stopPropagation();
        seg.item.muted = !seg.item.muted;
        renderInspector();
        renderTimeline();
        applyActiveVideoMute();
        scheduleSaveTimeline();
      };

      block.append(info, muteBtn);

      block.onclick = (e) => {
        const rect = block.getBoundingClientRect();
        const offsetSec = Math.max(0, e.clientX - rect.left) / pxPerSec;
        const targetTime = Math.min(
          seg.endGlobal - 0.01,
          seg.startGlobal + offsetSec
        );
        state.selectedClipId = seg.item.id;
        renderInspector();
        renderTimeline();
        const wasPlaying = state.isPlaying;
        if (wasPlaying) pausePlayback();
        seekTo(targetTime, wasPlaying);
      };

      setupClipDrag(block, idx);
      el.trackV1.appendChild(block);
    });
  }

  // Track A1
  el.trackA1.style.width = `${trackWidthPx}px`;
  el.trackA1.innerHTML = "";
  const bg = state.timeline.bgAudio;
  el.btnBgMute.setAttribute("aria-pressed", String(Boolean(bg?.muted)));
  el.btnBgMute.textContent = bg?.muted ? "🔇" : "🔊";
  el.btnBgLoop.setAttribute("aria-pressed", String(bg ? Boolean(bg.loop) : true));
  el.bgVolume.value = String(bg?.volume ?? 0.8);

  if (!bg) {
    const empty = document.createElement("div");
    empty.className = "a1-empty";
    empty.textContent = "Optional: choose a background music track from the left bin.";
    el.trackA1.appendChild(empty);
  } else {
    const audioMeta = state.audiosByPath.get(bg.path);
    const bar = document.createElement("div");
    bar.className = `tl-audio-bar${bg.muted ? " muted" : ""}`;
    const barWidth = Math.max(
      140,
      Math.round(Math.max(totalDuration, 6) * pxPerSec)
    );
    bar.style.width = `${barWidth}px`;

    const info = document.createElement("div");
    info.className = "tl-audio-info";
    const name = document.createElement("span");
    name.className = "tl-audio-name";
    name.textContent = `🎵 ${audioMeta?.displayName || cleanDisplayName(bg.path)}`;

    const offsetWrap = document.createElement("label");
    offsetWrap.className = "tl-audio-offset";
    offsetWrap.textContent = "Start at (s):";
    const offsetInput = document.createElement("input");
    offsetInput.type = "number";
    offsetInput.step = "0.5";
    offsetInput.min = "0";
    offsetInput.className = "num-input";
    offsetInput.value = String(bg.offset || 0);
    offsetInput.onchange = () => {
      bg.offset = Math.max(0, Number(offsetInput.value) || 0);
      syncBgAudioElement();
      scheduleSaveTimeline();
    };
    offsetWrap.appendChild(offsetInput);
    info.append(name, offsetWrap);

    const removeBtn = document.createElement("button");
    removeBtn.className = "btn btn-small btn-ghost";
    removeBtn.textContent = "Remove";
    removeBtn.onclick = () => {
      state.timeline.bgAudio = null;
      syncBgAudioElement();
      renderMediaBin();
      renderTimeline();
      scheduleSaveTimeline();
    };

    bar.append(info, removeBtn);
    el.trackA1.appendChild(bar);
  }

  updatePlayhead();
}

function renderTransport() {
  const { totalDuration } = getSegments();
  el.timecode.textContent = `${formatTime(state.currentTime)} / ${formatTime(totalDuration)}`;
  el.btnPlay.textContent = state.isPlaying ? "⏸ Pause" : "▶ Play";
  el.btnLoop.setAttribute("aria-pressed", String(state.loopPreview));
}

function updatePlayhead() {
  const { totalDuration } = getSegments();
  if (totalDuration <= 0) {
    el.playhead.hidden = true;
    return;
  }
  el.playhead.hidden = false;
  const headerOffset = 170;
  const { pxPerSec } = getZoomMetrics(totalDuration);
  const t = Number.isFinite(state.currentTime) ? state.currentTime : 0;
  el.playhead.style.left = `${headerOffset + t * pxPerSec}px`;
}

// Drag & Drop Reorder on Timeline
let dragSourceIdx = null;
function setupClipDrag(block, idx) {
  block.addEventListener("dragstart", (e) => {
    dragSourceIdx = idx;
    block.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(idx));
  });

  block.addEventListener("dragend", () => {
    dragSourceIdx = null;
    block.classList.remove("dragging");
    document
      .querySelectorAll(".tl-clip")
      .forEach((n) => n.classList.remove("drop-before", "drop-after"));
  });

  block.addEventListener("dragover", (e) => {
    if (dragSourceIdx === null || dragSourceIdx === idx) return;
    e.preventDefault();
    const rect = block.getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    block.classList.toggle("drop-after", after);
    block.classList.toggle("drop-before", !after);
  });

  block.addEventListener("dragleave", () => {
    block.classList.remove("drop-before", "drop-after");
  });

  block.addEventListener("drop", (e) => {
    e.preventDefault();
    block.classList.remove("drop-before", "drop-after");
    if (dragSourceIdx === null || dragSourceIdx === idx) return;

    const rect = block.getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    const list = state.timeline.clips;
    const [moved] = list.splice(dragSourceIdx, 1);
    let targetIdx = idx;
    if (dragSourceIdx < idx) targetIdx--;
    if (after) targetIdx++;
    list.splice(targetIdx, 0, moved);

    dragSourceIdx = null;
    pausePlayback();
    renderTimeline();
    seekTo(0, false);
    scheduleSaveTimeline();
  });
}

// Timeline Mutations
function addClipToTimeline(path) {
  const meta = state.metaCache.get(path);
  const newClip = {
    id: makeId(),
    path,
    trimStart: 0,
    trimEnd: meta?.duration > 0 ? Math.round(meta.duration * 10) / 10 : null,
    muted: false,
  };
  state.timeline.clips.push(newClip);
  state.selectedClipId = newClip.id;
  const media = state.clipsByPath.get(path);
  if (media) ensureMediaCached(path, media.url);
  renderInspector();
  renderTimeline();
  if (state.timeline.clips.length === 1) {
    seekTo(0, false);
  }
  scheduleSaveTimeline();
}

function selectBgAudio(path) {
  const prev = state.timeline.bgAudio;
  state.timeline.bgAudio = {
    path,
    volume: prev?.volume ?? 0.8,
    offset: 0,
    muted: prev?.muted ?? false,
    loop: prev?.loop ?? true,
  };
  const audioMeta = state.audiosByPath.get(path);
  if (audioMeta) ensureMediaCached(path, audioMeta.url);
  syncBgAudioElement();
  renderMediaBin();
  renderTimeline();
  scheduleSaveTimeline();
}

async function handleDeleteFile(path, name) {
  if (!confirm(`Delete "${name}" permanently from Hugging Face storage?`)) {
    return;
  }
  try {
    setSaveBadge("saving", "Deleting…");
    await apiFetch(`/api/projects/${state.activeSlug}/files`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    await loadProject(state.activeSlug);
  } catch (err) {
    alert(`Failed to delete file: ${err.message}`);
    setSaveBadge("error", "Delete failed");
  }
}

// Dual-Video + Background Audio Playback Engine
function getPlayers() {
  return state.activeSlot === 0
    ? { active: el.playerA, standby: el.playerB }
    : { active: el.playerB, standby: el.playerA };
}

function applyActiveVideoMute() {
  const { segments } = getSegments();
  const seg = segments[state.activeSegmentIdx];
  const { active } = getPlayers();
  if (!seg) {
    active.muted = true;
    return;
  }
  active.muted = Boolean(state.timeline.clipTrackMuted || seg.item.muted);
}

function loadVideoInto(videoEl, url, seekTime, muted) {
  return new Promise((resolve) => {
    const needSrc = videoEl.dataset.loadedUrl !== url;
    videoEl.muted = muted;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      videoEl.removeEventListener("loadedmetadata", finishSeek);
      videoEl.removeEventListener("seeked", done);
      videoEl.removeEventListener("error", done);
      resolve();
    };
    const timer = setTimeout(done, 8000);

    const finishSeek = () => {
      if (Math.abs(videoEl.currentTime - seekTime) > 0.04) {
        videoEl.addEventListener("seeked", done, { once: true });
        try {
          videoEl.currentTime = seekTime;
        } catch {
          done();
        }
      } else {
        done();
      }
    };

    videoEl.addEventListener("error", done, { once: true });
    if (needSrc) {
      videoEl.dataset.loadedUrl = url;
      videoEl.src = url;
      videoEl.addEventListener("loadedmetadata", finishSeek, { once: true });
      videoEl.load();
    } else if (videoEl.readyState >= 1) {
      finishSeek();
    } else {
      videoEl.addEventListener("loadedmetadata", finishSeek, { once: true });
    }
  });
}

function preloadNextSegment(nextIdx, segments) {
  if (segments.length === 0) return;
  let targetIdx = nextIdx;
  if (targetIdx >= segments.length) {
    if (state.loopPreview && segments.length > 1) {
      targetIdx = 0;
    } else {
      return;
    }
  }
  const nextSeg = segments[targetIdx];
  if (!nextSeg?.media) return;
  const { standby } = getPlayers();
  const muted = Boolean(state.timeline.clipTrackMuted || nextSeg.item.muted);
  const srcUrl = getPlayableUrl(nextSeg.media.path, nextSeg.media.url);
  loadVideoInto(standby, srcUrl, nextSeg.trimStart, muted);
}

function syncBgAudioElement() {
  const bg = state.timeline.bgAudio;
  const audioMeta = bg ? state.audiosByPath.get(bg.path) : null;
  if (!bg || !audioMeta) {
    el.bgAudioEl.pause();
    el.bgAudioEl.removeAttribute("src");
    el.bgAudioEl.dataset.loadedUrl = "";
    return;
  }
  const srcUrl = getPlayableUrl(audioMeta.path, audioMeta.url);
  if (el.bgAudioEl.dataset.loadedUrl !== srcUrl) {
    el.bgAudioEl.dataset.loadedUrl = srcUrl;
    el.bgAudioEl.src = srcUrl;
    el.bgAudioEl.load();
  }
  el.bgAudioEl.volume = bg.volume ?? 0.8;
  el.bgAudioEl.muted = Boolean(bg.muted);
  el.bgAudioEl.loop = Boolean(bg.loop);
}

function seekBgAudio(globalTime) {
  const bg = state.timeline.bgAudio;
  if (!bg || !el.bgAudioEl.dataset.loadedUrl) return;
  let target = (bg.offset || 0) + globalTime;
  if (bg.loop && Number.isFinite(el.bgAudioEl.duration) && el.bgAudioEl.duration > 0) {
    target = target % el.bgAudioEl.duration;
  }
  if (Math.abs(el.bgAudioEl.currentTime - target) > 0.18) {
    try {
      el.bgAudioEl.currentTime = target;
    } catch {
      // ignore if metadata not loaded yet
    }
  }
}

async function seekTo(globalTime, autoPlay = false) {
  const { segments, totalDuration } = getSegments();
  if (segments.length === 0) {
    state.currentTime = 0;
    state.activeSegmentIdx = -1;
    el.playerA.classList.remove("active");
    el.playerB.classList.remove("active");
    el.bgAudioEl.pause();
    renderTransport();
    updatePlayhead();
    return;
  }

  const clamped = Math.max(0, Math.min(totalDuration - 0.001, globalTime));
  let idx = segments.findIndex(
    (s) => clamped >= s.startGlobal && clamped < s.endGlobal
  );
  if (idx === -1) idx = segments.length - 1;

  const seg = segments[idx];
  state.currentTime = clamped;
  state.activeSegmentIdx = idx;
  renderTransport();
  updatePlayhead();

  if (!seg.media) return;
  const rawLocal = seg.trimStart + (clamped - seg.startGlobal);
  const localTime = Number.isFinite(rawLocal) ? rawLocal : 0;
  const { active, standby } = getPlayers();
  active.classList.add("active");
  standby.classList.remove("active");

  el.previewBuffering.hidden = false;
  const srcUrl = getPlayableUrl(seg.media.path, seg.media.url);
  await loadVideoInto(
    active,
    srcUrl,
    localTime,
    Boolean(state.timeline.clipTrackMuted || seg.item.muted)
  );
  el.previewBuffering.hidden = true;

  preloadNextSegment(idx + 1, segments);
  seekBgAudio(clamped);

  if (autoPlay) {
    await startPlaybackLoop();
  }
}

async function startPlaybackLoop() {
  const { segments } = getSegments();
  if (segments.length === 0) return;

  if (state.activeSegmentIdx < 0 || state.activeSegmentIdx >= segments.length) {
    state.activeSegmentIdx = 0;
  }
  const initialSeg = segments[state.activeSegmentIdx];
  const { active, standby } = getPlayers();
  active.classList.add("active");
  standby.classList.remove("active");

  if (initialSeg?.media) {
    const initUrl = getPlayableUrl(initialSeg.media.path, initialSeg.media.url);
    if (active.dataset.loadedUrl !== initUrl) {
      await loadVideoInto(
        active,
        initUrl,
        initialSeg.trimStart,
        Boolean(state.timeline.clipTrackMuted || initialSeg.item.muted)
      );
    }
  }

  state.isPlaying = true;
  renderTransport();
  applyActiveVideoMute();

  try {
    await active.play();
  } catch (err) {
    console.warn("Video play blocked, retrying muted:", err);
    if (!active.muted) {
      active.muted = true;
      try {
        await active.play();
      } catch (err2) {
        console.warn("Muted video play also failed:", err2);
        pausePlayback();
        return;
      }
    } else {
      pausePlayback();
      return;
    }
  }
  if (state.timeline.bgAudio && el.bgAudioEl.dataset.loadedUrl) {
    seekBgAudio(state.currentTime);
    el.bgAudioEl.play().catch(() => {});
  }

  const tick = async () => {
    if (!state.isPlaying) return;
    const { segments: curSegs } = getSegments();
    const seg = curSegs[state.activeSegmentIdx];
    if (!seg) {
      pausePlayback();
      return;
    }

    const { active: curVideo, standby: nextVideo } = getPlayers();
    const localTime = curVideo.currentTime;
    state.currentTime = Math.min(
      seg.endGlobal,
      seg.startGlobal + Math.max(0, localTime - seg.trimStart)
    );
    renderTransport();
    updatePlayhead();

    if (localTime >= seg.trimEnd - 0.035 || curVideo.ended) {
      const nextIdx = state.activeSegmentIdx + 1;
      if (nextIdx < curSegs.length || (state.loopPreview && curSegs.length > 0)) {
        // Single-clip loop in place (zero reload, zero flicker)
        if (curSegs.length === 1 && state.loopPreview) {
          curVideo.currentTime = seg.trimStart;
          state.currentTime = 0;
          seekBgAudio(0);
          renderTransport();
          updatePlayhead();
          curVideo.play().catch(() => {});
          state.rafId = requestAnimationFrame(tick);
          return;
        }

        curVideo.pause();
        const targetIdx = nextIdx < curSegs.length ? nextIdx : 0;
        const nextSeg = curSegs[targetIdx];
        state.activeSegmentIdx = targetIdx;
        state.activeSlot = state.activeSlot === 0 ? 1 : 0;
        if (targetIdx === 0) {
          state.currentTime = 0;
          seekBgAudio(0);
        }

        nextVideo.classList.add("active");
        curVideo.classList.remove("active");
        nextVideo.muted = Boolean(
          state.timeline.clipTrackMuted || nextSeg.item.muted
        );

        const nextUrl = getPlayableUrl(nextSeg.media.path, nextSeg.media.url);
        if (nextVideo.dataset.loadedUrl !== nextUrl) {
          await loadVideoInto(
            nextVideo,
            nextUrl,
            nextSeg.trimStart,
            nextVideo.muted
          );
        } else if (Math.abs(nextVideo.currentTime - nextSeg.trimStart) > 0.08) {
          nextVideo.currentTime = nextSeg.trimStart;
        }
        try {
          await nextVideo.play();
        } catch {
          // ignore
        }
        preloadNextSegment(targetIdx + 1, curSegs);
      } else {
        curVideo.pause();
        pausePlayback();
        await seekTo(0, false);
        return;
      }
    }

    state.rafId = requestAnimationFrame(tick);
  };

  if (state.rafId) cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(tick);
}

function pausePlayback() {
  state.isPlaying = false;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  el.playerA.pause();
  el.playerB.pause();
  el.bgAudioEl.pause();
  renderTransport();
}

// File Upload Handling
async function uploadFiles(files, kind) {
  if (!files || files.length === 0) return;
  const isAudio = kind === "audio";
  const statusBox = isAudio ? el.audioUploadStatus : el.clipUploadStatus;
  const labelEl = isAudio ? el.audioUploadLabel : el.clipUploadLabel;
  const pctEl = isAudio ? el.audioUploadPct : el.clipUploadPct;
  const fillEl = isAudio ? el.audioUploadFill : el.clipUploadFill;

  statusBox.hidden = false;
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file.size > 50 * 1024 * 1024) {
        alert(`"${file.name}" exceeds the 50 MB limit.`);
        continue;
      }
      labelEl.textContent = `Uploading (${i + 1}/${files.length}): ${file.name}`;
      pctEl.textContent = "0%";
      fillEl.style.width = "0%";

      await uploadWithProgress(
        `${API_BASE}/api/projects/${state.activeSlug}/upload?kind=${kind}`,
        file,
        (pct) => {
          pctEl.textContent = `${pct}%`;
          fillEl.style.width = `${pct}%`;
        }
      );
    }
    await loadProject(state.activeSlug);
  } catch (err) {
    alert(`Upload failed: ${err.message}`);
  } finally {
    statusBox.hidden = true;
  }
}

// Event Listeners
el.pinForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  el.pinError.hidden = true;
  try {
    await unlockWithPin(el.pinInput.value);
  } catch (err) {
    el.pinError.textContent =
      err.status === 401 ? "Incorrect PIN. Try again." : err.message;
    el.pinError.hidden = false;
  }
});

el.btnLock.onclick = lockApp;
el.btnRefresh.onclick = () => loadProject(state.activeSlug);

// Dropzone & File Inputs
el.clipDropzone.onclick = () => el.clipFileInput.click();
el.clipDropzone.onkeydown = (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    el.clipFileInput.click();
  }
};
el.clipDropzone.ondragover = (e) => {
  e.preventDefault();
  el.clipDropzone.classList.add("dragover");
};
el.clipDropzone.ondragleave = () => el.clipDropzone.classList.remove("dragover");
el.clipDropzone.ondrop = (e) => {
  e.preventDefault();
  el.clipDropzone.classList.remove("dragover");
  uploadFiles(Array.from(e.dataTransfer.files), "clip");
};
el.clipFileInput.onchange = () => {
  uploadFiles(Array.from(el.clipFileInput.files), "clip");
  el.clipFileInput.value = "";
};

el.btnUploadAudio.onclick = () => el.audioFileInput.click();
el.audioFileInput.onchange = () => {
  uploadFiles(Array.from(el.audioFileInput.files), "audio");
  el.audioFileInput.value = "";
};

// Transport
el.previewStage.onclick = () => {
  if (state.timeline.clips.length > 0) {
    el.btnPlay.click();
  }
};

el.btnPlay.onclick = async () => {
  if (state.isPlaying) {
    pausePlayback();
  } else {
    if (state.activeSegmentIdx === -1) {
      await seekTo(0, true);
    } else {
      await startPlaybackLoop();
    }
  }
};

el.btnToStart.onclick = () => {
  const wasPlaying = state.isPlaying;
  pausePlayback();
  seekTo(0, wasPlaying);
};

el.btnLoop.onclick = () => {
  state.loopPreview = !state.loopPreview;
  renderTransport();
};

// Zoom Controls (30s -> 2min / full)
el.tlZoom.oninput = () => {
  state.zoomPct = Number(el.tlZoom.value);
  renderTimeline();
};

el.btnZoomFit.onclick = () => {
  const { totalDuration } = getSegments();
  const { minWin, maxWin } = getZoomMetrics(totalDuration);
  const targetWin = Math.max(minWin, Math.min(maxWin, Math.ceil(totalDuration + 2)));
  state.zoomPct =
    maxWin <= minWin ? 100 : ((maxWin - targetWin) / (maxWin - minWin)) * 100;
  renderTimeline();
};

let resizeTimer = null;
window.addEventListener("resize", () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!el.app.hidden) renderTimeline();
  }, 100);
});

// Ruler Scrubbing (click + drag)
function scrubFromEvent(e) {
  const { totalDuration } = getSegments();
  const { pxPerSec } = getZoomMetrics(totalDuration);
  const rect = el.timelineRuler.getBoundingClientRect();
  const x = Math.max(0, e.clientX - rect.left);
  return x / pxPerSec;
}

el.timelineRuler.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const wasPlaying = state.isPlaying;
  pausePlayback();
  seekTo(scrubFromEvent(e), false);

  const onMove = (moveEvt) => {
    seekTo(scrubFromEvent(moveEvt), false);
  };
  const onUp = (upEvt) => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (wasPlaying) {
      seekTo(scrubFromEvent(upEvt), true);
    }
  };

  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
});

// Track V1 & A1 Controls
el.btnMuteAllClips.onclick = () => {
  state.timeline.clipTrackMuted = !state.timeline.clipTrackMuted;
  applyActiveVideoMute();
  renderTimeline();
  scheduleSaveTimeline();
};

el.btnBgMute.onclick = () => {
  if (!state.timeline.bgAudio) return;
  state.timeline.bgAudio.muted = !state.timeline.bgAudio.muted;
  syncBgAudioElement();
  renderTimeline();
  scheduleSaveTimeline();
};

el.btnBgLoop.onclick = () => {
  if (!state.timeline.bgAudio) return;
  state.timeline.bgAudio.loop = !state.timeline.bgAudio.loop;
  syncBgAudioElement();
  renderTimeline();
  scheduleSaveTimeline();
};

el.bgVolume.oninput = () => {
  if (!state.timeline.bgAudio) return;
  state.timeline.bgAudio.volume = Number(el.bgVolume.value);
  syncBgAudioElement();
};
el.bgVolume.onchange = () => {
  if (!state.timeline.bgAudio) return;
  scheduleSaveTimeline();
};

// Inspector Controls
function updateSelectedTrim(newStart, newEnd) {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const meta = state.metaCache.get(clip.path);
  const srcDur = meta?.duration > 0 ? meta.duration : 7;

  const s = Math.max(0, Math.min(srcDur - 0.2, newStart));
  const e = Math.max(s + 0.2, Math.min(srcDur, newEnd));
  clip.trimStart = Math.round(s * 10) / 10;
  clip.trimEnd = Math.round(e * 10) / 10;

  renderInspector();
  renderTimeline();
  renderTransport();
  scheduleSaveTimeline();
}

el.inspTrimStart.oninput = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const { end } = getClipBounds(clip);
  updateSelectedTrim(Number(el.inspTrimStart.value), end);
};
el.inspTrimStartNum.onchange = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const { end } = getClipBounds(clip);
  updateSelectedTrim(Number(el.inspTrimStartNum.value), end);
};
el.inspTrimEnd.oninput = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const { start } = getClipBounds(clip);
  updateSelectedTrim(start, Number(el.inspTrimEnd.value));
};
el.inspTrimEndNum.onchange = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const { start } = getClipBounds(clip);
  updateSelectedTrim(start, Number(el.inspTrimEndNum.value));
};

el.inspMuteClip.onclick = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  clip.muted = !clip.muted;
  applyActiveVideoMute();
  renderInspector();
  renderTimeline();
  scheduleSaveTimeline();
};

el.inspResetTrim.onclick = () => {
  const clip = state.timeline.clips.find((c) => c.id === state.selectedClipId);
  if (!clip) return;
  const meta = state.metaCache.get(clip.path);
  clip.trimStart = 0;
  clip.trimEnd = meta?.duration > 0 ? Math.round(meta.duration * 10) / 10 : null;
  renderInspector();
  renderTimeline();
  scheduleSaveTimeline();
};

el.inspDuplicate.onclick = () => {
  const idx = state.timeline.clips.findIndex(
    (c) => c.id === state.selectedClipId
  );
  if (idx === -1) return;
  const copy = { ...state.timeline.clips[idx], id: makeId() };
  state.timeline.clips.splice(idx + 1, 0, copy);
  state.selectedClipId = copy.id;
  renderInspector();
  renderTimeline();
  scheduleSaveTimeline();
};

function removeSelectedClip() {
  const idx = state.timeline.clips.findIndex(
    (c) => c.id === state.selectedClipId
  );
  if (idx === -1) return;
  pausePlayback();
  state.timeline.clips.splice(idx, 1);
  state.selectedClipId = null;
  renderInspector();
  renderTimeline();
  seekTo(0, false);
  scheduleSaveTimeline();
}
el.inspRemove.onclick = removeSelectedClip;

// Export Helpers (MP4 + DaVinci Resolve ZIP)
async function runExportTask(
  title,
  initialStep,
  runner,
  { showResolveGuide = false, keepOpenOnComplete = false } = {}
) {
  pausePlayback();
  const controller = new AbortController();
  state.exportAbort = controller;

  el.exportModalTitle.textContent = title;
  el.exportResolveGuide.hidden = !showResolveGuide;
  el.btnExportCancel.textContent = "Cancel";
  el.btnExportCancel.className = "btn btn-ghost";
  el.exportModal.hidden = false;
  el.exportProgressFill.style.width = "0%";
  el.exportPct.textContent = "0%";
  el.exportStep.textContent = initialStep;
  el.exportLog.textContent = "";

  try {
    await runner(controller.signal, ({ step, pct, log }) => {
      if (step) el.exportStep.textContent = step;
      if (typeof pct === "number") {
        el.exportPct.textContent = `${pct}%`;
        el.exportProgressFill.style.width = `${pct}%`;
      }
      if (log) el.exportLog.textContent = log;
    });
    if (keepOpenOnComplete) {
      el.exportStep.textContent = "Archive téléchargée ! Suivez les étapes ci-dessous :";
      el.btnExportCancel.textContent = "Fermer";
      el.btnExportCancel.className = "btn btn-primary";
    } else {
      setTimeout(() => {
        el.exportModal.hidden = true;
      }, 800);
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      alert(`Export failed: ${err.message}`);
    }
    el.exportModal.hidden = true;
  } finally {
    state.exportAbort = null;
  }
}

el.btnExport.onclick = () =>
  runExportTask("Exporting Stitched MP4", "Starting export…", (signal, onStatus) =>
    exportTimelineMp4({
      projectSlug: state.activeSlug,
      timeline: state.timeline,
      clipsByPath: state.clipsByPath,
      audiosByPath: state.audiosByPath,
      mediaBlobCache: state.mediaBlobCache,
      signal,
      onStatus,
    })
  );

el.btnExportResolve.onclick = () => {
  const proj = state.projects.find((p) => p.slug === state.activeSlug);
  return runExportTask(
    "Préparation de l'archive DaVinci Resolve",
    "Préparation des médias et du fichier FCPXML (1024×1024 · 24 fps)…",
    (signal, onStatus) =>
      exportResolveZip({
        projectSlug: state.activeSlug,
        projectName: proj?.name || state.activeSlug,
        timeline: state.timeline,
        clipsByPath: state.clipsByPath,
        audiosByPath: state.audiosByPath,
        mediaBlobCache: state.mediaBlobCache,
        metaCache: state.metaCache,
        signal,
        onStatus,
      }),
    { showResolveGuide: true, keepOpenOnComplete: true }
  );
};

el.btnExportCancel.onclick = () => {
  if (state.exportAbort) {
    state.exportAbort.abort();
    resetFFmpeg();
  }
  el.exportModal.hidden = true;
};

// Keyboard Shortcuts
document.addEventListener("keydown", (e) => {
  const tag = (e.target?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (el.app.hidden || !el.exportModal.hidden) return;

  if (e.code === "Space") {
    e.preventDefault();
    el.btnPlay.click();
  } else if (e.code === "Delete" || e.code === "Backspace") {
    if (state.selectedClipId) {
      e.preventDefault();
      removeSelectedClip();
    }
  }
});

// Boot
(async function boot() {
  if (state.pin) {
    try {
      await unlockWithPin(state.pin);
      return;
    } catch {
      localStorage.removeItem(PIN_STORAGE_KEY);
      state.pin = "";
    }
  }
  el.pinOverlay.hidden = false;
  el.pinInput.focus();
})();
