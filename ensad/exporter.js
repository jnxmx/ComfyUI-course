let ffmpegInstance = null;
let ffmpegLoaded = false;
let activeLogHandler = null;
let activeProgressHandler = null;

const CORE_CDN_BASE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm";

async function getFFmpeg() {
  if (!ffmpegInstance) {
    const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
      import("./vendor/ffmpeg/index.js"),
      import("./vendor/util/index.js"),
    ]);
    const ff = new FFmpeg();
    ff.on("log", ({ message }) => {
      if (activeLogHandler) activeLogHandler(message);
    });
    ff.on("progress", ({ progress }) => {
      if (activeProgressHandler && Number.isFinite(progress)) {
        activeProgressHandler(Math.max(0, Math.min(1, progress)));
      }
    });
    const coreURL = await toBlobURL(`${CORE_CDN_BASE}/ffmpeg-core.js`, "text/javascript");
    const wasmURL = await toBlobURL(`${CORE_CDN_BASE}/ffmpeg-core.wasm`, "application/wasm");
    await ff.load({ coreURL, wasmURL });
    ffmpegInstance = ff;
    ffmpegLoaded = true;
  }
  return ffmpegInstance;
}

export function resetFFmpeg() {
  activeLogHandler = null;
  activeProgressHandler = null;
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
  }
  ffmpegInstance = null;
  ffmpegLoaded = false;
}

async function fetchBytes(url, signal) {
  const res = await fetch(url, { mode: "cors", signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch media (${res.status}): ${url}`);
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

function getExt(path, fallback) {
  const idx = path.lastIndexOf(".");
  if (idx === -1) return fallback;
  return path.slice(idx).toLowerCase();
}

function parseDurationFromLogs(logs) {
  for (const line of logs) {
    const m = line.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) {
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
  }
  return 5;
}

async function readMediaBytes(path, url, mediaBlobCache, signal) {
  const cached = mediaBlobCache?.get(path);
  if (cached?.blob) {
    return new Uint8Array(await cached.blob.arrayBuffer());
  }
  return fetchBytes(url, signal);
}

async function safeDelete(ff, name) {
  try {
    await ff.deleteFile(name);
  } catch {
    // ignore
  }
}

export async function exportTimelineMp4({
  projectSlug,
  timeline,
  clipsByPath,
  audiosByPath,
  mediaBlobCache,
  onStatus,
  signal,
}) {
  if (!timeline.clips || timeline.clips.length === 0) {
    throw new Error("Timeline is empty.");
  }

  onStatus({
    step: "Loading FFmpeg WASM engine…",
    pct: 4,
    log: "Downloading ffmpeg-core.wasm (~31 MB, cached by browser)",
  });
  const ff = await getFFmpeg();

  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError");
  }

  const createdFiles = new Set();
  try {
    const uniqueClipPaths = [...new Set(timeline.clips.map((c) => c.path))];
    const hasBgAudio = Boolean(
      timeline.bgAudio &&
        !timeline.bgAudio.muted &&
        audiosByPath.has(timeline.bgAudio.path)
    );

    const allMp4 = uniqueClipPaths.every((p) => getExt(p, "") === ".mp4");
    const anyTrimmed = timeline.clips.some((c) => {
      const meta = clipsByPath.get(c.path);
      const dur = meta?.duration || 0;
      const startTrimmed = (c.trimStart || 0) > 0.05;
      const endTrimmed =
        c.trimEnd != null && dur > 0 && c.trimEnd < dur - 0.05;
      return startTrimmed || endTrimmed;
    });
    const allClipsMuted =
      timeline.clipTrackMuted || timeline.clips.every((c) => c.muted);
    const noClipsMuted =
      !timeline.clipTrackMuted && timeline.clips.every((c) => !c.muted);

    // 1. Fast stream-copy path (only when no trims, no bg audio, all MP4, uniform mute state)
    if (!hasBgAudio && allMp4 && !anyTrimmed && (allClipsMuted || noClipsMuted)) {
      const localClipName = new Map();
      for (let i = 0; i < uniqueClipPaths.length; i++) {
        if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
        const path = uniqueClipPaths[i];
        const meta = clipsByPath.get(path);
        if (!meta) throw new Error(`Missing source clip: ${path}`);
        const vfsName = `fast_clip_${i}.mp4`;
        onStatus({
          step: `Preparing clips (${i + 1}/${uniqueClipPaths.length})…`,
          pct: 8 + Math.round((i / Math.max(1, uniqueClipPaths.length)) * 30),
          log: meta.displayName || meta.name,
        });
        const bytes = await readMediaBytes(path, meta.url, mediaBlobCache, signal);
        await ff.writeFile(vfsName, bytes);
        createdFiles.add(vfsName);
        localClipName.set(path, vfsName);
      }

      onStatus({
        step: "Trying fast stream-copy stitch…",
        pct: 45,
        log: "Concatenating MP4 streams without re-encoding",
      });
      const listContent = timeline.clips
        .map((c) => `file '${localClipName.get(c.path)}'`)
        .join("\n");
      await ff.writeFile("list.txt", new TextEncoder().encode(listContent));
      createdFiles.add("list.txt");

      const fastArgs = [
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        "list.txt",
        "-c:v",
        "copy",
        ...(allClipsMuted ? ["-an"] : ["-c:a", "copy"]),
        "-movflags",
        "+faststart",
        "output.mp4",
      ];
      activeLogHandler = (m) =>
        onStatus({ step: "Fast-stitching MP4…", pct: 70, log: m });
      activeProgressHandler = null;
      const exitCode = await ff.exec(fastArgs);
      if (exitCode === 0) {
        createdFiles.add("output.mp4");
        const outBytes = await ff.readFile("output.mp4");
        if (outBytes && outBytes.length > 1000) {
          onStatus({ step: "Done!", pct: 100, log: "Fast stitch succeeded" });
          triggerDownload(outBytes, `${projectSlug}-final.mp4`);
          return;
        }
      }
      // Clean up fast-path files before falling back so WASM MEMFS stays small
      await safeDelete(ff, "output.mp4");
      await safeDelete(ff, "list.txt");
      createdFiles.delete("output.mp4");
      createdFiles.delete("list.txt");
      for (const f of localClipName.values()) {
        await safeDelete(ff, f);
        createdFiles.delete(f);
      }
    }

    // 2. Two-stage constant-RAM render (one clip at a time -> stream-copy concat + optional bg audio)
    const n = timeline.clips.length;
    const probeInfo = new Map();
    const segmentFiles = [];
    let totalDur = 0;

    for (let i = 0; i < n; i++) {
      if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
      const clip = timeline.clips[i];
      const meta = clipsByPath.get(clip.path);
      if (!meta) throw new Error(`Missing source clip: ${clip.path}`);

      const ext = getExt(clip.path, ".mp4");
      const curIn = `cur_in_${i}${ext}`;
      const segOut = `seg_${i}.mp4`;

      const basePct = 10 + Math.round((i / n) * 76);
      const nextPct = 10 + Math.round(((i + 1) / n) * 76);
      const clipLabel = meta.displayName || meta.name;

      onStatus({
        step: `Encoding clip ${i + 1}/${n}…`,
        pct: basePct,
        log: clipLabel,
      });

      const bytes = await readMediaBytes(clip.path, meta.url, mediaBlobCache, signal);
      await ff.writeFile(curIn, bytes);
      createdFiles.add(curIn);

      if (!probeInfo.has(clip.path)) {
        const probeLogs = [];
        activeLogHandler = (m) => probeLogs.push(m);
        activeProgressHandler = null;
        await ff.exec(["-i", curIn]);
        const hasAudio = probeLogs.some((l) => /Stream #0:\d+.*Audio:/.test(l));
        const duration =
          meta?.duration > 0 ? meta.duration : parseDurationFromLogs(probeLogs);
        probeInfo.set(clip.path, { hasAudio, duration });
      }

      const info = probeInfo.get(clip.path);
      const srcDur = info.duration || 5;
      const start = Math.max(0, Math.min(srcDur - 0.2, clip.trimStart || 0));
      const end =
        clip.trimEnd != null
          ? Math.max(start + 0.2, Math.min(srcDur, clip.trimEnd))
          : srcDur;
      const dur = Math.max(0.2, end - start);
      totalDur += dur;

      const vf =
        "scale=1024:1024:force_original_aspect_ratio=decrease,pad=1024:1024:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=24,format=yuv420p,setpts=PTS-STARTPTS";
      const keepClipAudio = !allClipsMuted && !clip.muted && info.hasAudio;

      const segArgs = [
        "-ss",
        start.toFixed(3),
        "-t",
        dur.toFixed(3),
        "-i",
        curIn,
      ];

      if (allClipsMuted) {
        segArgs.push("-vf", vf, "-an");
      } else if (keepClipAudio) {
        segArgs.push(
          "-filter_complex",
          `[0:v]${vf}[vout];[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,apad,atrim=0:${dur.toFixed(3)}[aout]`,
          "-map",
          "[vout]",
          "-map",
          "[aout]",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-ar",
          "48000",
          "-ac",
          "2"
        );
      } else {
        segArgs.push(
          "-filter_complex",
          `[0:v]${vf}[vout];anullsrc=r=48000:cl=stereo,atrim=0:${dur.toFixed(3)}[aout]`,
          "-map",
          "[vout]",
          "-map",
          "[aout]",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-ar",
          "48000",
          "-ac",
          "2"
        );
      }

      segArgs.push(
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "48",
        "-video_track_timescale",
        "24000",
        segOut
      );

      const recentLogs = [];
      activeLogHandler = (m) => {
        recentLogs.push(m);
        if (recentLogs.length > 12) recentLogs.shift();
      };
      activeProgressHandler = (p) => {
        onStatus({
          step: `Encoding clip ${i + 1}/${n}…`,
          pct: Math.min(nextPct, basePct + Math.round(p * (nextPct - basePct))),
          log: clipLabel,
        });
      };

      const segCode = await ff.exec(segArgs);
      await safeDelete(ff, curIn);
      createdFiles.delete(curIn);

      if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
      if (segCode !== 0) {
        const tail = recentLogs.slice(-3).join(" | ");
        throw new Error(`FFmpeg failed on clip ${i + 1} (${clipLabel}): ${tail || `exit ${segCode}`}`);
      }

      createdFiles.add(segOut);
      segmentFiles.push(segOut);
    }

    // 3. Concat normalized segments (+ optional background audio mix)
    onStatus({
      step: hasBgAudio ? "Mixing audio & stitching…" : "Stitching final MP4…",
      pct: 90,
      log: `${n} clips (${totalDur.toFixed(1)}s total)`,
    });

    const segsTxt = segmentFiles.map((f) => `file '${f}'`).join("\n");
    await ff.writeFile("segs.txt", new TextEncoder().encode(segsTxt));
    createdFiles.add("segs.txt");

    let finalArgs;
    if (!hasBgAudio) {
      finalArgs = [
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        "segs.txt",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "output.mp4",
      ];
    } else {
      const audioMeta = audiosByPath.get(timeline.bgAudio.path);
      const bgExt = getExt(audioMeta.path, ".mp3");
      const bgVfsName = `src_bg${bgExt}`;
      const bgBytes = await readMediaBytes(
        audioMeta.path,
        audioMeta.url,
        mediaBlobCache,
        signal
      );
      await ff.writeFile(bgVfsName, bgBytes);
      createdFiles.add(bgVfsName);

      const bg = timeline.bgAudio;
      const vol = (bg.volume ?? 0.8).toFixed(2);
      const bgOffset = Math.max(0, bg.offset || 0).toFixed(3);
      const totalStr = totalDur.toFixed(3);

      const bgInputFlags = [
        ...(bg.loop ? ["-stream_loop", "-1"] : []),
        "-ss",
        bgOffset,
        "-t",
        totalStr,
        "-i",
        bgVfsName,
      ];

      if (allClipsMuted) {
        finalArgs = [
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "segs.txt",
          ...bgInputFlags,
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-c:v",
          "copy",
          "-af",
          `aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=${vol},apad,atrim=0:${totalStr}`,
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-movflags",
          "+faststart",
          "output.mp4",
        ];
      } else {
        finalArgs = [
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "segs.txt",
          ...bgInputFlags,
          "-filter_complex",
          `[0:a]aformat=sample_rates=48000:channel_layouts=stereo[ac];[1:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=${vol},apad,atrim=0:${totalStr}[abg];[ac][abg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`,
          "-map",
          "0:v",
          "-map",
          "[aout]",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-movflags",
          "+faststart",
          "output.mp4",
        ];
      }
    }

    const concatLogs = [];
    activeLogHandler = (m) => {
      concatLogs.push(m);
      if (concatLogs.length > 12) concatLogs.shift();
    };
    activeProgressHandler = (p) => {
      onStatus({
        step: hasBgAudio ? "Mixing audio & stitching…" : "Stitching final MP4…",
        pct: Math.min(98, 90 + Math.round(p * 8)),
        log: concatLogs[concatLogs.length - 1] || "Finalizing MP4…",
      });
    };

    const code = await ff.exec(finalArgs);
    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }
    if (code !== 0) {
      const tail = concatLogs.slice(-3).join(" | ");
      throw new Error(`FFmpeg stitch failed (exit ${code}): ${tail}`);
    }

    createdFiles.add("output.mp4");
    const outBytes = await ff.readFile("output.mp4");
    onStatus({ step: "Complete!", pct: 100, log: "Downloading MP4…" });
    triggerDownload(outBytes, `${projectSlug}-final.mp4`);
  } catch (err) {
    if (err?.name !== "AbortError") {
      // Reset worker if WASM aborted/corrupted so subsequent exports recover cleanly
      if (String(err?.message || "").includes("Aborted") || String(err?.name || "") === "RuntimeError") {
        resetFFmpeg();
      }
    }
    throw err;
  } finally {
    activeLogHandler = null;
    activeProgressHandler = null;
    if (ffmpegLoaded && ffmpegInstance) {
      for (const f of createdFiles) {
        await safeDelete(ff, f);
      }
    }
  }
}

function triggerDownload(data, filename, mimeType = "video/mp4") {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ============================================================================
// DaVinci Resolve Archive Export (Store-mode ZIP + FCPXML 1.9 + Media Folder)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const size = data.byteLength;

    // Local File Header (30 bytes + filename)
    const lh = new ArrayBuffer(30);
    const lv = new DataView(lh);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Store (no compression)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);

    localParts.push(new Uint8Array(lh), nameBytes, data);

    // Central Directory Header (46 bytes + filename)
    const ch = new ArrayBuffer(46);
    const cv = new DataView(ch);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);

    centralParts.push(new Uint8Array(ch), nameBytes);
    offset += 30 + nameBytes.byteLength + size;
  }

  let centralSize = 0;
  for (const p of centralParts) centralSize += p.byteLength;

  // End of Central Directory (22 bytes)
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], {
    type: "application/zip",
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toFrames(seconds, fps = 30) {
  return Math.max(0, Math.round((seconds || 0) * fps));
}

function volumeToDb(volume) {
  const v = Number(volume);
  if (!Number.isFinite(v) || v <= 0.001) return -96;
  return Math.round(20 * Math.log10(Math.min(1, v)) * 10) / 10;
}

function probeMediaDuration(bytes, mimeType, isVideo) {
  return new Promise((resolve) => {
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const el = document.createElement(isVideo ? "video" : "audio");
    el.preload = "metadata";
    let settled = false;
    const finish = (dur) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      el.removeAttribute("src");
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 0);
    };
    const timer = setTimeout(() => finish(0), 2500);
    el.onloadedmetadata = () => finish(el.duration);
    el.onerror = () => finish(0);
    el.src = url;
  });
}

function buildFcpxml({ projectName, timeline, clipAssets, bgAudioAsset }) {
  const fps = 24;
  const assetLines = [];
  for (const a of clipAssets.values()) {
    const durFrames = Math.max(6, toFrames(a.duration, fps));
    assetLines.push(
      `    <asset id="${a.id}" name="${escapeXml(a.archiveFileName)}" src="file://./media/${encodeURIComponent(a.archiveFileName)}" start="0/${fps}s" duration="${durFrames}/${fps}s" hasVideo="1" format="r1" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"/>`
    );
  }
  if (bgAudioAsset) {
    const audioFrames = Math.max(fps, toFrames(bgAudioAsset.duration, fps));
    assetLines.push(
      `    <asset id="${bgAudioAsset.id}" name="${escapeXml(bgAudioAsset.archiveFileName)}" src="file://./media/${encodeURIComponent(bgAudioAsset.archiveFileName)}" start="0/${fps}s" duration="${audioFrames}/${fps}s" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"/>`
    );
  }

  let cursorFrames = 0;
  const spineEntries = [];

  for (let i = 0; i < timeline.clips.length; i++) {
    const clip = timeline.clips[i];
    const asset = clipAssets.get(clip.path);
    const srcDur = asset.duration || 7;
    const startSec = Math.max(0, Math.min(srcDur - 0.2, clip.trimStart || 0));
    const endSec =
      clip.trimEnd != null
        ? Math.max(startSec + 0.2, Math.min(srcDur, clip.trimEnd))
        : srcDur;
    const durSec = Math.max(0.2, endSec - startSec);

    const startFrames = toFrames(startSec, fps);
    const durFrames = Math.max(6, toFrames(durSec, fps));
    const offsetFrames = cursorFrames;
    cursorFrames += durFrames;

    spineEntries.push({
      asset,
      clip,
      offsetFrames,
      startFrames,
      durFrames,
    });
  }

  const totalFrames = Math.max(6, cursorFrames);
  const spineLines = [];

  for (let i = 0; i < spineEntries.length; i++) {
    const e = spineEntries[i];
    const isMuted = Boolean(timeline.clipTrackMuted || e.clip.muted);
    const inner = [];

    if (isMuted) {
      inner.push(`              <adjust-volume amount="-96dB"/>`);
    }

    if (i === 0 && bgAudioAsset) {
      const bg = timeline.bgAudio;
      const srcAudioFrames = Math.max(fps, toFrames(bgAudioAsset.duration, fps));
      const rawOffsetFrames = toFrames(bg.offset || 0, fps);
      const db = bg.muted ? -96 : volumeToDb(bg.volume ?? 0.8);
      const enabledAttr = bg.muted ? ` enabled="0"` : "";

      if (bg.loop) {
        let pos = 0;
        let segStart = srcAudioFrames > 0 ? rawOffsetFrames % srcAudioFrames : 0;
        while (pos < totalFrames) {
          const avail = Math.max(6, srcAudioFrames - segStart);
          const segDur = Math.min(totalFrames - pos, avail);
          inner.push(
            `              <asset-clip ref="${bgAudioAsset.id}" lane="-1" offset="${e.startFrames + pos}/${fps}s" name="${escapeXml(bgAudioAsset.cleanName)}" start="${segStart}/${fps}s" duration="${segDur}/${fps}s"${enabledAttr}>`,
            `                <adjust-volume amount="${db}dB"/>`,
            `              </asset-clip>`
          );
          pos += segDur;
          segStart = 0;
        }
      } else {
        const avail = Math.max(0, srcAudioFrames - rawOffsetFrames);
        const segDur = Math.min(totalFrames, avail);
        if (segDur > 0) {
          inner.push(
            `              <asset-clip ref="${bgAudioAsset.id}" lane="-1" offset="${e.startFrames}/${fps}s" name="${escapeXml(bgAudioAsset.cleanName)}" start="${rawOffsetFrames}/${fps}s" duration="${segDur}/${fps}s"${enabledAttr}>`,
            `                <adjust-volume amount="${db}dB"/>`,
            `              </asset-clip>`
          );
        }
      }
    }

    if (inner.length > 0) {
      spineLines.push(
        `            <asset-clip ref="${e.asset.id}" offset="${e.offsetFrames}/${fps}s" name="${escapeXml(e.asset.cleanName)}" start="${e.startFrames}/${fps}s" duration="${e.durFrames}/${fps}s" format="r1" tcFormat="NDF">`,
        ...inner,
        `            </asset-clip>`
      );
    } else {
      spineLines.push(
        `            <asset-clip ref="${e.asset.id}" offset="${e.offsetFrames}/${fps}s" name="${escapeXml(e.asset.cleanName)}" start="${e.startFrames}/${fps}s" duration="${e.durFrames}/${fps}s" format="r1" tcFormat="NDF"/>`
      );
    }
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.9">`,
    `  <resources>`,
    `    <format id="r1" name="FFVideoFormat1024x1024p24" frameDuration="100/2400s" width="1024" height="1024"/>`,
    ...assetLines,
    `  </resources>`,
    `  <library>`,
    `    <event name="ENSAD Finals">`,
    `      <project name="${escapeXml(projectName)}">`,
    `        <sequence format="r1" duration="${totalFrames}/${fps}s" tcStart="0/${fps}s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    `          <spine>`,
    ...spineLines,
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`,
    ``,
  ].join("\n");
}

export async function exportResolveZip({
  projectSlug,
  projectName,
  timeline,
  clipsByPath,
  audiosByPath,
  mediaBlobCache,
  metaCache,
  onStatus,
  signal,
}) {
  if (!timeline.clips || timeline.clips.length === 0) {
    throw new Error("Timeline is empty.");
  }

  const uniqueClipPaths = [...new Set(timeline.clips.map((c) => c.path))];
  const bgAudio =
    timeline.bgAudio && audiosByPath.has(timeline.bgAudio.path)
      ? audiosByPath.get(timeline.bgAudio.path)
      : null;

  const totalItems = uniqueClipPaths.length + (bgAudio ? 1 : 0);
  const usedArchiveNames = new Set();
  const makeUniqueName = (raw) => {
    let candidate = raw.replace(/[^a-zA-Z0-9._-]+/g, "_");
    if (!usedArchiveNames.has(candidate)) {
      usedArchiveNames.add(candidate);
      return candidate;
    }
    const dot = candidate.lastIndexOf(".");
    const stem = dot > 0 ? candidate.slice(0, dot) : candidate;
    const ext = dot > 0 ? candidate.slice(dot) : "";
    let n = 2;
    while (usedArchiveNames.has(`${stem}_${n}${ext}`)) n++;
    const finalName = `${stem}_${n}${ext}`;
    usedArchiveNames.add(finalName);
    return finalName;
  };

  const clipAssets = new Map();
  const zipEntries = [];
  const rootDir = `${projectSlug}-resolve`;
  let doneCount = 0;

  for (let i = 0; i < uniqueClipPaths.length; i++) {
    if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
    const path = uniqueClipPaths[i];
    const meta = clipsByPath.get(path);
    if (!meta) throw new Error(`Missing source clip: ${path}`);

    const cleanName = meta.displayName || meta.name;
    onStatus({
      step: `Collecting media (${doneCount + 1}/${totalItems})…`,
      pct: Math.round((doneCount / Math.max(1, totalItems)) * 75),
      log: cleanName,
    });

    const cached = mediaBlobCache?.get(path);
    const bytes = cached?.blob
      ? new Uint8Array(await cached.blob.arrayBuffer())
      : await fetchBytes(meta.url, signal);

    let duration = metaCache?.get(path)?.duration || meta.duration || 0;
    if (duration <= 0) {
      duration = await probeMediaDuration(bytes, "video/mp4", true);
    }

    const archiveFileName = makeUniqueName(cleanName);
    clipAssets.set(path, {
      id: `rClip${i + 1}`,
      cleanName,
      archiveFileName,
      duration: duration > 0 ? duration : 7,
    });
    zipEntries.push({
      name: `${rootDir}/media/${archiveFileName}`,
      data: bytes,
    });
    doneCount++;
  }

  let bgAudioAsset = null;
  if (bgAudio) {
    if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
    const cleanName = bgAudio.displayName || bgAudio.name;
    onStatus({
      step: `Collecting background audio (${doneCount + 1}/${totalItems})…`,
      pct: Math.round((doneCount / Math.max(1, totalItems)) * 75),
      log: cleanName,
    });

    const cached = mediaBlobCache?.get(bgAudio.path);
    const bytes = cached?.blob
      ? new Uint8Array(await cached.blob.arrayBuffer())
      : await fetchBytes(bgAudio.url, signal);

    const probedDur = await probeMediaDuration(bytes, "audio/mpeg", false);
    const archiveFileName = makeUniqueName(cleanName);
    bgAudioAsset = {
      id: "rAudio1",
      cleanName,
      archiveFileName,
      duration: probedDur > 0 ? probedDur : 180,
    };
    zipEntries.push({
      name: `${rootDir}/media/${archiveFileName}`,
      data: bytes,
    });
    doneCount++;
  }

  onStatus({
    step: "Generating DaVinci Resolve FCPXML timeline…",
    pct: 84,
    log: "Building timeline.fcpxml",
  });

  const fcpxml = buildFcpxml({
    projectName: projectName || projectSlug,
    timeline,
    clipAssets,
    bgAudioAsset,
  });

  const readme = [
    `ENSAD Finals — Archive DaVinci Resolve (${projectName || projectSlug})`,
    ``,
    `Comment ouvrir sans erreur de chemin manquant :`,
    `1. Décompressez complètement cette archive .zip.`,
    `2. Dans DaVinci Resolve, créez un nouveau projet et ouvrez les réglages (engrenage en bas à droite -> Master Settings) :`,
    `   - Timeline resolution : 1024 x 1024`,
    `   - Timeline frame rate : 24 fps`,
    `   Puis cliquez sur Save.`,
    `3. Glissez tout le contenu du dossier "${rootDir}/media/" dans le Media Pool de Resolve.`,
    `4. Allez dans File -> Import -> Timeline... (Cmd+Shift+I / Ctrl+Shift+I) et sélectionnez "${rootDir}/timeline.fcpxml".`,
    `5. Dans la fenêtre Load XML, décochez "Automatically import source clips into media pool", puis cliquez sur OK.`,
    ``,
    `Format de timeline : 1024x1024 @ 24 fps (FCPXML 1.9).`,
    ``,
  ].join("\n");

  const enc = new TextEncoder();
  zipEntries.unshift(
    { name: `${rootDir}/timeline.fcpxml`, data: enc.encode(fcpxml) },
    { name: `${rootDir}/README.txt`, data: enc.encode(readme) }
  );

  onStatus({
    step: "Packaging ZIP archive…",
    pct: 94,
    log: `${zipEntries.length} files`,
  });

  const zipBlob = buildZip(zipEntries);
  onStatus({ step: "Complete!", pct: 100, log: "Downloading ZIP…" });
  triggerDownload(zipBlob, `${projectSlug}-resolve.zip`, "application/zip");
}
