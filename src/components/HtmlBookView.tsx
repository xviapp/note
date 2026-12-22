import { ArrowLeft, House } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FileInfo, NoteDetail, ReadingPosition } from '../../shared/types';
import { openPackage, resolvePath } from '../html-book';
import { chapter, readingBlocks } from '../html-chapter';
import { readingPackage } from '../reading-package';
import { cacheEpoch, canCacheBook, rememberBookPreview, rememberNote } from '../offline-cache';
import { Spinner } from './Primitives';

const shell = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>img{max-width:100%}body{overflow-wrap:anywhere}
${readingBlocks}{content-visibility:auto;contain-intrinsic-block-size:auto 8em}
</style><body></body>`;

function readerControls(doc: Document, button: HTMLElement) {
  const root = doc.documentElement;
  const body = doc.body;
  if (button.id === 'sidebar-toggle')
    body.classList.toggle(
      doc.defaultView!.innerWidth <= 980 ? 'sidebar-open-mobile' : 'sidebar-collapsed',
    );
  if (['sidebar-close', 'sidebar-backdrop'].includes(button.id))
    body.classList.remove('sidebar-open-mobile');
  if (button.classList.contains('toc-toggle'))
    button.closest('.toc-ch')?.classList.toggle('is-open');
  if (button.dataset.setTheme) root.dataset.theme = button.dataset.setTheme;
  if (button.dataset.bimode && ['both', 'zh', 'en'].includes(button.dataset.bimode)) {
    root.dataset.bimode = button.dataset.bimode;
    doc.querySelectorAll('.mode-btn').forEach((el) => el.classList.toggle('active', el === button));
  }
  if (button.id === 'back-to-top') doc.defaultView!.scrollTo(0, 0);
  if (button.id.startsWith('fs-')) {
    const value = parseInt(root.style.getPropertyValue('--reader-fs')) || 17;
    const size =
      button.id === 'fs-reset'
        ? 17
        : Math.max(14, Math.min(22, value + (button.id === 'fs-dec' ? -1 : 1)));
    root.style.setProperty('--reader-fs', size + 'px');
    const reset = doc.getElementById('fs-reset');
    if (reset) reset.textContent = String(size);
  }
}

export default function HtmlBookView(props: {
  file: FileInfo;
  note: NoteDetail;
  initial: ReadingPosition;
  onPosition: (position: ReadingPosition) => void;
  onBack: () => void;
  onClose: () => void;
  onNavigate: (id: string) => void;
  onQuote: (text: string) => string | undefined;
  onSelection: (text: string) => void;
}) {
  const current = useRef(props);
  current.current = props;
  const [doc, setDoc] = useState<Document | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [home, setHome] = useState<(() => void) | null>(null);
  const [selection, setSelection] = useState('');
  const id = props.file.id;
  useEffect(() => {
    if (!doc) return;
    const frame = doc;
    const win = doc.defaultView!;
    const root = doc.documentElement;
    root.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    root.dataset.bimode = 'both';
    // Smooth scrolling uses a stale destination as skipped blocks expand.
    root.style.setProperty('scroll-behavior', 'auto', 'important');
    const scope = new AbortController();
    const { signal } = scope;
    frame.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        if (!frame.body.classList.contains('sidebar-open-mobile')) current.current.onBack();
        else frame.body.classList.remove('sidebar-open-mobile');
      },
      { signal },
    );
    let page = new AbortController();
    let book: Awaited<ReturnType<typeof openPackage>> | undefined;
    const epoch = cacheEpoch();
    async function start() {
      const { file, note } = current.current;
      const { archive, ranges, complete } = await readingPackage(note.id, file, signal);
      book = archive;
      if (signal.aborted) return book.close();
      if (ranges) {
        let timer = 0;
        const flush = () => {
          window.clearTimeout(timer);
          timer = 0;
          void rememberBookPreview(note.id, file, ranges.preview(), epoch).catch(() => {});
        };
        ranges.onChange = () => {
          if (!timer && !signal.aborted) timer = window.setTimeout(flush, 1200);
        };
        signal.addEventListener('abort', flush, { once: true });
        window.addEventListener('pagehide', flush, { signal });
        ranges.onChange();
      }
      const volume = archive.volumes[0];
      const initial = current.current.initial;
      const pages = [...archive.files.keys()].filter((name) => /\.html?$/i.test(name));
      let path = pages[(initial.page ?? 0) - 1] ?? volume.entry;
      let links = new WeakMap<Element, string>();
      let blocks: Element[] = [];
      const connection = (
        navigator as Navigator & {
          connection?: { saveData?: boolean; effectiveType?: string };
        }
      ).connection;
      const metered = () =>
        connection?.saveData || ['slow-2g', '2g'].includes(connection?.effectiveType ?? '');
      // Skipped paragraphs have estimated heights. Remember a visible block
      // and its offset so expanding earlier formulas cannot move the bookmark.
      let prefetch: (() => void) | undefined;
      function save() {
        if (prefetch && win.scrollY + 2 * win.innerHeight >= root.scrollHeight) {
          prefetch();
          prefetch = undefined;
        }
        const y = win.innerHeight / 3;
        const block =
          win.scrollY > 0 && blocks.length
            ? frame.elementFromPoint(win.innerWidth * 0.65, y)?.closest(readingBlocks)
            : null;
        const rect = block?.getBoundingClientRect();
        current.current.onPosition({
          page: pages.indexOf(path) + 1,
          ...(block && rect?.height
            ? {
                heading: String(blocks.indexOf(block)),
                headingRatio: (y - rect.top) / rect.height,
              }
            : {}),
          ratio: win.scrollY / Math.max(1, root.scrollHeight - win.innerHeight),
        });
      }
      // Re-align only while nearby blocks, images and fonts settle. Never
      // pull the reader back after they start scrolling on their own.
      let stopAlign = () => {};
      function align(target: Element, fraction?: number) {
        stopAlign();
        const place = () => {
          if (fraction === undefined)
            target.scrollIntoView({ block: 'start', behavior: 'instant' });
          else {
            const rect = target.getBoundingClientRect();
            const delta = rect.top + fraction * rect.height - win.innerHeight / 3;
            if (Math.abs(delta) > 1) win.scrollBy({ top: delta, behavior: 'instant' });
          }
        };
        const observer = new ResizeObserver(place);
        observer.observe(frame.body);
        observer.observe(target);
        const timeout = window.setTimeout(() => observer.disconnect(), 2500);
        stopAlign = () => {
          window.clearTimeout(timeout);
          observer.disconnect();
        };
        place();
      }
      for (const event of ['pointerdown', 'wheel', 'touchstart', 'keydown'])
        frame.addEventListener(event, () => stopAlign(), { signal, passive: true });
      signal.addEventListener('abort', () => stopAlign(), { once: true });
      async function show(next: string, anchor = '', restore?: ReadingPosition) {
        stopAlign();
        prefetch = undefined;
        page.abort();
        page = new AbortController();
        const request = page.signal;
        setLoading(true);
        setError('');
        setSelection('');
        current.current.onSelection('');
        try {
          links = await chapter(archive, next, frame, request);
          path = next;
          blocks = [...frame.querySelectorAll(readingBlocks)];
          setHome(
            path === volume.entry || frame.getElementById('sidebar')
              ? null
              : () => () => void show(volume.entry),
          );
          const mode = frame.querySelector<HTMLElement>(
            `.mode-btn[data-bimode="${root.dataset.bimode}"]`,
          );
          if (mode) readerControls(frame, mode);
          const size = root.style.getPropertyValue('--reader-fs');
          const reset = frame.getElementById('fs-reset');
          if (reset && size) reset.textContent = String(parseInt(size));
          request.throwIfAborted();
          const block = restore?.heading ? blocks[Number(restore.heading)] : undefined;
          const destination = anchor && frame.getElementById(anchor);
          if (block) align(block, restore?.headingRatio ?? 0);
          else if (destination) align(destination);
          else
            win.scrollTo(
              0,
              (restore?.ratio ?? 0) * Math.max(0, root.scrollHeight - win.innerHeight),
            );

          const forward = frame.querySelector('#pager-next, a[rel="next"]');
          const ref = forward && links.get(forward);
          const target = ref && resolvePath(path, ref);
          if (
            !metered() &&
            target &&
            /\.html?$/i.test(target.path) &&
            archive.files.has(target.path)
          ) {
            prefetch = () =>
              window.setTimeout(() => {
                if (!request.aborted && !document.hidden && !metered())
                  void archive.read(target.path).catch(() => {});
              }, 450);
          }
          save();
          return true;
        } catch {
          if (!request.aborted) setError('章节读取失败，请检查网络或书籍包。');
          return false;
        } finally {
          if (!request.aborted) setLoading(false);
        }
      }
      win.addEventListener('scroll', save, { signal });
      frame.addEventListener(
        'selectionchange',
        () => {
          const text = win.getSelection()?.toString().trim() || '';
          setSelection(text);
          current.current.onSelection(text);
        },
        { signal },
      );
      frame.addEventListener(
        'input',
        (event) => {
          const field = event.target as HTMLInputElement;
          if (field.id !== 'toc-filter') return;
          const query = field.value.trim().toLowerCase();
          for (const row of frame.querySelectorAll<HTMLElement>('.toc-ch'))
            row.hidden = !(row.dataset.search || row.textContent || '')
              .toLowerCase()
              .includes(query);
        },
        { signal },
      );
      frame.addEventListener(
        'click',
        (event) => {
          const el = event.target as Element;
          const link = el.closest('a');
          if (!link) {
            const button = el.closest<HTMLElement>('button,#sidebar-backdrop');
            if (button) readerControls(frame, button);
            return;
          }
          event.preventDefault();
          const ref = links.get(link);
          const to = ref && resolvePath(path, ref);
          if (!to) return;
          setError('');
          if (!archive.files.has(to.path) && archive.files.has(to.path + '/index.html'))
            to.path += '/index.html';
          frame.body.classList.remove('sidebar-open-mobile');
          const other = Object.entries(volume.links ?? {}).find(
            ([dir]) => to.path.startsWith(dir) || to.path + '/' === dir,
          );
          if (other && /^[a-f0-9-]{36}$/i.test(other[1]))
            return current.current.onNavigate(other[1]);
          if (!archive.files.has(to.path) || !/\.html?$/i.test(to.path)) {
            setError('书籍包中找不到此章节。');
            return;
          }
          if (path !== to.path) void show(to.path, to.anchor);
          else if (to.anchor) {
            const destination = frame.getElementById(to.anchor);
            if (destination) align(destination);
          } else win.scrollTo(0, 0);
        },
        { signal },
      );
      if (!(await show(path, '', initial))) return;
      if (!complete || (metered() && ranges) || signal.aborted) return;
      // Background completion uses only missing ranges and stores the original
      // archive through the same private-cache transaction as offline pinning.
      const finish = () => {
        if (signal.aborted || epoch !== cacheEpoch()) return;
        if (ranges && (metered() || !navigator.onLine || !canCacheBook(current.current.note)))
          return;
        void complete()
          .then((blob) => {
            if (!signal.aborted)
              return rememberNote(current.current.note, false, epoch, { id, blob });
          })
          .catch(() => {});
      };
      if (!ranges) return finish();
      let remaining = 300_000,
        since = 0,
        timer = 0;
      const resume = () => {
        window.clearTimeout(timer);
        if (since) remaining -= Date.now() - since;
        since = document.hidden ? 0 : Date.now();
        if (since)
          timer = window.setTimeout(() => {
            document.removeEventListener('visibilitychange', resume);
            finish();
          }, remaining);
      };
      document.addEventListener('visibilitychange', resume, { signal });
      signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
      resume();
    }
    void start().catch(() => {
      if (!signal.aborted) {
        setLoading(false);
        setError('无法打开 HTML 书籍包。');
      }
    });
    return () => {
      scope.abort();
      page.abort();
      void book?.close();
    };
  }, [doc, id]);
  return (
    <>
      {error && (
        <div role="alert" className="inline-error book-reader-error">
          {error}
        </div>
      )}
      <div className="html-reader-actions">
        <button
          type="button"
          className="icon-button html-reader-back"
          title="退出阅读"
          aria-label="退出阅读"
          onClick={props.onClose}
        >
          <ArrowLeft size={20} />
        </button>
        {home && !loading && (
          <button
            type="button"
            className="icon-button"
            title="返回书籍首页"
            aria-label="返回书籍首页"
            onClick={home}
          >
            <House size={18} />
          </button>
        )}
        {selection && (
          <button
            type="button"
            className="text-button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setError(props.onQuote(selection) || '')}
          >
            问青藜
          </button>
        )}
      </div>
      {loading && <Spinner label="正在打开电子书…" />}
      <iframe
        className="html-book"
        title="HTML 书籍"
        sandbox="allow-same-origin"
        srcDoc={shell}
        aria-busy={loading}
        onLoad={(event) => setDoc(event.currentTarget.contentDocument)}
      />
    </>
  );
}
