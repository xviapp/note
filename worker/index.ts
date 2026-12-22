import { resourceUsage, refreshUsage, historyPreview, trimHistory } from './usage';
import { assistantNode } from './assistant';
import type { Env } from './types';
import {
  backupFile,
  createBackup,
  deleteBackup,
  startRestore,
  uploadRestoreFile,
  finishRestore,
} from './backups';
import { BACKUP_METADATA_LIMIT } from '../shared/backup';
import { androidRelease } from './releases';
import { shareSettings, saveShareSettings } from './sharing';
import {
  blogCandidates,
  blogPosts,
  blogSettings,
  blogStatus,
  publishPost,
  regenerateBlogSummary,
  saveBlogSettings,
  saveBlogSummary,
  unpublishPost,
} from './blog';
import { AppError, asError, body, enforceOrigin, idValue, integer, json } from './http';
import { publicAuth, requireSession, accountAuth, editToken, requireEdit } from './auth';
import { requireTokenScope, tokenRoutes } from './tokens';
import {
  createNode,
  getNode,
  listNodes,
  noteDetail,
  operationKey,
  restoreVersion,
  saveNote,
  updateNode,
  versionDetail,
  versionsList,
} from './library';
import { discardFile, serveFile, storageInfo, storageUsage, uploadFile } from './storage';
import { blogServesFile, refreshBlog } from './blog-snapshot';
import { cleanup, deletePreview, listTrash, purgeTrash, restoreTrash, trashNode } from './recovery';
import { favorite, openReading, readingState, saveReading } from './reading';
import { aiSettings, configureProvider, saveAiSettings, testAiSettings } from './deepseek';
import { assistantThreads, chatHistory, clearChat, exportReply, sendChat } from './assistant';
import { uploadChatFile } from './chat-files';
import { CHAT_BODY_BYTE_LIMIT } from '../shared/chat-files';
import { arxivPreview, continueArxiv, importArxiv } from './arxiv';
import { searchNodes } from './search';
import { indexPending } from './note-text';
import { deleteTranslation, getTranslation, translate, translationHistory } from './translation';
import {
  extractGlossary,
  getPaperTranslation,
  saveGlossary,
  translatePaperBlocks,
} from './paper-translation';
import {
  addPage,
  bookPages,
  collectBookNote,
  createDiscussion,
  generateRolePrompt,
  organizeDiscussion,
  pageInsights,
  saveBook,
} from './books';
import {
  deleteAnnotation,
  listAnnotations,
  putAnnotation,
  replaceAnnotations,
} from './annotations';
import {
  createKey,
  encryptionPlan,
  listKeys,
  nodeKeys,
  replaceFields,
  replaceObject,
  rewrapKey,
  setEncryption,
  withKeys,
} from './encryption';
import { createProjectItem, projectOverview, saveProjectStatus } from './projects';
import { journalEntry, journalMonth, quickJournal, saveQuickJournal } from './journals';
import {
  createClip,
  deleteClip,
  getClipKey,
  listClips,
  replaceClipImage,
  setClipEncryption,
  updateClip,
} from './clips';

// Requests that cannot change what the blog shows: saves and version restores
// (a post shows its pinned version), new notes (nothing is public until
// published), reading state, annotations, chat, translations, books, journals,
// projects, clips, uploads, imports, backups (a restore is a private copy),
// tokens and sign-in. Re-sealed objects are checked one by one below: a post
// leaves the blog when the encryption is set, but a file it links may belong
// to another note. Every other change rebuilds the blog snapshot.
const BLOG_UNAFFECTED =
  /^\/api\/(?:auth|edit|search|files|clips|ai|tokens|backups|import|journals)\/|^\/api\/(?:storage\/history|files|clips|tokens|nodes|backups|books\/role-prompt)$|^\/api\/nodes\/[^/]+\/(?:content|annotations|translations|assistant|paper-translation|favorite|open|reading|insights|encryption\/fields|journal|project|project-status|book|pages|book-note|discussions|organize|versions)(?:\/|$)/;
const logSnapshotFailure = (error: unknown) =>
  console.error('Blog snapshot failed', error instanceof Error ? error.message : String(error));
const SEALED_OBJECT = /^\/api\/nodes\/[^/]+\/encryption\/objects\/([a-zA-Z0-9_-]+)$/;
async function refreshesBlog(env: Env, request: Request, url: URL, response: Response) {
  // Auth failures never reach a handler; anything else may have written part of
  // its change before failing (blog settings save the folder, then the pages).
  if ([401, 403, 405].includes(response.status) || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return false;
  if (!url.pathname.startsWith('/api/') || BLOG_UNAFFECTED.test(url.pathname)) return false;
  const sealed = url.pathname.match(SEALED_OBJECT);
  return !sealed || (response.ok && (await blogServesFile(env, sealed[1])));
}

const app = {
  async fetch(request: Request, baseEnv: Env, execution: ExecutionContext): Promise<Response> {
    let env = baseEnv;
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/'))
      return env.ASSETS
        ? env.ASSETS.fetch(request)
        : new Response('页间', { headers: { 'content-type': 'text/plain;charset=utf-8' } });
    configureProvider(env);
    try {
      enforceOrigin(request);
      const publicResponse = await publicAuth(request, env, url.pathname);
      if (publicResponse) return publicResponse;
      const file = url.pathname.match(/^\/api\/files\/([a-zA-Z0-9_-]{1,80})$/);
      const download = request.method === 'GET' || request.method === 'HEAD';
      const session = await requireSession(request, env, download ? file?.[1] : undefined);
      requireTokenScope(session, request.method, url.pathname);
      const tokenResponse = await tokenRoutes(request, env, session, url.pathname);
      if (tokenResponse) return tokenResponse;
      const accountResponse = await accountAuth(request, env, session, url.pathname);
      if (accountResponse) return accountResponse;
      const method = request.method,
        path = url.pathname;
      if (path === '/api/share/settings' && method === 'GET') return json(await shareSettings(env));
      if (path === '/api/journals/quick' && method === 'GET') return json(await quickJournal(env));
      if (path === '/api/journals/quick' && method === 'PUT')
        return json(await saveQuickJournal(env, await body(request)));
      if (path === '/api/share/settings' && method === 'PUT')
        return json(await saveShareSettings(env, await body(request)));
      if (path === '/api/blog/settings' && method === 'GET') return json(await blogSettings(env));
      if (path === '/api/blog/settings' && method === 'PUT')
        return json(await saveBlogSettings(env, await body(request)));
      if (path === '/api/blog/posts' && method === 'GET') return json(await blogPosts(env));
      if (path === '/api/blog/candidates' && method === 'GET') return json(await blogCandidates(env));
      const blogPost = path.match(/^\/api\/blog\/posts\/([a-zA-Z0-9_-]{1,80})$/);
      if (blogPost) {
        if (method === 'GET') return json(await blogStatus(env, blogPost[1]));
        if (method === 'PUT') return json(await publishPost(env, blogPost[1], await body(request)));
        if (method === 'DELETE') return json(await unpublishPost(env, blogPost[1]));
      }
      const blogSummary = path.match(/^\/api\/blog\/posts\/([a-zA-Z0-9_-]{1,80})\/summary$/);
      if (blogSummary) {
        if (method === 'PUT') return json(await saveBlogSummary(env, blogSummary[1], await body(request)));
        if (method === 'POST') return json(await regenerateBlogSummary(env, blogSummary[1]));
      }
      if (path.startsWith('/api/app/android-release') && ['GET', 'HEAD'].includes(method))
        return await androidRelease(request, env);
      if (path === '/api/backups' && method === 'POST') return json(await createBackup(env));
      if (path === '/api/backups/restore' && method === 'POST')
        return json(
          await startRestore(
            env,
            await body(request, BACKUP_METADATA_LIMIT),
            operationKey(request),
          ),
        );
      const backup = path.match(
        /^\/api\/backups\/([a-zA-Z0-9_-]{1,80})(?:\/(commit|files)(?:\/([a-zA-Z0-9_-]{1,80}))?)?$/,
      );
      if (backup) {
        if (!backup[2] && method === 'DELETE') return json(await deleteBackup(env, backup[1]));
        if (backup[2] === 'files' && backup[3] && method === 'GET')
          return await backupFile(env, backup[1], backup[3]);
        if (backup[2] === 'files' && backup[3] && method === 'POST')
          return json(await uploadRestoreFile(env, request, backup[1], backup[3]));
        if (backup[2] === 'commit' && !backup[3] && method === 'POST')
          return json(await finishRestore(env, backup[1]));
      }
      if (path === '/api/edit/unlock' && method === 'POST') {
        const data = await body(request),
          nodeId = idValue(data.nodeId);
        const node = await getNode(env, nodeId);
        if (!['markdown', 'text'].includes(node.kind))
          throw new AppError(400, '这个节点没有可编辑的正文。');
        return json({ token: await editToken(env, session, nodeId) });
      }
      if (path === '/api/storage/resources' && method === 'GET') return json(await resourceUsage(env));
      if (path === '/api/storage/history') {
        if (method === 'GET') return json(await historyPreview(env, Number(url.searchParams.get('keep') ?? -1)));
        if (method === 'DELETE') return json(await trimHistory(env, await body(request)));
      }
      if (path === '/api/storage' && method === 'GET') return json(await storageInfo(env));
      if (path === '/api/storage/usage' && method === 'GET') return json(await storageUsage(env));
      if (path === '/api/encryption/keys' && method === 'GET') return json(await listKeys(env));
      if (path === '/api/encryption/keys' && method === 'POST')
        return json(await createKey(env, await body(request)), 201);
      const encryptionKey = path.match(/^\/api\/encryption\/keys\/([0-9a-f-]{36})$/);
      if (encryptionKey && method === 'PUT')
        return json(await rewrapKey(env, encryptionKey[1], await body(request)));
      if (path === '/api/ai/settings' && method === 'GET') return json(await aiSettings(env));
      if (path === '/api/assistant/threads' && method === 'GET') return json(await assistantThreads(env));
      if (path === '/api/ai/settings' || path === '/api/ai/test') {
        if (path === '/api/ai/settings' && method === 'PUT')
          return json(await saveAiSettings(env, await body(request)));
        if (path === '/api/ai/settings' && method === 'DELETE') {
          await env.DB.prepare('DELETE FROM ai_settings WHERE id=1').run();
          return json(await aiSettings(env));
        }
        if (path === '/api/ai/test' && method === 'POST')
          return json(await testAiSettings(env, await body(request)));
      }
      if (path === '/api/settings' && method === 'PATCH') {
        const data = await body(request),
          quota = integer(data.quotaBytes, '容量上限', 1_000_000, 1_000_000_000_000);
        await env.DB.prepare('UPDATE site SET quota_bytes=? WHERE id=1').bind(quota).run();
        return json(await storageInfo(env));
      }
      if (path === '/api/cleanup' && method === 'POST') {
        return json(await cleanup(env));
      }
      if (path === '/api/clips' && method === 'GET') return json(await listClips(env, url));
      if (path === '/api/clips/key' && method === 'GET') return json(await getClipKey(env));
      if (path === '/api/clips' && method === 'POST')
        return json(await createClip(env, await body(request)), 201);
      if (path === '/api/clips/encryption' && method === 'PUT')
        return json(await setClipEncryption(env, await body(request)));
      const clipImage = path.match(/^\/api\/clips\/objects\/([a-zA-Z0-9_-]{1,80})$/);
      if (clipImage && method === 'PUT')
        return json(await replaceClipImage(env, request, clipImage[1]));
      const clip = path.match(/^\/api\/clips\/([a-zA-Z0-9_-]{1,80})$/);
      if (clip && method === 'PATCH') return json(await updateClip(env, clip[1], await body(request)));
      if (clip && method === 'DELETE') return json(await deleteClip(env, clip[1]));
      if (path === '/api/books/role-prompt' && method === 'POST')
        return json(await generateRolePrompt(env, await body(request)));
      if (path === '/api/nodes' && method === 'GET') return json(await listNodes(env, url));
      if (path === '/api/search' && method === 'GET') return json(await searchNodes(env, url));
      if (path === '/api/search/index' && method === 'POST') return json(await indexPending(env, 10));
      if (path === '/api/nodes' && method === 'POST') {
        return json(await createNode(env, await body(request), operationKey(request), undefined, undefined, true), 201);
      }
      if (path === '/api/import/arxiv/preview' && method === 'GET') {
        return json(await arxivPreview(url.searchParams.get('url'), request.signal));
      }
      if (path === '/api/import/arxiv' && method === 'POST') {
        const result = await importArxiv(
          env,
          session,
          await body(request),
          operationKey(request),
          request.signal,
        );
        return json(result, 'continuation' in result ? 202 : 201);
      }
      if (path === '/api/import/arxiv/continue' && method === 'POST') {
        const result = await continueArxiv(env, session, await body(request), request.signal);
        return json(result, 'continuation' in result ? 202 : 201);
      }
      if (path === '/api/files' && method === 'POST') {
        const f = await uploadFile(env, request);
        return json({ id: f.id, name: f.name, mime: f.mime, size: f.size, key_id: f.key_id }, 201);
      }
      if (file) {
        if (download) return await serveFile(env, request, file[1], session.download);
        if (method === 'DELETE') {
          if (!(await discardFile(env, file[1])))
            throw new AppError(409, '文件仍被笔记或历史版本引用。');
          return json({ ok: true });
        }
      }
      if (path === '/api/trash' && method === 'GET') return json({ batches: await listTrash(env) });
      const trash = path.match(/^\/api\/trash\/([a-zA-Z0-9_-]+)(\/restore)?$/);
      if (trash) {
        if (method === 'POST' && trash[2]) return json(await restoreTrash(env, trash[1]));
        if (method === 'DELETE' && !trash[2]) {
          await purgeTrash(env, trash[1]);
          execution.waitUntil(cleanup(env));
          return json({ ok: true });
        }
      }
      const note = path.match(/^\/api\/nodes\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (note) {
        const id = note[1],
          action = note[2] || '';
        // Features the Worker runs on the note's text receive its keys.
        if (
          /^(assistant|translations|paper-translation|project|pages$|insights$|discussions$|organize$|book-note$)/.test(
            action,
          )
        )
          env = await withKeys(env, request);
        if (!action && method === 'GET') return json(await noteDetail(env, id));
        if (action === 'keys' && method === 'GET') return json(await nodeKeys(env, id));
        if (action === 'encryption' && method === 'PUT')
          return json(await setEncryption(env, id, await body(request)));
        if (action === 'encryption/plan' && method === 'GET')
          return json(await encryptionPlan(env, id, url));
        if (action === 'encryption/fields' && method === 'POST')
          return json(await replaceFields(env, id, await body(request)));
        const sealedObject = action.match(/^encryption\/objects\/([a-zA-Z0-9_-]+)$/);
        if (sealedObject && method === 'PUT')
          return json(await replaceObject(env, request, id, sealedObject[1]));
        if (action === 'project' && method === 'GET') return json(await projectOverview(env, id));
        if (action === 'journal' && method === 'GET') return json(await journalMonth(env, id, url));
        if (action === 'journal/entries' && method === 'POST')
          return json(await journalEntry(env, id, await body(request), operationKey(request)));
        if (action === 'project/items' && method === 'POST')
          return json(
            await createProjectItem(env, id, await body(request), operationKey(request)),
            201,
          );
        if (action === 'project-status' && method === 'PUT') {
          await requireEdit(request, env, session, id);
          return json(await saveProjectStatus(env, id, await body(request), operationKey(request)));
        }
        if (action === 'paper-translation' && method === 'GET')
          return json(await getPaperTranslation(env, id, url));
        if (action === 'paper-translation' && method === 'POST')
          return json(await translatePaperBlocks(env, request, id, await body(request)));
        if (action === 'paper-translation/glossary' && method === 'POST')
          return json(await extractGlossary(env, request, id, await body(request)));
        if (action === 'paper-translation/glossary' && method === 'PUT')
          return json(await saveGlossary(env, id, await body(request)));
        if (action === 'book' && method === 'PUT')
          return json(await saveBook(env, id, await body(request)));
        if (action === 'pages' && method === 'POST')
          return json(await addPage(env, id, await body(request), operationKey(request)), 201);
        if (action === 'pages' && method === 'GET') return json(await bookPages(env, id));
        if (action === 'book-note' && method === 'POST')
          return json(await collectBookNote(env, id, operationKey(request)));
        if (action === 'insights' && method === 'POST') return json(await pageInsights(env, id));
        if (action === 'discussions' && method === 'POST')
          return json(
            await createDiscussion(env, id, await body(request), operationKey(request)),
            201,
          );
        if (action === 'organize' && method === 'POST')
          return json(
            await organizeDiscussion(env, id, await body(request), operationKey(request)),
          );
        if (action === 'annotations' && method === 'GET')
          return json(await listAnnotations(env, id));
        if (action === 'annotations' && method === 'PUT')
          return json(await replaceAnnotations(env, id, await body(request)));
        const annotation = action.match(/^annotations\/([a-zA-Z0-9_-]+)$/);
        if (annotation && method === 'PUT')
          return json(await putAnnotation(env, id, annotation[1], await body(request)));
        if (annotation && method === 'DELETE')
          return json(await deleteAnnotation(env, id, annotation[1]));
        if (action === 'translations' && method === 'GET')
          return json(
            await translationHistory(
              env,
              id,
              integer(Number(url.searchParams.get('offset') || 0), '分页位置'),
            ),
          );
        if (action === 'translations' && method === 'POST')
          return await translate(
            env,
            execution,
            request,
            id,
            await body(request),
            operationKey(request),
          );
        const translation = action.match(/^translations\/([a-zA-Z0-9_-]+)$/);
        if (translation && method === 'GET')
          return json(await getTranslation(env, id, translation[1]));
        if (translation && method === 'DELETE') {
          await deleteTranslation(env, id, translation[1]);
          return json({ ok: true });
        }
        if (action === 'assistant/files' && method === 'POST') {
          await assistantNode(env, id);
          return json(await uploadChatFile(env, request), 201);
        }
        if (action === 'assistant' && method === 'GET')
          return json(
            await chatHistory(
              env,
              id,
              integer(
                Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER),
                '分页位置',
                1,
              ),
            ),
          );
        if (action === 'assistant' && method === 'POST')
          return await sendChat(
            env,
            execution,
            request,
            id,
            await body(
              request,
              CHAT_BODY_BYTE_LIMIT,
              '本次对话数据超过 16 MiB，请减少附件或缩小 PDF 页码范围。',
            ),
            operationKey(request),
          );
        if (action === 'assistant' && method === 'DELETE') {
          await clearChat(env, id);
          execution.waitUntil(cleanup(env));
          return json({ ok: true });
        }
        const reply = action.match(/^assistant\/([a-zA-Z0-9_-]+)\/export$/);
        if (reply && method === 'POST') {
          return json(await exportReply(env, id, reply[1]), 201);
        }
        if (action === 'favorite' && method === 'PUT') {
          await favorite(env, id, (await body(request)).enabled);
          return json({ ok: true });
        }
        if (action === 'open' && method === 'POST') return json(await openReading(env, id));
        if (action === 'reading' && method === 'GET') return json(await readingState(env, id));
        if (action === 'reading' && method === 'PUT')
          return json(await saveReading(env, id, await body(request)));
        if (action === 'delete-preview' && method === 'GET')
          return json(await deletePreview(env, id));
        if (action === 'versions' && method === 'GET')
          return json({ versions: await versionsList(env, id) });
        const version = action.match(/^versions\/([a-zA-Z0-9_-]+)(\/restore)?$/);
        if (version && method === 'GET' && !version[2]) {
          const { bodyId: _bodyId, ...result } = await versionDetail(env, id, version[1]);
          return json(result);
        }
        if (!action && method === 'PATCH')
          return json(await updateNode(env, id, await body(request)));
        if (!action && method === 'DELETE')
          return json(await trashNode(env, id, (await body(request)).count));
        if (action === 'content' && method === 'PUT') {
          await requireEdit(request, env, session, id);
          return json(await saveNote(env, id, await body(request), operationKey(request), undefined, true));
        }
        if (version && method === 'POST' && version[2]) {
          await requireEdit(request, env, session, id);
          return json(
            await restoreVersion(
              env,
              id,
              version[1],
              (await body(request)).revision,
              operationKey(request),
            ),
          );
        }
      }
      return json({ error: '此操作不存在。' }, 404);
    } catch (error) {
      const known = asError(error);
      if (known.status === 500)
        console.error('API error', error instanceof Error ? error.message : String(error));
      return json({ ...known.details, error: known.message, code: known.code }, known.status);
    }
  },
};

export default {
  async fetch(request: Request, env: Env, execution: ExecutionContext): Promise<Response> {
    const response = await app.fetch(request, env, execution);
    // Before answering, so a post taken offline is gone once the app says so,
    // and under waitUntil, so a client that hangs up does not cancel it.
    const refresh = refreshesBlog(env, request, new URL(request.url), response)
      .then(async (needed) => {
        if (needed) await refreshBlog(env);
      })
      .catch(logSnapshotFailure);
    execution.waitUntil(refresh);
    await refresh;
    return response;
  },
  async scheduled(
    event: ScheduledController,
    env: Env,
    execution: ExecutionContext,
  ): Promise<void> {
    // Use the scheduled slot, so delayed delivery still runs the intended maintenance.
    const slot = Math.floor(event.scheduledTime / (30 * 60_000));
    if (env.CF_ANALYTICS_TOKEN && slot % 2 === 0)
      execution.waitUntil(refreshUsage(env).catch(() => console.warn('Analytics refresh failed')));
    execution.waitUntil(
      cleanup(env, { files: slot % 12 === 0, idempotency: slot % 48 === 0 }).finally(() =>
        refreshBlog(env).catch(logSnapshotFailure),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
