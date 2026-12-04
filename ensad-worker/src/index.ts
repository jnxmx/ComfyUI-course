import { deleteFile, listFolder, uploadLfsFile } from './hf';

export interface Env {
  ENSAD_KV: KVNamespace;
  HF_REPO: string;
  HF_TOKEN?: string;
  ACCESS_PIN?: string;
}

export interface ProjectInfo {
  slug: string;
  name: string;
}

export interface TimelineClip {
  id: string;
  path: string;
  trimStart: number;
  trimEnd: number | null;
  muted: boolean;
}

export interface BgAudioState {
  path: string;
  volume: number;
  offset: number;
  muted: boolean;
  loop: boolean;
}

export interface TimelineState {
  clipTrackMuted: boolean;
  clips: TimelineClip[];
  bgAudio: BgAudioState | null;
  updatedAt: number;
}

const PROJECTS: readonly ProjectInfo[] = [
  { slug: 'ben-aline', name: 'ben & aline' },
  { slug: 'sahar-eunseo', name: 'sahar & eunseo' },
  { slug: 'audrey-emma', name: 'audrey & emma' },
  { slug: 'achille-yael', name: 'achille & yael' },
  { slug: 'eduardo-adrien', name: 'eduardo & adrien' },
];

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const CLIP_EXTS = new Set(['.mp4', '.mov', '.webm']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);

function emptyTimeline(): TimelineState {
  return {
    clipTrackMuted: false,
    clips: [],
    bgAudio: null,
    updatedAt: 0,
  };
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (origin === 'https://course.yakushev.fr') return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Pin, X-Filename',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin!;
  } else {
    headers['Access-Control-Allow-Origin'] = 'https://course.yakushev.fr';
  }
  return headers;
}

function jsonResponse(
  request: Request,
  data: unknown,
  status = 200
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request),
    },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function checkPin(request: Request, env: Env): boolean {
  const expected = (env.ACCESS_PIN || '').trim();
  if (!expected) return false;
  const provided = (request.headers.get('X-Access-Pin') || '').trim();
  if (!provided) return false;
  return constantTimeEqual(provided, expected);
}

function getProject(slug: string): ProjectInfo | undefined {
  return PROJECTS.find((p) => p.slug === slug);
}

function sanitizeFilename(rawName: string, allowedExts: Set<string>): {
  safeName: string;
  ext: string;
} | null {
  let decoded = rawName;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    // keep raw if malformed URI sequence
  }
  const baseOnly = decoded.split(/[/\\]/).pop() || '';
  const dotIdx = baseOnly.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const ext = baseOnly.slice(dotIdx).toLowerCase();
  if (!allowedExts.has(ext)) return null;

  const stem = baseOnly
    .slice(0, dotIdx)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);

  const safeStem = stem || 'media';
  const safeName = `${Date.now()}-${safeStem}${ext}`;
  return { safeName, ext };
}

function sanitizeTimeline(input: unknown): TimelineState {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >;
  const clipTrackMuted = Boolean(raw.clipTrackMuted);
  const rawClips = Array.isArray(raw.clips) ? raw.clips : [];

  const clips: TimelineClip[] = [];
  for (const item of rawClips) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.path !== 'string' || !c.path) continue;
    const id =
      typeof c.id === 'string' && c.id
        ? c.id.slice(0, 64)
        : crypto.randomUUID();
    const trimStart =
      typeof c.trimStart === 'number' && Number.isFinite(c.trimStart) && c.trimStart >= 0
        ? Math.round(c.trimStart * 1000) / 1000
        : 0;
    const trimEnd =
      typeof c.trimEnd === 'number' && Number.isFinite(c.trimEnd) && c.trimEnd > trimStart
        ? Math.round(c.trimEnd * 1000) / 1000
        : null;
    clips.push({
      id,
      path: c.path,
      trimStart,
      trimEnd,
      muted: Boolean(c.muted),
    });
  }

  let bgAudio: BgAudioState | null = null;
  if (raw.bgAudio && typeof raw.bgAudio === 'object') {
    const a = raw.bgAudio as Record<string, unknown>;
    if (typeof a.path === 'string' && a.path) {
      const volume =
        typeof a.volume === 'number' && Number.isFinite(a.volume)
          ? Math.min(1, Math.max(0, Math.round(a.volume * 100) / 100))
          : 0.8;
      const offset =
        typeof a.offset === 'number' && Number.isFinite(a.offset) && a.offset >= 0
          ? Math.round(a.offset * 1000) / 1000
          : 0;
      bgAudio = {
        path: a.path,
        volume,
        offset,
        muted: Boolean(a.muted),
        loop: a.loop !== undefined ? Boolean(a.loop) : true,
      };
    }
  }

  return {
    clipTrackMuted,
    clips,
    bgAudio,
    updatedAt: Date.now(),
  };
}

function kvKey(slug: string): string {
  return `timeline:${slug}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/health' && request.method === 'GET') {
      return jsonResponse(request, { ok: true, repo: env.HF_REPO });
    }

    if (!pathname.startsWith('/api/')) {
      return jsonResponse(request, { error: 'Not found' }, 404);
    }

    if (!checkPin(request, env)) {
      return jsonResponse(request, { error: 'Invalid access PIN' }, 401);
    }

    try {
      if (pathname === '/api/auth/verify' && request.method === 'POST') {
        return jsonResponse(request, { ok: true, projects: PROJECTS });
      }

      if (pathname === '/api/projects' && request.method === 'GET') {
        return jsonResponse(request, { projects: PROJECTS });
      }

      const projectMatch = pathname.match(
        /^\/api\/projects\/([a-z0-9-]+)(\/(upload|files|timeline))?$/
      );
      if (!projectMatch) {
        return jsonResponse(request, { error: 'Not found' }, 404);
      }

      const slug = projectMatch[1];
      const subroute = projectMatch[3] || '';
      const project = getProject(slug);
      if (!project) {
        return jsonResponse(request, { error: 'Unknown project' }, 404);
      }

      // GET /api/projects/:slug
      if (!subroute && request.method === 'GET') {
        const [clips, audios, storedTimeline] = await Promise.all([
          listFolder(env.HF_REPO, `projects/${slug}/clips`, env.HF_TOKEN),
          listFolder(env.HF_REPO, `projects/${slug}/audio`, env.HF_TOKEN),
          env.ENSAD_KV.get<TimelineState>(kvKey(slug), 'json'),
        ]);

        const clipPaths = new Set(clips.map((c) => c.path));
        const audioPaths = new Set(audios.map((a) => a.path));
        const timeline = storedTimeline ? { ...storedTimeline } : emptyTimeline();

        timeline.clips = (timeline.clips || []).filter((c) =>
          clipPaths.has(c.path)
        );
        if (timeline.bgAudio && !audioPaths.has(timeline.bgAudio.path)) {
          timeline.bgAudio = null;
        }

        return jsonResponse(request, {
          project,
          clips,
          audios,
          timeline,
        });
      }

      // POST /api/projects/:slug/upload?kind=clip|audio
      if (subroute === 'upload' && request.method === 'POST') {
        if (!env.HF_TOKEN) {
          return jsonResponse(
            request,
            { error: 'HF_TOKEN secret is not configured on the Worker yet.' },
            503
          );
        }

        const kind = url.searchParams.get('kind') === 'audio' ? 'audio' : 'clip';
        const rawFilename = request.headers.get('X-Filename') || '';
        const allowedExts = kind === 'audio' ? AUDIO_EXTS : CLIP_EXTS;
        const parsed = sanitizeFilename(rawFilename, allowedExts);
        if (!parsed) {
          return jsonResponse(
            request,
            {
              error: `Unsupported filename or extension. Allowed: ${[...allowedExts].join(', ')}`,
            },
            400
          );
        }

        const contentLenHeader = request.headers.get('Content-Length');
        if (contentLenHeader && Number(contentLenHeader) > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            request,
            { error: 'File exceeds 50 MB limit.' },
            413
          );
        }

        const bytes = await request.arrayBuffer();
        if (bytes.byteLength === 0) {
          return jsonResponse(request, { error: 'Empty file body.' }, 400);
        }
        if (bytes.byteLength > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            request,
            { error: 'File exceeds 50 MB limit.' },
            413
          );
        }

        const folder = kind === 'audio' ? 'audio' : 'clips';
        const repoPath = `projects/${slug}/${folder}/${parsed.safeName}`;
        const file = await uploadLfsFile(
          env.HF_REPO,
          repoPath,
          bytes,
          `Upload ${folder}/${parsed.safeName} for ${slug}`,
          env.HF_TOKEN
        );

        return jsonResponse(request, { ok: true, file });
      }

      // DELETE /api/projects/:slug/files
      if (subroute === 'files' && request.method === 'DELETE') {
        if (!env.HF_TOKEN) {
          return jsonResponse(
            request,
            { error: 'HF_TOKEN secret is not configured on the Worker yet.' },
            503
          );
        }

        const body = (await request.json().catch(() => ({}))) as {
          path?: unknown;
        };
        if (typeof body.path !== 'string') {
          return jsonResponse(request, { error: 'Missing file path' }, 400);
        }
        const expectedPrefix = `projects/${slug}/`;
        if (!body.path.startsWith(expectedPrefix) || body.path.includes('..')) {
          return jsonResponse(request, { error: 'Invalid file path' }, 400);
        }

        await deleteFile(
          env.HF_REPO,
          body.path,
          `Delete ${body.path} from ${slug}`,
          env.HF_TOKEN
        );

        const existing = await env.ENSAD_KV.get<TimelineState>(
          kvKey(slug),
          'json'
        );
        if (existing) {
          let changed = false;
          const nextClips = (existing.clips || []).filter((c) => {
            if (c.path === body.path) {
              changed = true;
              return false;
            }
            return true;
          });
          let nextBg = existing.bgAudio;
          if (nextBg && nextBg.path === body.path) {
            nextBg = null;
            changed = true;
          }
          if (changed) {
            await env.ENSAD_KV.put(
              kvKey(slug),
              JSON.stringify({
                ...existing,
                clips: nextClips,
                bgAudio: nextBg,
                updatedAt: Date.now(),
              })
            );
          }
        }

        return jsonResponse(request, { ok: true });
      }

      // PUT /api/projects/:slug/timeline
      if (subroute === 'timeline' && request.method === 'PUT') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
          return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
        }

        const timeline = sanitizeTimeline(body);
        // Ensure all referenced paths belong to this project
        const prefix = `projects/${slug}/`;
        timeline.clips = timeline.clips.filter((c) =>
          c.path.startsWith(`${prefix}clips/`)
        );
        if (timeline.bgAudio && !timeline.bgAudio.path.startsWith(`${prefix}audio/`)) {
          timeline.bgAudio = null;
        }

        await env.ENSAD_KV.put(kvKey(slug), JSON.stringify(timeline));
        return jsonResponse(request, { ok: true, timeline });
      }

      return jsonResponse(request, { error: 'Method not allowed' }, 405);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(request, { error: message }, 500);
    }
  },
};
