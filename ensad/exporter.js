let ffmpegInstance = null;
let ffmpegLoaded = false;

const CORE_CDN_BASE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm";

async function getFFmpeg(onLog, onProgress) {
  if (!ffmpegInstance) {
    const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
      import("./vendor/ffmpeg/index.js"),
      import("./vendor/util/index.js"),
    ]);
    const ff = new FFmpeg();
    ff.on("log", ({ message }) => {
      if (onLog) onLog(message);
    });
    ff.on("progress", ({ progress }) => {
      if (onProgress && Number.isFinite(progress)) {
        onProgress(Math.max(0, Math.min(1, progress)));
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

export async function exportTimelineMp4({
  projectSlug,
  timeline,
  clipsByPath,
  audiosByPath,
  onStatus,
  signal,
}) {
  if (!timeline.clips || timeline.clips.length === 0) {
    throw new Error("Timeline is empty.");
  }

  let logHook = null;
  let progressHook = null;

  onStatus({ step: "Loading FFmpeg WASM engine…", pct: 4, log: "Downloading ffmpeg-core.wasm (~31 MB, cached by browser)" });
  const ff = await getFFmpeg(
    (msg) => logHook && logHook(msg),
    (p) => progressHook && progressHook(p)
  );

  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError");
  }

  const createdFiles = [];
  try {
    // 1. Download unique video clips
    const uniqueClipPaths = [...new Set(timeline.clips.map((c) => c.path))];
    const localClipName = new Map();
    const totalDownloads =
      uniqueClipPaths.length +
      (timeline.bgAudio && !timeline.bgAudio.muted ? 1 : 0);
    let downloadedCount = 0;

    for (let i = 0; i < uniqueClipPaths.length; i++) {
      const path = uniqueClipPaths[i];
      const meta = clipsByPath.get(path);
      if (!meta) throw new Error(`Missing source clip: ${path}`);
      const ext = getExt(path, ".mp4");
      const vfsName = `src_clip_${i}${ext}`;
      onStatus({
        step: `Downloading clips (${downloadedCount + 1}/${totalDownloads})…`,
        pct: 8 + Math.round((downloadedCount / Math.max(1, totalDownloads)) * 27),
        log: meta.displayName || meta.name,
      });
      const bytes = await fetchBytes(meta.url, signal);
      await ff.writeFile(vfsName, bytes);
      createdFiles.push(vfsName);
      localClipName.set(path, vfsName);
      downloadedCount++;
    }

    // 2. Download optional background audio
    const hasBgAudio = Boolean(
      timeline.bgAudio &&
        !timeline.bgAudio.muted &&
        audiosByPath.has(timeline.bgAudio.path)
    );
    let bgVfsName = null;
    if (hasBgAudio) {
      const audioMeta = audiosByPath.get(timeline.bgAudio.path);
      const ext = getExt(audioMeta.path, ".mp3");
      bgVfsName = `src_bg${ext}`;
      onStatus({
        step: `Downloading background audio (${downloadedCount + 1}/${totalDownloads})…`,
        pct: 8 + Math.round((downloadedCount / Math.max(1, totalDownloads)) * 27),
        log: audioMeta.displayName || audioMeta.name,
      });
      const bytes = await fetchBytes(audioMeta.url, signal);
      await ff.writeFile(bgVfsName, bytes);
      createdFiles.push(bgVfsName);
    }

    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }

    // 3. Check if fast stream-copy path is eligible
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

    if (!hasBgAudio && allMp4 && !anyTrimmed && (allClipsMuted || noClipsMuted)) {
      onStatus({
        step: "Trying fast stream-copy stitch…",
        pct: 45,
        log: "Concatenating MP4 streams without re-encoding",
      });
      const listContent = timeline.clips
        .map((c) => `file '${localClipName.get(c.path)}'`)
        .join("\n");
      await ff.writeFile("list.txt", new TextEncoder().encode(listContent));
      createdFiles.push("list.txt");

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
      logHook = (m) =>
        onStatus({ step: "Fast-stitching MP4…", pct: 70, log: m });
      const exitCode = await ff.exec(fastArgs);
      if (exitCode === 0) {
        createdFiles.push("output.mp4");
        const outBytes = await ff.readFile("output.mp4");
        if (outBytes && outBytes.length > 1000) {
          onStatus({ step: "Done!", pct: 100, log: "Fast stitch succeeded" });
          triggerDownload(outBytes, `${projectSlug}-final.mp4`);
          return;
        }
      }
      // Remove partial output if fast path failed
      try {
        await ff.deleteFile("output.mp4");
      } catch {
        // ignore
      }
    }

    // 4. Probe unique clips for audio stream presence & fallback duration
    onStatus({
      step: "Inspecting clip streams…",
      pct: 40,
      log: "Checking audio tracks and durations",
    });
    const probeInfo = new Map();
    for (const path of uniqueClipPaths) {
      const vfsName = localClipName.get(path);
      const logs = [];
      logHook = (m) => logs.push(m);
      await ff.exec(["-i", vfsName]);
      const hasAudio = logs.some((l) => /Stream #0:\d+.*Audio:/.test(l));
      const meta = clipsByPath.get(path);
      const duration = meta?.duration > 0 ? meta.duration : parseDurationFromLogs(logs);
      probeInfo.set(path, { hasAudio, duration });
    }

    // 5. Full normalized render & audio mix
    const inputArgs = [];
    const filterParts = [];
    const concatRefs = [];
    let totalDur = 0;
    let anyClipHasActiveAudio = false;

    for (let i = 0; i < timeline.clips.length; i++) {
      const clip = timeline.clips[i];
      const vfsName = localClipName.get(clip.path);
      const info = probeInfo.get(clip.path);
      const srcDur = info.duration || 5;
      const start = Math.max(0, Math.min(srcDur - 0.2, clip.trimStart || 0));
      const end =
        clip.trimEnd != null
          ? Math.max(start + 0.2, Math.min(srcDur, clip.trimEnd))
          : srcDur;
      const dur = Math.max(0.2, end - start);
      totalDur += dur;

      inputArgs.push("-ss", start.toFixed(3), "-t", dur.toFixed(3), "-i", vfsName);
      filterParts.push(
        `[${i}:v]scale=1024:1024:force_original_aspect_ratio=decrease,pad=1024:1024:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v${i}]`
      );

      const keepClipAudio =
        !timeline.clipTrackMuted && !clip.muted && info.hasAudio;
      if (keepClipAudio) {
        anyClipHasActiveAudio = true;
        filterParts.push(
          `[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,apad,atrim=0:${dur.toFixed(3)}[a${i}]`
        );
      } else {
        filterParts.push(
          `anullsrc=r=48000:cl=stereo,atrim=0:${dur.toFixed(3)}[a${i}]`
        );
      }
      concatRefs.push(`[v${i}][a${i}]`);
    }

    const n = timeline.clips.length;
    filterParts.push(`${concatRefs.join("")}concat=n=${n}:v=1:a=1[vout][aclips]`);

    let audioMapLabel = null;
    if (hasBgAudio && bgVfsName) {
      const bgIdx = n;
      const bg = timeline.bgAudio;
      if (bg.loop) {
        inputArgs.push("-stream_loop", "-1");
      }
      inputArgs.push(
        "-ss",
        Math.max(0, bg.offset || 0).toFixed(3),
        "-t",
        totalDur.toFixed(3),
        "-i",
        bgVfsName
      );
      filterParts.push(
        `[${bgIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=${(bg.volume ?? 0.8).toFixed(2)},apad,atrim=0:${totalDur.toFixed(3)}[abg]`
      );

      if (anyClipHasActiveAudio) {
        filterParts.push(
          `[aclips][abg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`
        );
        audioMapLabel = "[aout]";
      } else {
        audioMapLabel = "[abg]";
      }
    } else if (anyClipHasActiveAudio) {
      audioMapLabel = "[aclips]";
    }

    const renderArgs = [
      ...inputArgs,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[vout]",
      ...(audioMapLabel ? ["-map", audioMapLabel] : ["-an"]),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      ...(audioMapLabel ? ["-c:a", "aac", "-b:a", "192k"] : []),
      "-movflags",
      "+faststart",
      "output.mp4",
    ];

    onStatus({
      step: "Rendering 1024×1024 MP4 locally…",
      pct: 45,
      log: `Encoding ${n} clips (${totalDur.toFixed(1)}s total)`,
    });

    let lastLog = "Encoding video…";
    logHook = (m) => {
      lastLog = m;
    };
    progressHook = (p) => {
      const pct = 45 + Math.round(p * 52);
      onStatus({
        step: "Rendering 1024×1024 MP4 locally…",
        pct: Math.min(97, pct),
        log: lastLog,
      });
    };

    const code = await ff.exec(renderArgs);
    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }
    if (code !== 0) {
      throw new Error(`FFmpeg render failed (exit ${code}): ${lastLog}`);
    }

    createdFiles.push("output.mp4");
    const outBytes = await ff.readFile("output.mp4");
    onStatus({ step: "Complete!", pct: 100, log: "Downloading MP4…" });
    triggerDownload(outBytes, `${projectSlug}-final.mp4`);
  } finally {
    logHook = null;
    progressHook = null;
    if (ffmpegLoaded) {
      for (const f of createdFiles) {
        try {
          await ff.deleteFile(f);
        } catch {
          // ignore
        }
      }
    }
  }
}

function triggerDownload(uint8Array, filename) {
  const blob = new Blob([uint8Array], { type: "video/mp4" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
