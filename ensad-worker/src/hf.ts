export interface HfFileItem {
  path: string;
  name: string;
  size: number;
  url: string;
}

interface HfTreeEntry {
  type: string;
  path: string;
  size?: number;
  lfs?: {
    oid?: string;
    size?: number;
  };
}

interface LfsBatchResponse {
  transfer?: string;
  objects?: Array<{
    oid: string;
    size: number;
    error?: { code?: number; message?: string };
    actions?: {
      upload?: {
        href: string;
        header?: Record<string, string>;
      };
      verify?: {
        href: string;
        header?: Record<string, string>;
      };
    };
  }>;
}

export function encodeRepoPath(repoPath: string): string {
  return repoPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function publicFileUrl(repo: string, filePath: string): string {
  return `https://huggingface.co/datasets/${repo}/resolve/main/${encodeRepoPath(filePath)}`;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function listFolder(
  repo: string,
  folderPath: string,
  token?: string
): Promise<HfFileItem[]> {
  const url = `https://huggingface.co/api/datasets/${repo}/tree/main/${encodeRepoPath(folderPath)}`;
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { headers });
  if (res.status === 404) {
    return [];
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HF tree API failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const entries = (await res.json()) as HfTreeEntry[];
  return entries
    .filter((entry) => entry.type === 'file')
    .map((entry) => {
      const name = entry.path.split('/').pop() || entry.path;
      const size = entry.lfs?.size ?? entry.size ?? 0;
      return {
        path: entry.path,
        name,
        size,
        url: publicFileUrl(repo, entry.path),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function uploadLfsFile(
  repo: string,
  filePath: string,
  bytes: ArrayBuffer,
  summary: string,
  token: string
): Promise<HfFileItem> {
  const size = bytes.byteLength;
  const oid = await sha256Hex(bytes);

  const batchRes = await fetch(
    `https://huggingface.co/datasets/${repo}.git/info/lfs/objects/batch`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.git-lfs+json',
        'Content-Type': 'application/vnd.git-lfs+json',
      },
      body: JSON.stringify({
        operation: 'upload',
        transfers: ['basic'],
        objects: [{ oid, size }],
        hash_algo: 'sha256',
      }),
    }
  );

  if (!batchRes.ok) {
    const text = await batchRes.text();
    throw new Error(`HF LFS batch failed (${batchRes.status}): ${text.slice(0, 400)}`);
  }

  const batch = (await batchRes.json()) as LfsBatchResponse;
  const obj = batch.objects?.[0];
  if (!obj) {
    throw new Error('HF LFS batch returned no object entry');
  }
  if (obj.error) {
    throw new Error(
      `HF LFS object error (${obj.error.code ?? 'unknown'}): ${obj.error.message ?? 'unknown error'}`
    );
  }

  if (obj.actions?.upload) {
    const uploadHeaders = new Headers(obj.actions.upload.header || {});
    const putRes = await fetch(obj.actions.upload.href, {
      method: 'PUT',
      headers: uploadHeaders,
      body: bytes,
    });
    if (!putRes.ok) {
      const text = await putRes.text();
      throw new Error(`HF LFS upload PUT failed (${putRes.status}): ${text.slice(0, 400)}`);
    }
  }

  if (obj.actions?.verify) {
    const verifyHeaders = new Headers(obj.actions.verify.header || {});
    verifyHeaders.set('Content-Type', 'application/vnd.git-lfs+json');
    const verifyRes = await fetch(obj.actions.verify.href, {
      method: 'POST',
      headers: verifyHeaders,
      body: JSON.stringify({ oid, size }),
    });
    if (!verifyRes.ok) {
      const text = await verifyRes.text();
      throw new Error(`HF LFS verify failed (${verifyRes.status}): ${text.slice(0, 400)}`);
    }
  }

  const ndjson =
    JSON.stringify({ key: 'header', value: { summary } }) +
    '\n' +
    JSON.stringify({
      key: 'lfsFile',
      value: { path: filePath, algo: 'sha256', oid, size },
    });

  const commitRes = await fetch(
    `https://huggingface.co/api/datasets/${repo}/commit/main`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: ndjson,
    }
  );

  if (!commitRes.ok) {
    const text = await commitRes.text();
    throw new Error(`HF commit failed (${commitRes.status}): ${text.slice(0, 400)}`);
  }

  const name = filePath.split('/').pop() || filePath;
  return {
    path: filePath,
    name,
    size,
    url: publicFileUrl(repo, filePath),
  };
}

export async function deleteFile(
  repo: string,
  filePath: string,
  summary: string,
  token: string
): Promise<void> {
  const ndjson =
    JSON.stringify({ key: 'header', value: { summary } }) +
    '\n' +
    JSON.stringify({
      key: 'deletedFile',
      value: { path: filePath },
    });

  const commitRes = await fetch(
    `https://huggingface.co/api/datasets/${repo}/commit/main`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: ndjson,
    }
  );

  if (!commitRes.ok) {
    const text = await commitRes.text();
    throw new Error(`HF delete commit failed (${commitRes.status}): ${text.slice(0, 400)}`);
  }
}
