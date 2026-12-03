/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../worker/index';
import type { Env } from '../worker/types';
import type { FileInfo, NoteDetail, NoteNode } from '../shared/types';
import type { AnnotationList } from '../shared/annotations';
import type { ChatEvent, ChatHistory } from '../shared/assistant';
import { sseData } from '../shared/sse';
import {
  DecryptionError,
  exportContentKey,
  fromBase64Url,
  keyCheck,
  keyChain,
  newContentKey,
  newSalt,
  openBytes,
  openText,
  passwordKey,
  plainSize,
  sealBytes,
  sealedKeyId,
  sealedSize,
  sealedTextKeyId,
  sealText,
  toBase64Url,
  unwrapContentKey,
  wrapContentKey,
  type EncryptionPlan,
} from '../shared/encryption';

const bindings = env as unknown as Env & {
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
let cookie = '';
let contexts: ExecutionContext[] = [];
beforeAll(() => applyD1Migrations(bindings.DB, bindings.TEST_MIGRATIONS));
async function request(
  path: string,
  method = 'GET',
  data?: unknown,
  headers: Record<string, string> = {},
) {
  const context = createExecutionContext();
  contexts.push(context);
  const raw = data instanceof Uint8Array;
  return worker.fetch(
    new Request(`https://notes.test${path}`, {
      method,
      headers: {
        origin: 'https://notes.test',
        ...(raw ? {} : { 'content-type': 'application/json' }),
        cookie,
        'x-idempotency-key': crypto.randomUUID(),
        ...headers,
      },
      body: data === undefined ? undefined : raw ? new Uint8Array(data) : JSON.stringify(data),
    }),
    bindings,
    context,
  );
}
async function ok<T = Record<string, unknown>>(
  path: string,
  method = 'GET',
  data?: unknown,
  headers?: Record<string, string>,
) {
  const response = await request(path, method, data, headers);
  expect(response.ok, await response.clone().text()).toBe(true);
  return response.json() as Promise<T>;
}
// A key as a device creates it (fewer iterations than the app, for speed).
async function newKey() {
  const key = await newContentKey();
  const salt = newSalt();
  const record = {
    id: crypto.randomUUID(),
    salt,
    iterations: 100_000,
    wrapped: await wrapContentKey(
      await passwordKey('secret-1', salt, 100_000),
      await exportContentKey(key),
    ),
    check_value: await keyCheck(key),
  };
  await ok('/api/encryption/keys', 'POST', record);
  const header = { 'x-note-keys': `${record.id}.${toBase64Url(await exportContentKey(key))}` };
  return { id: record.id, key, record, header };
}
async function uploadSealed(
  key: CryptoKey,
  keyId: string,
  text: string,
  mime = 'text/plain; charset=utf-8',
) {
  const sealed = await sealBytes(key, keyId, new TextEncoder().encode(text));
  return ok<FileInfo>(
    `/api/files?name=content.txt&size=${sealed.length}&key=${keyId}&mime=${encodeURIComponent(mime)}`,
    'POST',
    sealed,
  );
}
async function encryptedFolder() {
  const folder = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'folder', title: '日记' });
  const key = await newKey();
  await ok(`/api/nodes/${folder.id}/encryption`, 'PUT', { encryption: key.id });
  return { folder, ...key };
}
beforeEach(async () => {
  contexts = [];
  cookie = '';
  await bindings.DB.batch([
    bindings.DB.prepare('DELETE FROM nodes'),
    bindings.DB.prepare('DELETE FROM trash_batches'),
    bindings.DB.prepare('DELETE FROM blobs'),
    bindings.DB.prepare('DELETE FROM encryption_keys'),
    bindings.DB.prepare('DELETE FROM idempotency'),
    bindings.DB.prepare('DELETE FROM sessions'),
    bindings.DB.prepare('DELETE FROM login_attempts'),
    bindings.DB.prepare('DELETE FROM ai_settings'),
    bindings.DB.prepare(
      'UPDATE site SET password_hash=NULL,password_salt=NULL,auth_epoch=0,quota_bytes=8000000000,allocated_bytes=0 WHERE id=1',
    ),
  ]);
  const objects = await bindings.FILES.list();
  if (objects.objects.length)
    await bindings.FILES.delete(objects.objects.map((object) => object.key));
  const setup = await request('/api/auth/setup', 'POST', {
    token: bindings.SETUP_TOKEN,
    password: 'Note2026',
  });
  cookie = setup.headers.get('set-cookie')!.split(';')[0];
});
afterEach(async () => {
  await Promise.all(contexts.map(waitOnExecutionContext));
  vi.restoreAllMocks();
});

describe('sealed format', () => {
  it('round-trips across chunks and refuses tampering', async () => {
    const key = await newContentKey();
    const id = crypto.randomUUID();
    const plain = new Uint8Array(65_536 * 2 + 17).map((_, i) => (i * 31) % 251);
    const sealed = await sealBytes(key, id, plain);
    expect(sealed.length).toBe(sealedSize(plain.length));
    expect(plainSize(sealed.length)).toBe(plain.length);
    expect(sealedKeyId(sealed)).toBe(id);
    expect(await openBytes(key, sealed)).toEqual(plain);
    const flipped = sealed.slice();
    flipped[100] ^= 1;
    await expect(openBytes(key, flipped)).rejects.toBeInstanceOf(DecryptionError);
    // Dropping the last chunk is caught by the final-chunk flag.
    await expect(openBytes(key, sealed.slice(0, 48 + 2 * (65_536 + 16)))).rejects.toBeInstanceOf(
      DecryptionError,
    );
    const empty = await sealBytes(key, id, new Uint8Array());
    expect(await openBytes(key, empty)).toEqual(new Uint8Array());
    const text = await sealText(key, id, '摘要');
    expect(sealedTextKeyId(text)).toBe(id);
    expect(await openText(key, text)).toBe('摘要');
  });
  it('unwraps only with the right password', async () => {
    const salt = newSalt();
    const raw = await exportContentKey(await newContentKey());
    const wrapped = await wrapContentKey(await passwordKey('right', salt, 100_000), raw);
    expect(await unwrapContentKey(await passwordKey('right', salt, 100_000), wrapped)).toEqual(raw);
    await expect(
      unwrapContentKey(await passwordKey('wrong', salt, 100_000), wrapped),
    ).rejects.toBeInstanceOf(DecryptionError);
  });
  it('follows inheritance along a path', () => {
    expect(
      keyChain([
        { encryption: 'a' },
        { encryption: null },
        { encryption: 'none' },
        { encryption: 'b' },
      ]),
    ).toEqual(['a', 'b']);
  });
});

describe('encrypted notes', () => {
  it('stores bodies sealed on the device and never accepts plain text there', async () => {
    const { folder, id, key } = await encryptedFolder();
    const refused = await request('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: folder.id,
      content: '秘密',
    });
    expect(refused.status).toBe(409);
    expect((await refused.json<{ code: string }>()).code).toBe('ENCRYPTION_CHANGED');

    const body = await uploadSealed(key, id, '# 标题\n\n秘密');
    expect(body.key_id).toBe(id);
    const title = await sealText(key, id, '标题');
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: folder.id,
      bodyBlobId: body.id,
      attachments: [],
      metadata: { title },
    });
    expect(note.key_id).toBe(id);
    expect(note.metadata_title).toBe(title);
    const detail = await ok<NoteDetail>(`/api/nodes/${note.id}`);
    expect(detail.content).toBe('');
    expect(detail.breadcrumbs.map((part) => part.encryption)).toEqual([id, null]);
    const opened = await openBytes(key, fromBase64Url(detail.sealed!));
    expect(new TextDecoder().decode(opened)).toBe('# 标题\n\n秘密');
    const stored = await bindings.FILES.get(`objects/${body.id}`);
    expect(new TextDecoder().decode(await stored!.arrayBuffer())).not.toContain('秘密');

    // A child may opt out.
    const plain = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'folder',
      parentId: folder.id,
      title: '公开',
    });
    await ok(`/api/nodes/${plain.id}/encryption`, 'PUT', { encryption: 'none' });
    const open = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'text',
      parentId: plain.id,
      content: '公开内容',
    });
    expect(open.key_id).toBeNull();
    expect((await ok<NoteDetail>(`/api/nodes/${open.id}`)).content).toBe('公开内容');
    // Sealed text is refused in a plain place.
    const misplaced = await uploadSealed(key, id, 'x');
    const wrong = await request('/api/nodes', 'POST', {
      kind: 'text',
      parentId: plain.id,
      bodyBlobId: misplaced.id,
    });
    expect(wrong.status).toBe(409);
  });
  it('checks sealed uploads and serves them as opaque bytes', async () => {
    const { id, key } = await encryptedFolder();
    const other = crypto.randomUUID();
    const sealed = await sealBytes(key, other, new TextEncoder().encode('x'));
    const mismatch = await request(
      `/api/files?name=a.txt&size=${sealed.length}&key=${id}&mime=text%2Fplain`,
      'POST',
      sealed,
    );
    expect(mismatch.status).toBe(400);
    const file = await uploadSealed(key, id, 'hello', 'image/png');
    const served = await request(`/api/files/${file.id}`);
    expect(served.headers.get('content-type')).toBe('application/octet-stream');
    expect(served.headers.get('x-note-key')).toBe(id);
    expect(served.headers.get('content-disposition')).toMatch(/^attachment/);
  });
  it('gives the Worker the key only with the request that needs it', async () => {
    const { folder, id, key, header } = await encryptedFolder();
    const body = await uploadSealed(key, id, '正文');
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'text',
      parentId: folder.id,
      bodyBlobId: body.id,
    });
    expect((await request(`/api/nodes/${note.id}/assistant`)).status).toBe(423);
    expect(
      (await ok(`/api/nodes/${note.id}/assistant`, 'GET', undefined, header)).messages,
    ).toEqual([]);
    const bad = await request(`/api/nodes/${note.id}/assistant`, 'GET', undefined, {
      'x-note-keys': `${id}.${toBase64Url(await exportContentKey(await newContentKey()))}`,
    });
    expect(bad.status).toBe(400);
    expect(await ok(`/api/nodes/${note.id}/keys`)).toEqual({ key_id: id, chain: [id] });
  });
  it('seals reasoning with the reply and requires the note key to read it', async () => {
    const { folder, id, key, header } = await encryptedFolder();
    const body = await uploadSealed(key, id, '正文');
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'text', parentId: folder.id, bodyBlobId: body.id,
    });
    await ok('/api/ai/settings', 'PUT', { apiKey: 'sk-encryption-test-only', thinkingLevel: 'high' });
    const reasoning = '这段思考需要与正式回答一起加密。';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { content: '正式回答' } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    const response = await request(`/api/nodes/${note.id}/assistant`, 'POST', { content: '解释一下' }, header);
    expect(response.status).toBe(200);
    const events: ChatEvent[] = [];
    for await (const event of sseData(response.body!)) events.push(JSON.parse(event));
    expect(events.at(-1)).toMatchObject({ type: 'done', message: { content: '正式回答', reasoning } });
    expect((await request(`/api/nodes/${note.id}/assistant`)).status).toBe(423);
    const history = await ok<ChatHistory>(`/api/nodes/${note.id}/assistant`, 'GET', undefined, header);
    expect(history.messages.at(-1)).toMatchObject({ content: '正式回答', reasoning });
    const stored = await bindings.DB.prepare(
      "SELECT b.key_id,b.object_key FROM blobs b JOIN assistant_messages m ON m.body_blob_id=b.id WHERE m.node_id=? AND m.role='assistant'",
    ).bind(note.id).first<{ key_id: string; object_key: string }>();
    expect(stored?.key_id).toBe(id);
    const bytes = new Uint8Array(await (await bindings.FILES.get(stored!.object_key))!.arrayBuffer());
    expect(sealedKeyId(bytes)).toBe(id);
    expect(new TextDecoder().decode(bytes)).not.toContain(reasoning);
    expect(JSON.parse(new TextDecoder().decode(await openBytes(key, bytes)))).toEqual({
      content: '正式回答', reasoning,
    });
  });
  it('keeps encrypted highlights out of the search index', async () => {
    const { folder, id, key } = await encryptedFolder();
    const body = await uploadSealed(key, id, '正文');
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'text',
      parentId: folder.id,
      bodyBlobId: body.id,
    });
    // The Worker cannot write a plain list for an encrypted note.
    expect(
      (
        await request(`/api/nodes/${note.id}/annotations/a1`, 'PUT', {
          quote: '正文',
          note: '',
          location: { kind: 'text', start: 0, end: 2, exact: '正文', prefix: '', suffix: '' },
        })
      ).status,
    ).toBe(423);
    const first = await uploadSealed(key, id, JSON.stringify({ annotations: [{ id: 'a1' }] }));
    const saved = await ok<AnnotationList>(`/api/nodes/${note.id}/annotations`, 'PUT', {
      bodyBlobId: first.id,
      previous: null,
    });
    const list = await ok<AnnotationList>(`/api/nodes/${note.id}/annotations`);
    expect(list.body).toBe(saved.body);
    expect(list.sealed).toBeTruthy();
    // A save based on an older list is refused.
    const second = await uploadSealed(key, id, JSON.stringify({ annotations: [] }));
    const stale = await request(`/api/nodes/${note.id}/annotations`, 'PUT', {
      bodyBlobId: second.id,
      previous: null,
    });
    expect((await stale.json<{ code: string }>()).code).toBe('ANNOTATIONS_CHANGED');
    const row = await bindings.DB.prepare('SELECT search_text FROM annotations WHERE node_id=?')
      .bind(note.id)
      .first<{ search_text: string }>();
    expect(row!.search_text).toBe('');
  });
  it('keeps encrypted notes out of body search', async () => {
    const indexed = async () =>
      (await bindings.DB.prepare('SELECT node_id FROM note_text ORDER BY node_id').all<{ node_id: string }>())
        .results.map((row) => row.node_id);
    const search = async (q: string) =>
      (await ok<{ results: NoteNode[] }>(`/api/search?q=${encodeURIComponent(q)}`)).results.map((n) => n.id);
    const folder = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'folder', title: '私人' });
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: folder.id,
      content: '不想被搜到的正文',
    });
    const loose = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'markdown', content: '移进去的正文' });
    expect(await search('的正文')).toHaveLength(2);
    // Setting a password drops the plain text at once, before re-encryption.
    const { id, key, header } = await newKey();
    await ok(`/api/nodes/${folder.id}/encryption`, 'PUT', { encryption: id });
    expect(await indexed()).toEqual([loose.id]);
    // Even a stale plaintext index may never become a listing preview.
    await bindings.DB.prepare('INSERT INTO note_text(node_id,version_id,body) VALUES(?,?,?)')
      .bind(note.id, note.current_version_id, '不应出现在摘要里的明文').run();
    const listing = await ok<{ nodes: NoteNode[] }>(`/api/nodes?parent=${folder.id}`);
    expect(listing.nodes.find((node) => node.id === note.id)!.preview).toBeNull();
    await bindings.DB.prepare('DELETE FROM note_text WHERE node_id=?').bind(note.id).run();
    expect(await search('不想被搜到')).toEqual([]);
    // So does moving a note into the encrypted folder.
    await ok(`/api/nodes/${loose.id}`, 'PATCH', { revision: loose.revision, parentId: folder.id });
    expect(await indexed()).toEqual([]);
    // Still-plain bodies below an encrypted folder are not indexed again.
    expect(await ok('/api/search/index', 'POST', {})).toEqual({ indexed: 0, more: false });
    // Text the Worker writes with the folder's key is not indexed either.
    const sealed = await uploadSealed(key, id, '设备加密的正文');
    await ok(
      '/api/nodes',
      'POST',
      { kind: 'markdown', parentId: folder.id, bodyBlobId: sealed.id },
      header,
    );
    expect(await indexed()).toEqual([]);
    // A note set back to plain is indexed again once its body is plain.
    await ok(`/api/nodes/${note.id}/encryption`, 'PUT', { encryption: 'none' });
    expect(await ok('/api/search/index', 'POST', {})).toEqual({ indexed: 1, more: false });
    expect(await search('不想被搜到')).toEqual([note.id]);
  });
  it('re-encrypts existing content in place', async () => {
    const folder = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'folder', title: '旧笔记' });
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: folder.id,
      content: '---\nstatus: done\n---\n旧内容',
    });
    const { id, key } = await newKey();
    await ok(`/api/nodes/${folder.id}/encryption`, 'PUT', { encryption: id });
    const plan = await ok<EncryptionPlan>(`/api/nodes/${folder.id}/encryption/plan`);
    expect(plan.objects).toHaveLength(1);
    const [object] = plan.objects;
    expect(object).toMatchObject({ kind: 'body', target: id, key_id: null, current: 1 });
    const plain = await request(`/api/files/${object.id}`);
    const sealed = await sealBytes(key, id, new Uint8Array(await plain.arrayBuffer()));
    // The wrong key (or none) is refused.
    expect(
      (
        await request(
          `/api/nodes/${folder.id}/encryption/objects/${object.id}`,
          'PUT',
          new TextEncoder().encode('plain'),
        )
      ).status,
    ).toBe(409);
    await ok(`/api/nodes/${folder.id}/encryption/objects/${object.id}`, 'PUT', sealed);
    await ok(`/api/nodes/${folder.id}/encryption/fields`, 'POST', {
      fields: [
        {
          table: 'nodes',
          node_id: note.id,
          version_id: object.version_id,
          status: await sealText(key, id, 'done'),
        },
      ],
    });
    expect((await ok<EncryptionPlan>(`/api/nodes/${folder.id}/encryption/plan`)).objects).toEqual(
      [],
    );
    const detail = await ok<NoteDetail>(`/api/nodes/${note.id}`);
    expect(detail.sealed).toBeTruthy();
    expect(sealedTextKeyId(detail.metadata_status)).toBe(id);
    const site = await bindings.DB.prepare('SELECT allocated_bytes FROM site WHERE id=1').first<{
      allocated_bytes: number;
    }>();
    const blobs = await bindings.DB.prepare('SELECT SUM(size) size FROM blobs').first<{
      size: number;
    }>();
    expect(site!.allocated_bytes).toBe(blobs!.size);
    expect((await bindings.FILES.list({ prefix: 'objects/' })).objects).toHaveLength(1);
  });
  it('gives each note its own copy of a file another place uses', async () => {
    const image = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const file = await ok<FileInfo>(`/api/files?name=a.svg&size=${image.length}`, 'POST', image);
    const owner = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'markdown',
      content: `![](/api/files/${file.id})`,
      attachments: [file.id],
    });
    const { folder, id, key } = await encryptedFolder();
    const plainFolder = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'folder', title: '公开' });
    // Linking the owner's file from another note asks the device for a copy.
    const refused = await request('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: plainFolder.id,
      content: `![](/api/files/${file.id})`,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'FILES_SHARED',
      files: [{ id: file.id, name: 'a.svg' }],
    });
    const copy = await ok<FileInfo>(`/api/files?name=a.svg&size=${image.length}`, 'POST', image);
    await ok('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: plainFolder.id,
      content: `![](/api/files/${copy.id})`,
      copies: { [file.id]: copy.id },
    });
    // A file shared before this rule: re-encrypting it for one note is refused...
    const note = await ok<NoteNode>('/api/nodes', 'POST', {
      kind: 'markdown',
      parentId: folder.id,
      bodyBlobId: (await uploadSealed(key, id, '旧图')).id,
    });
    const version = await bindings.DB.prepare('SELECT current_version_id v FROM nodes WHERE id=?')
      .bind(note.id)
      .first<{ v: string }>();
    await bindings.DB.prepare('INSERT INTO version_assets(version_id,blob_id) VALUES(?,?)')
      .bind(version!.v, file.id)
      .run();
    const plan = await ok<EncryptionPlan>(`/api/nodes/${folder.id}/encryption/plan`);
    expect(plan.objects.map((object) => object.id)).toEqual([file.id]);
    const sealed = await sealBytes(key, id, image);
    const shared = await request(
      `/api/nodes/${folder.id}/encryption/objects/${file.id}`,
      'PUT',
      sealed,
    );
    expect(shared.status).toBe(409);
    expect((await shared.json<{ code: string }>()).code).toBe('FILES_SHARED');
    const kept = await bindings.DB.prepare('SELECT key_id FROM blobs WHERE id=?')
      .bind(file.id)
      .first<{ key_id: string | null }>();
    expect(kept!.key_id).toBeNull();
    // ...and saving the note with a sealed copy separates it, older versions included.
    const own = await ok<FileInfo>(
      `/api/files?name=a.svg&size=${sealed.length}&key=${id}&mime=image%2Fsvg%2Bxml`,
      'POST',
      sealed,
    );
    const { token } = await ok<{ token: string }>('/api/edit/unlock', 'POST', { nodeId: note.id });
    const body = await uploadSealed(key, id, `![](/api/files/${own.id})`);
    const saved = await request(
      `/api/nodes/${note.id}/content`,
      'PUT',
      { bodyBlobId: body.id, revision: 1, attachments: [own.id], copies: { [file.id]: own.id } },
      { 'x-note-edit': token },
    );
    expect(saved.ok, await saved.clone().text()).toBe(true);
    expect((await ok<EncryptionPlan>(`/api/nodes/${folder.id}/encryption/plan`)).objects).toEqual([]);
    const left = await bindings.DB.prepare(
      'SELECT COUNT(*) n FROM version_assets a JOIN versions v ON v.id=a.version_id WHERE v.node_id=? AND a.blob_id=?',
    )
      .bind(note.id, file.id)
      .first<{ n: number }>();
    expect(left!.n).toBe(0);
    const ownerDetail = await ok<NoteDetail>(`/api/nodes/${owner.id}`);
    expect(ownerDetail.attachments.map((item) => item.id)).toEqual([file.id]);
  });
  it('includes covers and electronic editions in book encryption plans', async () => {
    const book = await ok<NoteNode>('/api/nodes', 'POST', { kind: 'folder', title: '加密书籍', book: {} });
    const other = await newKey();
    const cover = await uploadSealed(other.key, other.id, 'unused', 'image/jpeg');
    const misplaced = await uploadSealed(other.key, other.id, 'another-edition', 'application/epub+zip');
    const path = `/api/nodes/${book.id}/book`;
    expect((await request(path, 'PUT', { coverId: cover.id })).status).toBe(400);
    expect((await request(path, 'PUT', { sourceId: misplaced.id })).status).toBe(400);
    const key = await newKey();
    await ok(`/api/nodes/${book.id}/encryption`, 'PUT', { encryption: key.id });
    const correct = await uploadSealed(key.key, key.id, 'sealed-cover', 'image/jpeg');
    const epub = await uploadSealed(key.key, key.id, 'this-edition', 'application/epub+zip');
    await ok(path, 'PUT', { coverId: correct.id, sourceId: epub.id });
    expect((await ok<NoteDetail>(`/api/nodes/${book.id}`)).book?.source).toMatchObject({
      id: epub.id, mime: 'application/epub+zip', key_id: key.id,
    });
    await ok(`/api/nodes/${book.id}/encryption`, 'PUT', { encryption: 'none' });
    const plan = await ok<EncryptionPlan>(`/api/nodes/${book.id}/encryption/plan`);
    expect(plan.objects).toHaveLength(2);
    expect(plan.objects).toEqual(expect.arrayContaining([correct, epub].map((file) =>
      expect.objectContaining({ id: file.id, kind: 'file', key_id: key.id, target: null }),
    )));
  });
});
