import { TEXT_KINDS, type AuthStatus, type FileInfo, type NoteDetail } from '../shared/types';
import type { Annotation, AnnotationList } from '../shared/annotations';
import { KEY_HEADER, openBytes, sealedKeyId } from '../shared/encryption';
import { markdownMetadata } from '../shared/projects';
import {
  forgetScope,
  keyOrThrow,
  knownChain,
  knownScope,
  LockedError,
  plainUpload,
  rememberScope,
  reveal,
  sealData,
  sealString,
} from './encryption';
import { keyHeader, lockAll } from './keyring';
import {
  cacheEpoch,
  cachedResponse,
  clearPrivateCache,
  rememberNote,
  rememberPrefetched,
  rememberResponse,
  removeCachedNote,
} from './offline-cache';
import { isOffline, setOffline } from './connectivity';
import { proxyReady, reportNetworkFailure } from './proxy';
import { sseData } from '../shared/sse';
import { withRequestTimeout } from './request-timeout';
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
// The request may have reached the server: a retry must reuse its idempotency key.
export function uncertainFailure(error: unknown) {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500);
}
const noteTokens = new Map<string, string>();
export function lockEdits() {
  noteTokens.clear();
}
export function lockNote(id: string) {
  noteTokens.delete(id);
}
// AI work has its own provider budget (up to twenty minutes). Ordinary
// writes should release the editor promptly when a connection stalls.
function requestTimeout(path: string, method: string) {
  if (method === 'GET') return path === '/api/auth/status' ? 5000 : 10_000;
  if (path === '/api/books/role-prompt' ||
      /^\/api\/nodes\/[^/]+\/(pages|insights|organize|book-note|paper-translation)(\/|$)/.test(path))
    return 25 * 60_000;
  if (/^\/api\/(backups|import\/arxiv|cleanup|clips\/encryption)(\/|$)/.test(path)) return 5 * 60_000;
  return 30_000;
}
export async function api<T = Record<string, unknown>>(
  path: string,
  method = 'GET',
  data?: unknown,
  key?: string,
): Promise<T> {
  if (method === 'GET') return request<T>(path, method, data, key);
  // Writes into an encrypted place are sealed here first. A device that had
  // an old idea of the place's key learns the new one and seals again.
  let resealed = false,
    copied = false;
  for (;;) {
    const sealed = await sealWrite<T>(path, method, data);
    if (sealed.done) return sealed.value;
    try {
      const value = await request<T>(path, method, sealed.data, key);
      moved(path, method, data);
      return value;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // Files of another note are copied for this one (see ownFiles in worker/library.ts).
      if (error.code === 'FILES_SHARED' && !copied && sealed.scope !== undefined) {
        copied = true;
        data = await ownCopies(sealed.scope, data as Record<string, unknown>, error.details?.files);
        continue;
      }
      if (resealed || error.code !== 'ENCRYPTION_CHANGED') throw error;
      resealed = true;
      forgetScope(sealed.scope ?? undefined);
    }
  }
}
// A copy of each named file for the note at `scope` (sealed like its own),
// with the body's links and attachments moved to the copies.
async function ownCopies(
  scope: string | null,
  data: Record<string, unknown>,
  files: unknown,
): Promise<Record<string, unknown>> {
  if (!Array.isArray(files) || !files.length) throw new ApiError('附件需要复制，但服务器没有说明是哪些。', 409);
  const copies: Record<string, string> = {};
  for (const file of files as { id: string; name: string; mime: string }[]) {
    await proxyReady();
    const response = await fetch(fileUrl(file.id), { credentials: 'same-origin' });
    if (!response.ok) await parse(response);
    let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(await response.arrayBuffer());
    const keyId = sealedKeyId(bytes);
    if (keyId) bytes = await openBytes(await keyOrThrow(keyId), bytes);
    copies[file.id] = (await upload(new File([bytes], file.name, { type: file.mime }), scope)).id;
  }
  const swap = (id: unknown) => (typeof id === 'string' && copies[id]) || id;
  return {
    ...data,
    ...(typeof data.content === 'string'
      ? {
          content: data.content.replace(
            /\/api\/files\/([a-zA-Z0-9_-]{1,80})/g,
            (link, id: string) => (copies[id] ? `/api/files/${copies[id]}` : link),
          ),
        }
      : {}),
    ...(Array.isArray(data.attachments) ? { attachments: data.attachments.map(swap) } : {}),
    copies: { ...(data.copies as Record<string, string> | undefined), ...copies },
  };
}
// A note's detail without keeping it as read (no files, see src/prefetch.ts).
// A note fetched before it is opened (src/prefetch.ts), cached as the server
// sent it (sealed fields stay sealed) unless the cache was cleared meanwhile.
export const fetchNoteAhead = (id: string) =>
  request<NoteDetail>(`/api/nodes/${id}`, 'GET', undefined, undefined, false);
async function request<T>(path: string, method: string, data: unknown, key?: string, remember = true): Promise<T> {
  await proxyReady();
  const epoch = cacheEpoch();
  const authProbe = path === '/api/auth/status';
  if (isOffline() && !authProbe) {
    const cached = method === 'GET' ? await cachedResponse<T>(path) : undefined;
    if (cached !== undefined) return reveal(cached);
    throw new ApiError(
      method === 'GET' ? '此内容尚未缓存，请联网后打开。' : '当前离线，联网后即可继续此操作。',
      0,
      'OFFLINE',
    );
  }
  const headers: Record<string, string> = {};
  if (data !== undefined) headers['content-type'] = 'application/json';
  const node = path.match(/^\/api\/nodes\/([^/]+)/)?.[1];
  if (node && noteTokens.has(node)) headers['x-note-edit'] = noteTokens.get(node)!;
  if (method !== 'GET') headers['x-idempotency-key'] = key ?? crypto.randomUUID();
  Object.assign(headers, await keyHeaders(path));
  return withRequestTimeout(requestTimeout(path, method), async (signal) => {
    let response: Response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        signal,
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    } catch {
      if (signal.aborted && method !== 'GET')
        throw new ApiError('请求超时，尚无法确认是否保存成功。请保留当前内容并重试。', 0, 'REQUEST_TIMEOUT');
      // A proxy that went away moves traffic to direct; a read is safe to repeat at once.
      if (!signal.aborted && (await reportNetworkFailure()) && method === 'GET')
        return request<T>(path, method, data, key, remember);
      setOffline(true);
      const cached = method === 'GET' ? await cachedResponse<T>(path) : undefined;
      if (cached !== undefined) return reveal(cached);
      throw new ApiError(
        method === 'GET'
          ? '无法连接，且此内容尚未缓存。请联网后重试。'
          : '连接已中断，请联网后重试。',
        0,
        'OFFLINE',
      );
    }
    // An HTTP denial/deletion must never fall back to a stale private snapshot.
    // A note fetched ahead (remember = false) that is gone is only skipped: it was
    // never shown, and dropping every snapshot would cancel requests on their way.
    if (
      remember &&
      method === 'GET' &&
      /^\/api\/nodes\/[\w-]+$/.test(path) &&
      [404, 410].includes(response.status)
    )
      await removeCachedNote(node!).catch(() => {});
    const value = await parse<T>(response);
    if (
      authProbe &&
      (typeof (value as AuthStatus).authenticated !== 'boolean' ||
        typeof (value as AuthStatus).initialized !== 'boolean')
    )
      throw new ApiError('登录状态暂时无法读取，请稍后重试。', 502, 'INVALID_RESPONSE');
    if (authProbe && epoch !== cacheEpoch())
      throw new ApiError('会话已更新，请重新连接。', 409, 'SESSION_CHANGED');
    if (authProbe && !(value as AuthStatus).authenticated) await signedOut();
    else {
      if (method === 'GET' && remember) {
        await rememberResponse(path, value, epoch).catch(() => {});
        if (/^\/api\/nodes\/[\w-]+$/.test(path))
          void rememberNote(value as NoteDetail, false, epoch).catch(() => {});
      } else if (method === 'GET' && /^\/api\/nodes\/[\w-]+$/.test(path))
        await rememberPrefetched(value as NoteDetail, epoch).catch(() => {});
      if (/^\/api\/auth\/(logout|logout-all|password)$/.test(path) && method === 'POST')
        await signedOut();
      if (node && method === 'DELETE' && path === `/api/nodes/${node}`)
        await removeCachedNote(node).catch(() => {});
    }
    if (authProbe) setOffline(false);
    return reveal(value);
  });
}
// This device's last copy of a whitelisted GET, shown while the server answers.
export async function cachedApi<T>(path: string): Promise<T | undefined> {
  const cached = await cachedResponse<T>(path);
  return cached === undefined ? undefined : reveal(cached);
}
// A moved note takes the encryption of its new place: what is unlocked is
// re-sealed in the background (the note's menu can finish the rest).
function moved(path: string, method: string, data: unknown) {
  const node = path.match(/^\/api\/nodes\/([\w-]+)$/)?.[1];
  if (!node || method !== 'PATCH' || (data as { parentId?: unknown })?.parentId === undefined)
    return;
  forgetScope();
  void import('./encryption-sync')
    .then(({ syncEncryption }) => syncEncryption(node))
    .catch(() => {});
}
// Signing out drops cached notes and locks every key on this device.
async function signedOut() {
  lockAll();
  forgetScope();
  await clearPrivateCache();
}

// Android's app lock, when its PIN is forgotten: ends the session if the
// server answers in time, and signs this device out either way.
export async function signOutHere() {
  const ended = await Promise.race([
    api('/api/auth/logout', 'POST', {}).then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!ended) await signedOut();
}

// The key a node's content is (or new content below it would be) sealed with.
export async function scopeOf(id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const known = knownScope(id);
  if (known !== undefined) return known;
  return (await nodeKeys(id)).key_id;
}
async function nodeKeys(id: string) {
  const result = await request<{ key_id: string | null; chain: string[] }>(
    `/api/nodes/${id}/keys`,
    'GET',
    undefined,
  );
  rememberScope(id, result.key_id, result.chain);
  return result;
}
// Features the Worker runs on a note's text (青藜, translation, books,
// projects) receive the unlocked keys on the note's path for that request.
const PROCESSING =
  /^\/api\/nodes\/([\w-]+)\/(assistant|translations|paper-translation|project|pages$|insights$|discussions$|organize$|book-note$)/;
export async function keyHeaders(path: string): Promise<Record<string, string>> {
  const node = path.match(PROCESSING)?.[1];
  if (!node || node === 'qingli-global') return {};
  let chain = knownChain(node);
  if (!chain)
    chain = await nodeKeys(node)
      .then((result) => result.chain)
      .catch(() => []);
  const value = chain.length ? await keyHeader(chain) : '';
  return value ? { [KEY_HEADER]: value } : {};
}

type Sealed<T> = { done: true; value: T } | { done: false; data: unknown; scope?: string | null };
const ids = (content: string) =>
  [...content.matchAll(/\/api\/files\/([a-zA-Z0-9_-]{1,80})/g)].map((match) => match[1]);
// A text body sealed and uploaded on its own; the request then names it.
async function sealBody(keyId: string, kind: string, data: Record<string, unknown>) {
  const content = typeof data.content === 'string' ? data.content : '';
  const { content: _content, ...rest } = data;
  const body = await uploadSealed(
    new TextEncoder().encode(content),
    'content.txt',
    'text/plain; charset=utf-8',
    keyId,
  );
  const metadata = kind === 'markdown' ? markdownMetadata(content) : null;
  return {
    ...rest,
    bodyBlobId: body.id,
    attachments: [
      ...new Set([...(Array.isArray(data.attachments) ? data.attachments : []), ...ids(content)]),
    ],
    ...(metadata
      ? {
          metadata: {
            title: await sealString(keyId, metadata.title),
            status: await sealString(keyId, metadata.status),
            excerpt: await sealString(keyId, metadata.summary),
          },
        }
      : {}),
  };
}
async function sealWrite<T>(path: string, method: string, data: unknown): Promise<Sealed<T>> {
  const fields = (data ?? {}) as Record<string, unknown>;
  if (path === '/api/nodes' && method === 'POST' && TEXT_KINDS.includes(fields.kind as never)) {
    const parent = (fields.parentId as string | null | undefined) ?? null;
    const keyId = await scopeOf(parent);
    if (!keyId) return { done: false, data, scope: parent };
    return { done: false, data: await sealBody(keyId, String(fields.kind), fields), scope: parent };
  }
  // A journal entry is created below the journal, with its key.
  const entry = path.match(/^\/api\/nodes\/([\w-]+)\/journal\/entries$/);
  if (entry && method === 'POST') {
    const keyId = await scopeOf(entry[1]);
    if (!keyId) return { done: false, data, scope: entry[1] };
    return { done: false, data: await sealBody(keyId, 'markdown', fields), scope: entry[1] };
  }
  const save = path.match(/^\/api\/nodes\/([\w-]+)\/content$/);
  if (save && method === 'PUT') {
    const keyId = await scopeOf(save[1]);
    if (!keyId) return { done: false, data, scope: save[1] };
    // Only Markdown has summary fields; text notes ignore them.
    return { done: false, data: await sealBody(keyId, 'markdown', fields), scope: save[1] };
  }
  const annotation = path.match(/^\/api\/nodes\/([\w-]+)\/annotations\/([\w-]+)$/);
  if (annotation && (method === 'PUT' || method === 'DELETE')) {
    const keyId = await scopeOf(annotation[1]);
    if (keyId)
      return {
        done: true,
        value: (await sealedAnnotation(annotation[1], annotation[2], keyId, method, fields)) as T,
      };
  }
  return { done: false, data };
}
// An encrypted note's highlights: read, changed and sealed here, then saved
// in place of the list it was read from.
async function sealedAnnotation(
  nodeId: string,
  id: string,
  keyId: string,
  method: string,
  data: Record<string, unknown>,
): Promise<AnnotationList> {
  await keyOrThrow(keyId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const list = await request<AnnotationList>(
      `/api/nodes/${nodeId}/annotations`,
      'GET',
      undefined,
    );
    if (list.locked) throw new LockedError(list.locked);
    const now = Date.now();
    const previous = list.annotations.find((item) => item.id === id);
    let annotations: Annotation[];
    if (method === 'DELETE') {
      if (!previous) return list;
      annotations = list.annotations.filter((item) => item.id !== id);
    } else {
      const next = {
        id,
        quote: String(data.quote ?? '').trim(),
        note: String(data.note ?? '')
          .replace(/\r\n?/g, '\n')
          .trim(),
        color: (data.color ?? 'yellow') as Annotation['color'],
        location: data.location as Annotation['location'],
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      annotations = previous
        ? list.annotations.map((item) => (item.id === id ? next : item))
        : [...list.annotations, next];
    }
    const body = await uploadSealed(
      new TextEncoder().encode(JSON.stringify({ annotations })),
      'content.txt',
      'text/plain; charset=utf-8',
      keyId,
    );
    try {
      const saved = await request<AnnotationList>(`/api/nodes/${nodeId}/annotations`, 'PUT', {
        bodyBlobId: body.id,
        previous: list.body ?? null,
      });
      return { annotations, updatedAt: saved.updatedAt, body: saved.body };
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'ANNOTATIONS_CHANGED') throw error;
    }
  }
  throw new ApiError('批注正在别处保存，请稍后重试。', 409);
}
export async function parse<T>(response: Response): Promise<T> {
  const value = (await response.json().catch(() => {
    // A truncated successful response is not data. In particular, it must not
    // be mistaken for an unauthenticated status and erase offline snapshots.
    if (response.ok) throw new ApiError('服务器响应不完整，请稍后重试。', 502, 'INVALID_RESPONSE');
    return { error: '服务器暂时无法响应，请稍后重试。' };
  })) as {
    error?: string;
    code?: string;
    [detail: string]: unknown;
  };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError('服务器响应不完整，请稍后重试。', 502, 'INVALID_RESPONSE');
  if (!response.ok) {
    if (response.status === 401 && value.code === 'UNAUTHENTICATED') {
      lockEdits();
      await signedOut();
      window.dispatchEvent(new Event('note:unauthenticated'));
    }
    if (response.status === 403 && value.code === 'EDIT_LOCKED') {
      lockEdits();
    }
    const { error, code, ...details } = value;
    throw new ApiError(error || '操作未完成。', response.status, code, details);
  }
  return value as T;
}

export interface StreamRequest<TEvent> {
  path: string;
  data: unknown;
  key?: string;
  signal: AbortSignal;
  onEvent: (event: TEvent) => void;
  maxEventCharacters?: number;
  allowJson?: boolean;
  emptyMessage: string;
  interruptedMessage: string;
}

// Shared transport for server-sent events. It preserves the normal proxy
// readiness and key-header rules while allowing endpoints to return one JSON
// event when a cached result is available.
export async function streamApi<TEvent>(options: StreamRequest<TEvent>): Promise<void> {
  options.signal.throwIfAborted();
  await proxyReady();
  const response = await fetch(options.path, {
    method: 'POST',
    credentials: 'same-origin',
    signal: options.signal,
    headers: {
      'content-type': 'application/json',
      'x-idempotency-key': options.key ?? crypto.randomUUID(),
      ...(await keyHeaders(options.path)),
    },
    body: JSON.stringify(options.data),
  }).catch((error: unknown) => {
    if (!options.signal.aborted) void reportNetworkFailure();
    throw error;
  });
  if (!response.ok) await parse(response);
  if (options.allowJson && response.headers.get('content-type')?.includes('application/json')) {
    const event = await parse<TEvent>(response);
    options.signal.throwIfAborted();
    options.onEvent(event);
    return;
  }
  if (!response.body) throw new Error(options.emptyMessage);
  let finished = false;
  for await (const data of sseData(response.body, options.maxEventCharacters)) {
    options.signal.throwIfAborted();
    const event = JSON.parse(data) as TEvent;
    options.onEvent(event);
    const type = (event as { type?: unknown }).type;
    if (type === 'done' || type === 'error') finished = true;
  }
  if (!finished) throw new Error(options.interruptedMessage);
}

export async function unlockNote(id: string) {
  const result = await api<{ token: string }>('/api/edit/unlock', 'POST', { nodeId: id });
  noteTokens.set(id, result.token);
}
// Bytes sealed with a key, uploaded as one object.
export async function uploadSealed(
  bytes: Uint8Array,
  name: string,
  mime: string,
  keyId: string,
): Promise<FileInfo> {
  const sealed = await sealData(keyId, bytes);
  const response = await uploadRequest(
    `/api/files?name=${encodeURIComponent(name)}&size=${sealed.length}&key=${keyId}&mime=${encodeURIComponent(mime)}`,
    sealed,
  );
  return parse<FileInfo>(response);
}
// `scope` is the node the file will belong to: in an encrypted place the file
// is sealed with its key before it leaves the device.
export async function upload(file: File, scope?: string | null): Promise<FileInfo> {
  const keyId = await scopeOf(scope);
  if (keyId) {
    await keyOrThrow(keyId);
    const { bytes, mime } = await plainUpload(file);
    return uploadSealed(bytes, file.name, mime, keyId);
  }
  const checksum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const response = await uploadRequest(
    `/api/files?name=${encodeURIComponent(file.name)}&size=${file.size}`,
    file, undefined, checksum,
  );
  return parse<FileInfo>(response);
}
export async function uploadRequest(path: string, body: BodyInit, signal?: AbortSignal, checksum?: string) {
  signal?.throwIfAborted();
  await proxyReady();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort(signal.reason);
  const timer = setTimeout(() => controller.abort('timeout'), 5 * 60_000);
  try {
    return await fetch(path, {
      method: 'POST', credentials: 'same-origin', body,
      headers: checksum ? { 'x-note-sha256': checksum } : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!controller.signal.aborted) void reportNetworkFailure();
    throw new ApiError('文件上传超时或连接中断，请保留原文件并重试。', 0, 'UPLOAD_INTERRUPTED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
export const fileUrl = (id: string, download = false) =>
  `/api/files/${encodeURIComponent(id)}${download ? '?download=1' : ''}`;
export const formatBytes = (bytes: number) =>
  bytes < 1000
    ? `${bytes} B`
    : bytes < 1e6
      ? `${(bytes / 1000).toFixed(1)} KB`
      : bytes < 1e9
        ? `${(bytes / 1e6).toFixed(1)} MB`
        : `${(bytes / 1e9).toFixed(2)} GB`;
export const formatDate = (value: number) =>
  new Intl.DateTimeFormat('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(value);
