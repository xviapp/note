import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { openEpub } from '../epub';
import { openBlob } from '../encryption';
import { cacheEpoch, rawFile, rememberNote } from '../offline-cache';
import { fileUrl } from '../api';
import type { FileInfo, NoteDetail, ReadingPosition } from '../../shared/types';
import { Spinner } from './Primitives';

type Epub = Awaited<ReturnType<typeof openEpub>>;
type Location = { index: number; ratio?: number; anchor?: string };

function scrollToAnchor(area: HTMLElement, anchor: string) {
  const id = `user-content-${anchor}`;
  const element = [...area.querySelectorAll<HTMLElement>('[id]')].find((element) => element.id === id);
  if (element) area.scrollTop += element.getBoundingClientRect().top - area.getBoundingClientRect().top;
}

export default function EpubView({
  file, note, owner, initial, onPosition,
}: {
  file: FileInfo;
  note: NoteDetail;
  owner: string;
  initial: ReadingPosition;
  onPosition: (position: ReadingPosition) => void;
}) {
  const [epub, setEpub] = useState<Epub | null>(null);
  const [location, setLocation] = useState<Location>({
    index: Math.max(0, Math.trunc(initial.page ?? 1) - 1) || 0,
    ratio: Math.max(0, Math.min(initial.ratio ?? 0, 1)) || 0,
  });
  const [opening, setOpening] = useState(true);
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
    const distance = scroll.scrollHeight - scroll.clientHeight;
    onPosition({ page: index + 1, ratio: distance > 0 ? Math.max(0, Math.min(1, scroll.scrollTop / distance)) : 0 });
  };
  const report = useRef(storePosition);
  report.current = storePosition;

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
        if (anchor) scrollToAnchor(scroll, anchor);
        else scroll.scrollTop = 0;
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
      if (location.anchor) scrollToAnchor(scroll, location.anchor);
      else scroll.scrollTop = (location.ratio ?? 0) * (scroll.scrollHeight - scroll.clientHeight);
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

  const move = (next: number) => {
    if (!epub || next < 0 || next >= epub.chapters.length || next === index) return;
    setLocation({ index: next });
    area.current?.focus({ preventScroll: true });
  };
  return (
    <div className="epub-view" role="region" aria-label="EPUB 阅读器">
      <div className="pdf-toolbar epub-toolbar" role="toolbar" aria-label="EPUB 阅读工具">
        <button className="icon-button" aria-label="上一节" disabled={!epub || index === 0}
          onClick={() => move(index - 1)}>
          <ChevronLeft size={19} />
        </button>
        <select aria-label="EPUB 目录" disabled={!epub} value={index}
          onChange={(event) => move(Number(event.currentTarget.value))}>
          {!epub && <option value={0}>目录</option>}
          {epub?.chapters.map((chapter, i) => <option key={i} value={i}>{chapter.title}</option>)}
        </select>
        <button className="icon-button" aria-label="下一节" disabled={!epub || index >= epub.chapters.length - 1}
          onClick={() => move(index + 1)}>
          <ChevronRight size={19} />
        </button>
        <a className="icon-button" aria-label="下载 EPUB" href={fileUrl(file.id, true)}>
          <Download size={17} />
        </a>
      </div>
      <div className="epub-scroll" ref={area} tabIndex={0} aria-label="EPUB 阅读区"
        data-selection-owner={owner} aria-busy={opening} data-reader-error={error || undefined}
        onScroll={() => { if (!opening && !error) storePosition(); }}>
        {opening && <Spinner label="正在打开 EPUB…" />}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <article ref={article} className="epub-chapter read-content" />
      </div>
    </div>
  );
}
