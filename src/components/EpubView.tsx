import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { usePageSwipe } from '../use-page-swipe';
import { openEpub } from '../epub';
import { openBlob } from '../encryption';
import { cacheEpoch, rawFile, rememberNote } from '../offline-cache';
import { fileUrl } from '../api';
import type { FileInfo, NoteDetail, ReadingPosition } from '../../shared/types';
import { Spinner } from './Primitives';

type Epub = Awaited<ReturnType<typeof openEpub>>;
type Location = { index: number; ratio?: number; anchor?: string };

function screenCount(area: HTMLElement) {
  return Math.max(1, Math.ceil((area.scrollWidth - 1) / Math.max(1, area.clientWidth)));
}

function screenAt(area: HTMLElement) {
  return Math.round(area.scrollLeft / Math.max(1, area.clientWidth));
}

function scrollToRatio(area: HTMLElement, ratio: number, paged: boolean) {
  if (paged) area.scrollLeft = Math.round(ratio * (screenCount(area) - 1)) * area.clientWidth;
  else area.scrollTop = ratio * (area.scrollHeight - area.clientHeight);
}

function scrollToAnchor(area: HTMLElement, anchor: string, paged: boolean) {
  const id = `user-content-${anchor}`;
  const element = [...area.querySelectorAll<HTMLElement>('[id]')].find((element) => element.id === id);
  const box = element?.getClientRects()[0];
  if (!box) return;
  const bounds = area.getBoundingClientRect();
  if (paged) {
    const offset = area.scrollLeft + box.left - bounds.left;
    area.scrollLeft = Math.floor(offset / area.clientWidth) * area.clientWidth;
  } else area.scrollTop += box.top - bounds.top;
}

export default function EpubView({
  file, note, owner, initial, onPosition, paged,
}: {
  file: FileInfo;
  note: NoteDetail;
  owner: string;
  initial: ReadingPosition;
  paged: boolean;
  onPosition: (position: ReadingPosition) => void;
}) {
  const [epub, setEpub] = useState<Epub | null>(null);
  const [location, setLocation] = useState<Location>({
    index: Math.max(0, Math.trunc(initial.page ?? 1) - 1) || 0,
    ratio: Math.max(0, Math.min(initial.ratio ?? 0, 1)) || 0,
  });
  const [opening, setOpening] = useState(true);
  const [screen, setScreen] = useState({ at: 0, last: 0 });
  const ratio = useRef(location.ratio ?? 0);
  const mode = useRef(paged);
  mode.current = paged;
  const [error, setError] = useState('');
  const area = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const cacheNote = useRef(note);
  cacheNote.current = note;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const epoch = cacheEpoch();
    let opened: Epub | undefined;
    void (async () => {
      const blob = await rawFile(file.id);
      signal.throwIfAborted();
      opened = await openEpub(await openBlob(blob), signal);
      signal.throwIfAborted();
      setEpub(opened);
      void rememberNote(cacheNote.current, false, epoch, { id: file.id, blob }).catch(() => {});
    })().catch((error: unknown) => {
      if (!signal.aborted) {
        setOpening(false);
        setError(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
          ? error.message : 'EPUB 文件无法打开，可能已损坏或受数字版权保护。');
      }
    });
    return () => {
      controller.abort();
      void opened?.close().catch(() => {});
    };
  }, [file.id]);

  const index = epub ? Math.min(epub.chapters.length - 1, location.index) : 0;
  const storePosition = () => {
    const scroll = area.current!;
    if (paged) {
      const last = screenCount(scroll) - 1;
      const at = Math.min(last, screenAt(scroll));
      ratio.current = last ? at / last : 0;
      setScreen({ at, last });
    } else {
      const distance = scroll.scrollHeight - scroll.clientHeight;
      ratio.current = distance > 0 ? Math.max(0, Math.min(1, scroll.scrollTop / distance)) : 0;
    }
    onPosition({ page: index + 1, ratio: ratio.current });
  };
  const report = useRef(storePosition);
  report.current = storePosition;

  // Reflow the current section within the new screen size, including when
  // the reader hides its controls or changes orientation.
  useLayoutEffect(() => {
    if (opening || error) return;
    const scroll = area.current!;
    const align = () => {
      scrollToRatio(scroll, ratio.current, paged);
      report.current();
    };
    align();
    if (!paged) return;
    const observer = new ResizeObserver(align);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [paged, opening, error]);

  useEffect(() => {
    if (!epub) return;
    const controller = new AbortController();
    const { signal } = controller;
    const container = article.current!;
    const scroll = area.current!;
    let dispose: (() => void) | undefined;
    setOpening(true);
    setError('');
    const jump = (path: string, anchor: string) => {
      const next = epub.chapters.findIndex((chapter) => chapter.path === path);
      if (next === index) {
        if (anchor) scrollToAnchor(scroll, anchor, mode.current);
        else scrollToRatio(scroll, 0, mode.current);
        report.current();
      } else if (next >= 0) setLocation({ index: next, anchor });
    };
    void epub.chapter(index, jump, signal).then(async (chapter) => {
      if (signal.aborted) {
        chapter.dispose();
        return;
      }
      dispose = chapter.dispose;
      container.replaceChildren(chapter.content);
      await Promise.all([...container.querySelectorAll('img')].map(async (img) => {
        try {
          if (!img.hasAttribute('src')) {
            img.replaceWith(img.alt);
            return;
          }
          await img.decode();
        } catch {
          img.replaceWith(img.alt);
        }
      }));
      if (signal.aborted) return;
      if (location.anchor) scrollToAnchor(scroll, location.anchor, mode.current);
      else scrollToRatio(scroll, location.ratio ?? 0, mode.current);
      report.current();
      setOpening(false);
    }).catch((error: unknown) => {
      if (!signal.aborted) {
        setOpening(false);
        setError(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
          ? error.message : '这一节暂时无法显示，可能已损坏或受数字版权保护。');
      }
    });
    return () => {
      controller.abort();
      container.replaceChildren();
      dispose?.();
    };
  }, [epub, index, location.anchor, location.ratio]);

  const move = (next: number, ratio = 0) => {
    if (!epub || next < 0 || next >= epub.chapters.length || next === index) return;
    setOpening(true);
    setLocation({ index: next, ratio });
  };
  const turn = (direction: -1 | 1) => {
    if (!paged) {
      move(index + direction);
      return;
    }
    if (opening) return;
    const scroll = area.current!;
    const next = screenAt(scroll) + direction;
    if (next < 0 || next >= screenCount(scroll)) move(index + direction, direction < 0 ? 1 : 0);
    else {
      scroll.scrollLeft = next * scroll.clientWidth;
      storePosition();
    }
  };
  usePageSwipe(area, paged && !opening && !error, turn);
  return (
    <div className="epub-view" role="region" aria-label="EPUB 阅读器">
      <div className="pdf-toolbar epub-toolbar" role="toolbar" aria-label="EPUB 阅读工具">
        <button className="icon-button" aria-label={paged ? '上一页' : '上一节'}
          disabled={!epub || (paged && opening) || (index === 0 && (!paged || screen.at === 0))}
          onClick={() => turn(-1)}>
          <ChevronLeft size={19} />
        </button>
        <select aria-label="EPUB 目录" disabled={!epub} value={index}
          onChange={(event) => move(Number(event.currentTarget.value))}>
          {!epub && <option value={0}>目录</option>}
          {epub?.chapters.map((chapter, i) => <option key={i} value={i}>{chapter.title}</option>)}
        </select>
        <button className="icon-button" aria-label={paged ? '下一页' : '下一节'}
          disabled={!epub || (paged && opening) || (index >= epub.chapters.length - 1 && (!paged || screen.at >= screen.last))}
          onClick={() => turn(1)}>
          <ChevronRight size={19} />
        </button>
        <a className="icon-button" aria-label="下载 EPUB" href={fileUrl(file.id, true)}>
          <Download size={17} />
        </a>
      </div>
      <div className={`epub-scroll${paged ? ' is-paged' : ''}`} ref={area} tabIndex={0} aria-label="EPUB 阅读区"
        data-selection-owner={owner} aria-busy={opening} data-reader-error={error || undefined}
        onScroll={() => { if (!opening && !error) storePosition(); }}>
        <article ref={article} className="epub-chapter read-content" />
        {opening && <div className="epub-status"><Spinner label="正在打开 EPUB…" /></div>}
        {error && <p className="epub-status inline-error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
