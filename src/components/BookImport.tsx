import { useRef, useState } from 'react';
import { api, upload } from '../api';
import { pagePhoto } from '../books';
import { sniffMime } from '../../shared/encryption';
import type { NoteNode } from '../../shared/types';
import { canImportFolders } from '../vault-import';
import { checkSource, openPackage, packVolume } from '../html-book';
import { Modal } from './Primitives';

async function planImport(input: File | File[], parent: string | null) {
  const folder = Array.isArray(input);
  const name = folder
    ? input[0].webkitRelativePath.split('/')[0]
    : input.name.replace(/\.[^.]+$/, '');
  const pkg = folder || !/\.(pdf|epub)$/i.test(input.name) ? await openPackage(input, name) : null;
  if (!folder && !pkg) await checkSource(input);
  const title = pkg?.title ?? name;
  const volumes = pkg?.volumes ?? [{ title, author: '', entry: '', cover: undefined }];
  const ids = volumes.map(() => crypto.randomUUID());
  const folderKey = crypto.randomUUID();
  let root: NoteNode | undefined;
  let done = 0;
  let sourceId: string | undefined;
  let coverId: string | undefined;
  return {
    title,
    volumes,
    close: () => pkg?.close(),
    async run(progress: (message: string) => void) {
      if (!root && volumes.length > 1) {
        root = await api<NoteNode>(
          '/api/nodes',
          'POST',
          { parentId: parent, kind: 'folder', title },
          folderKey,
        );
      }
      while (done < volumes.length) {
        const volume = volumes[done];
        const parentId = root?.id ?? parent;
        progress(`正在导入 ${done + 1}/${volumes.length} · ${volume.title}`);
        if (!sourceId) {
          const file = pkg ? await packVolume(pkg, volume, ids) : (input as File);
          sourceId = (await upload(file, parentId)).id;
        }
        if (pkg && volume.cover && !coverId) {
          const blob = await pkg.read(volume.cover);
          const type = sniffMime(new Uint8Array(await blob.slice(0, 64).arrayBuffer()));
          const image = await pagePhoto(new File([blob], 'cover', { type }));
          coverId = (await upload(image, parentId)).id;
        }
        const node = await api<NoteNode>(
          '/api/nodes',
          'POST',
          {
            parentId,
            kind: 'folder',
            title: volume.title,
            id: ids[done],
            book: { author: volume.author, sourceId, coverId },
          },
          ids[done],
        );
        root ??= node;
        done++;
        sourceId = coverId = undefined;
      }
      return root!;
    },
  };
}

export default function BookImport({
  parent,
  onClose,
  onSaved,
}: {
  parent: string | null;
  onClose: () => void;
  onSaved: (node: NoteNode) => void;
}) {
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof planImport>>>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const started = useRef(false);
  async function choose(input: HTMLInputElement, folder = false) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    setError('');
    setStatus('正在读取目录…');
    try {
      setPlan(await planImport(folder ? files : files[0], parent));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStatus('');
    }
  }
  async function run() {
    if (!plan || status) return;
    started.current = true;
    setError('');
    setStatus('正在导入…');
    try {
      const node = await plan.run(setStatus);
      await plan.close();
      onSaved(node);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStatus('');
    }
  }
  function close() {
    if (status) return;
    void plan?.close();
    onClose();
  }
  return (
    <Modal title="导入书籍" onClose={close}>
      <div className="form-stack">
        {!plan ? (
          <>
            <label>
              PDF、EPUB、HTML 书籍包或 ZIP
              <input
                type="file"
                accept=".pdf,.epub,.htmlbook,.zip"
                disabled={!!status}
                onChange={(event) => void choose(event.currentTarget)}
              />
            </label>
            {canImportFolders() && (
              <label>
                HTML 文件夹
                <input
                  type="file"
                  ref={(el) => {
                    el?.setAttribute('webkitdirectory', '');
                  }}
                  disabled={!!status}
                  onChange={(event) => void choose(event.currentTarget, true)}
                />
              </label>
            )}
          </>
        ) : (
          <>
            <strong>{plan.title}</strong>
            {plan.volumes.length > 1 && (
              <ol>
                {plan.volumes.map((v) => (
                  <li key={v.entry}>{v.title}</li>
                ))}
              </ol>
            )}
          </>
        )}
        {status && <div role="status">{status}</div>}
        {error && (
          <div className="inline-error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button className="button" disabled={!!status} onClick={close}>
            取消
          </button>
          {plan && (
            <button className="button primary" disabled={!!status} onClick={() => void run()}>
              {started.current && error ? '继续导入' : '导入'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
