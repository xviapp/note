import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { boundZoom, savedPdfZoom, usePdfGestures, type ZoomPoint } from '../pdf-gestures';
import { usePageSwipe } from '../use-page-swipe';
import { openPdf } from '../pdf-document';
import { ChevronLeft, ChevronRight, Minus, Plus, Download, List, X } from 'lucide-react';
import { fileUrl } from '../api';
import type { NoteDetail, ReadingPosition } from '../../shared/types';
import { Spinner } from './Primitives';
import { PdfPage } from './PdfPage';
import type { PdfSourceLocation, PdfSourceRect } from '../../shared/translation';
import { colorOf, type Annotation, type AnnotationColor } from '../../shared/annotations';
import { PdfOutline } from './PdfOutline';
import { cacheEpoch, cachedFile, rawFile, rememberNote, shareFileDownload } from '../offline-cache';
import { openBlob, sealedFile } from '../encryption';

type Position = { page: number; pageRatio: number };
type PageBox = { top: number; height: number };

// Page offsets include unloaded placeholders, so jumps do not need to render
// every preceding page. Unknown page sizes use the first page's aspect ratio.
function pageAt(boxes: PageBox[], top: number) {
  let low = 0;
  let high = boxes.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (boxes[middle].top <= top) low = middle;
    else high = middle - 1;
  }
  return low;
}

export default function PdfView({
  fileId,
  initialPosition = {},
  paged = false,
  onPosition,
  selectionOwner,
  sourceLocation,
  cacheNote,
  annotations,
  onAnnotation,
}: {
  fileId: string;
  initialPosition?: ReadingPosition;
  paged?: boolean;
  onPosition?: (position: Position) => void;
  selectionOwner?: string;
  sourceLocation?: PdfSourceLocation | null;
  cacheNote?: NoteDetail;
  // Highlights and notes of the file this PDF belongs to; a click on one opens it.
  annotations?: Annotation[];
  onAnnotation?: (id: string) => void;
}) {
  const [document, setDocument] = useState<{
    pdf: PDFDocumentProxy;
    aspect: number;
  } | null>(null);
  const [page, setPage] = useState(initialPosition.page || 1);
  const [pageInput, setPageInput] = useState(String(page));
  const [zoom, setZoom] = useState(() => savedPdfZoom(fileId));
  const zoomAnchor = useRef<{ page: number; ratio: number; x: number; point: ZoomPoint } | null>(
    null,
  );
  const [error, setError] = useState('');
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [aspects, setAspects] = useState<Map<number, number>>(new Map());
  const [scrollTop, setScrollTop] = useState(0);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineLoaded, setOutlineLoaded] = useState(false);
  const [compact, setCompact] = useState(false);
  const outlineId = useId();
  const root = useRef<HTMLDivElement>(null);
  const outlineToggle = useRef<HTMLButtonElement>(null);
  const outlineClose = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef<Position>({
    page: initialPosition.page || 1,
    pageRatio: initialPosition.pageRatio || 0,
  });
  const initial = useRef(initialPosition);
  const programmedScroll = useRef<number | null>(null);
  const onPositionRef = useRef(onPosition);
  const located = useRef<PdfSourceLocation | null>(null);
  const [locationError, setLocationError] = useState('');
  onPositionRef.current = onPosition;

  useEffect(() => {
    let live = true;
    setError('');
    setDocument(null);
    setAspects(new Map());
    position.current = {
      page: initial.current.page || 1,
      pageRatio: initial.current.pageRatio || 0,
    };
    let task: ReturnType<typeof openPdf> | undefined;
    const epoch = cacheEpoch();
    void cachedFile(fileId)
      .then(async (blob) => {
        // A sealed PDF is downloaded whole and decrypted; PDF.js cannot read
        // ranges of it. The offline cache keeps the sealed copy.
        const sealed = !blob && !!sealedFile(fileId);
        if (sealed) {
          blob = await rawFile(fileId, { cached: false });
          if (cacheNote)
            void rememberNote(cacheNote, false, epoch, { id: fileId, blob }).catch(() => {});
        }
        const source = blob
          ? new Uint8Array(await (await openBlob(blob)).arrayBuffer())
          : fileUrl(fileId);
        if (!live) return;
        task = openPdf(source);
        if (!blob && cacheNote) {
          const download = task.promise
            .then((pdf) => pdf.getData())
            .then((data) => new Blob([new Uint8Array(data)], { type: 'application/pdf' }));
          shareFileDownload(fileId, download);
          void download
            .then((blob) => rememberNote(cacheNote, false, epoch, { id: fileId, blob }))
            .catch(() => {});
        }
        return task.promise;
      })
      .then(async (pdf) => {
        if (!pdf || !live) return;
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (live) {
          position.current.page = Math.min(pdf.numPages, Math.max(1, position.current.page));
          setDocument({ pdf, aspect: first.height / first.width });
        }
      })
      .catch((e) => {
        if (live)
          setError(
            e?.name === 'PasswordException'
              ? '这个 PDF 需要额外的文件密码，请下载后打开。'
              : e?.code === 'ENCRYPTION_LOCKED'
                ? e.message
                : 'PDF 暂时无法打开，请重试或下载文件。',
          );
      });
    return () => {
      live = false;
      void task?.destroy().catch(() => {});
    };
    // Reopen only for another file; a refreshed cacheNote must not reload the PDF.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId]);

  useEffect(() => {
    const element = scroll.current!;
    const observer = new ResizeObserver(() => {
      setViewport({ width: element.clientWidth, height: element.clientHeight });
      setCompact(root.current!.clientWidth <= 720);
    });
    observer.observe(element);
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);

  const closeOutline = () => {
    setOutlineOpen(false);
    outlineToggle.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (outlineOpen) outlineClose.current?.focus({ preventScroll: true });
  }, [outlineOpen]);

  const gap = viewport.width <= 600 ? 12 : 24;
  const activePage = paged ? page : 0;
  const aspect = aspects.get(page) ?? document?.aspect ?? 1;
  const availableWidth = viewport.width - 2 * gap;
  const availableHeight = viewport.height - 2 * gap;
  const width = Math.max(1, paged ? Math.min(availableWidth, availableHeight / aspect) : availableWidth) * zoom;
  const layout = useMemo(() => {
    if (!document || !viewport.width || !viewport.height) return null;
    let top = gap;
    const boxes = Array.from({ length: document.pdf.numPages }, (_, index) => {
      const height = width * (aspects.get(index + 1) ?? document.aspect);
      const box = { top: paged ? Math.max(gap, (viewport.height - height) / 2) : top, height };
      top += height + gap;
      return box;
    });
    // A paged PDF only scrolls within its current page when zoomed.
    const height = paged
      ? Math.max(viewport.height, (boxes[activePage - 1]?.height ?? 0) + gap * 2)
      : Math.max(top, boxes.at(-1)!.top - gap + viewport.height);
    return { boxes, height };
  }, [document, aspects, width, gap, viewport.width, viewport.height, paged, activePage]);

  const changeZoom = (value: number, point?: ZoomPoint, target?: ZoomPoint) => {
    const area = scroll.current;
    const next = boundZoom(value);
    if (!layout || !area || Math.abs(next - zoom) < 0.001) return;
    if (point) {
      const at = point;
      const index = paged ? position.current.page - 1 : pageAt(layout.boxes, area.scrollTop + at.y);
      const box = layout.boxes[index];
      const left = (Math.max(viewport.width, width + gap * 2) - width) / 2;
      zoomAnchor.current = {
        page: index,
        ratio: (area.scrollTop + at.y - box.top) / box.height,
        x: (area.scrollLeft + at.x - left) / width,
        point: target || at,
      };
    }
    setZoom(next);
    try {
      localStorage.setItem(`pdf-view:${fileId}`, String(next));
    } catch {
      /* Optional preference. */
    }
  };
  usePdfGestures(scroll, zoom, changeZoom);

  const syncPage = (value: number) => {
    setPage(value);
    setPageInput(String(value));
  };

  // Preserve the page and the point within it when zoom, screen size, or a
  // newly measured mixed-size page changes the offsets above the viewport.
  useLayoutEffect(() => {
    if (!layout || !scroll.current) return;
    const zoomPoint = zoomAnchor.current;
    if (zoomPoint) {
      zoomAnchor.current = null;
      const box = layout.boxes[zoomPoint.page];
      scroll.current.scrollTop = box.top + zoomPoint.ratio * box.height - zoomPoint.point.y;
      const left = (Math.max(viewport.width, width + gap * 2) - width) / 2;
      scroll.current.scrollLeft = left + zoomPoint.x * width - zoomPoint.point.x;
      const index = paged ? position.current.page - 1 : pageAt(layout.boxes, scroll.current.scrollTop + gap);
      position.current = {
        page: index + 1,
        pageRatio: Math.max(
          0,
          Math.min(
            1,
            (scroll.current.scrollTop + gap - layout.boxes[index].top) / layout.boxes[index].height,
          ),
        ),
      };
      onPositionRef.current?.(position.current);
    }
    const anchor = position.current;
    const box = layout.boxes[anchor.page - 1];
    if (!box) return;
    scroll.current.scrollTop = box.top - gap + anchor.pageRatio * box.height;
    programmedScroll.current = scroll.current.scrollTop;
    setScrollTop(scroll.current.scrollTop);
    syncPage(anchor.page);
    // Re-anchor only when the layout is recomputed; width and viewport feed into it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, gap, paged]);

  const measure = useCallback((number: number, aspect: number) => {
    setAspects((previous) => {
      if (previous.get(number) === aspect) return previous;
      return new Map(previous).set(number, aspect);
    });
  }, []);

  useLayoutEffect(() => {
    if (
      !sourceLocation ||
      sourceLocation.fileId !== fileId ||
      !layout ||
      !scroll.current ||
      located.current === sourceLocation
    )
      return;
    located.current = sourceLocation;
    const box = layout.boxes[sourceLocation.page - 1];
    if (!box) {
      setLocationError('原文页码已不存在，无法定位。');
      return;
    }
    setLocationError('');
    const rects = sourceLocation.rects.filter((rect) => rect.page === sourceLocation.page);
    const y = Math.min(...rects.map((rect) => rect.y));
    const x = Math.min(...rects.map((rect) => rect.x));
    position.current = { page: sourceLocation.page, pageRatio: Math.max(0, y - 48 / box.height) };
    scroll.current.scrollTop = box.top - gap + position.current.pageRatio * box.height;
    scroll.current.scrollLeft = Math.max(0, x * width - 24);
    programmedScroll.current = scroll.current.scrollTop;
    setScrollTop(scroll.current.scrollTop);
    syncPage(sourceLocation.page);
    onPositionRef.current?.(position.current);
    scroll.current.focus({ preventScroll: true });
  }, [sourceLocation, fileId, layout, gap, width]);

  const recordScroll = () => {
    const area = scroll.current;
    if (!layout || !area) return;
    setScrollTop(area.scrollTop);
    if (
      programmedScroll.current !== null &&
      Math.abs(area.scrollTop - programmedScroll.current) < 1
    )
      return;
    programmedScroll.current = null;
    const index = paged ? position.current.page - 1 : pageAt(layout.boxes, area.scrollTop + gap);
    const box = layout.boxes[index];
    const next = {
      page: index + 1,
      pageRatio: Math.max(0, Math.min(1, (area.scrollTop + gap - box.top) / box.height)),
    };
    if (
      next.page !== position.current.page ||
      Math.abs(next.pageRatio - position.current.pageRatio) > 0.0001
    ) {
      position.current = next;
      syncPage(next.page);
      onPositionRef.current?.(next);
    }
  };

  const move = (value: number, pageRatio = 0) => {
    if (!document || !layout || !scroll.current) return;
    const next = Math.max(1, Math.min(document.pdf.numPages, Math.trunc(value) || 1));
    const changesPage = next !== position.current.page;
    position.current = { page: next, pageRatio };
    if (paged && changesPage) {
      scroll.current.scrollLeft = 0;
    } else {
      scroll.current.scrollTop =
        layout.boxes[next - 1].top - gap + pageRatio * layout.boxes[next - 1].height;
      programmedScroll.current = scroll.current.scrollTop;
      setScrollTop(scroll.current.scrollTop);
    }
    syncPage(next);
    onPositionRef.current?.(position.current);
  };

  usePageSwipe(scroll, paged && !outlineOpen, (direction) => {
    const next = position.current.page + direction;
    if (document && next >= 1 && next <= document.pdf.numPages) move(next);
  }, true);

  const commitPage = () => {
    if (Number(pageInput) !== page) move(Number(pageInput));
    else setPageInput(String(page));
  };
  const marks = useMemo(() => {
    const pages = new Map<
      number,
      { id: string; noted: boolean; color: AnnotationColor; rects: PdfSourceRect[] }[]
    >();
    for (const item of annotations ?? []) {
      if (item.location.kind !== 'pdf' || item.location.fileId !== fileId) continue;
      for (const rect of item.location.rects) {
        const list = pages.get(rect.page) ?? [];
        let mark = list.find((entry) => entry.id === item.id);
        if (!mark) {
          mark = { id: item.id, noted: !!item.note, color: colorOf(item), rects: [] };
          list.push(mark);
          pages.set(rect.page, list);
        }
        mark.rects.push(rect);
      }
    }
    return pages;
  }, [annotations, fileId]);
  // The text layer covers the page, so hits are found from the click point.
  const openMark = (event: ReactMouseEvent) => {
    if (!onAnnotation || !marks.size || !window.getSelection()?.isCollapsed) return;
    const element = (event.target as Element).closest<HTMLElement>('.pdf-page');
    const list = marks.get(Number(element?.dataset.page));
    if (!element || !list) return;
    const bounds = element.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width,
      y = (event.clientY - bounds.top) / bounds.height;
    let found = '',
      area = Infinity;
    for (const mark of list)
      for (const rect of mark.rects)
        if (
          x >= rect.x &&
          x <= rect.x + rect.width &&
          y >= rect.y &&
          y <= rect.y + rect.height &&
          rect.width * rect.height < area
        ) {
          found = mark.id;
          area = rect.width * rect.height;
        }
    if (found) onAnnotation(found);
  };
  // Only keep the visible pages and one viewport on either side in memory.
  const start = paged ? page - 1 : layout ? pageAt(layout.boxes, Math.max(0, scrollTop - viewport.height)) : 0;
  const end = paged ? start : layout ? pageAt(layout.boxes, scrollTop + 2 * viewport.height) : 0;
  const fitLabel = paged ? '适应页面' : '适应宽度';

  return (
    <div
      ref={root}
      className="pdf-view"
      role="region"
      aria-label="PDF 阅读器"
      data-selection-owner={selectionOwner}
      data-pdf-file-id={fileId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && outlineOpen && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          closeOutline();
        }
      }}
    >
      <div className="pdf-toolbar" role="toolbar" aria-label="PDF 阅读工具">
        <button
          className="icon-button"
          aria-label="上一页"
          disabled={!document || page <= 1}
          onClick={() => move(page - 1)}
        >
          <ChevronLeft size={19} />
        </button>
        <label>
          <span className="sr-only">PDF 页码</span>
          <input
            aria-label="PDF 页码"
            type="number"
            min={1}
            max={document?.pdf.numPages || 1}
            disabled={!layout}
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={commitPage}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                commitPage();
                scroll.current?.focus({ preventScroll: true });
              }
            }}
          />
        </label>
        <span className="pdf-page-count">/ {document?.pdf.numPages ?? '…'}</span>
        <button
          className="icon-button"
          aria-label="下一页"
          disabled={!document || page >= document.pdf.numPages}
          onClick={() => move(page + 1)}
        >
          <ChevronRight size={19} />
        </button>
        <span className="toolbar-spacer" />
        <button
          className="icon-button"
          aria-label="缩小 PDF"
          disabled={!layout || zoom <= 0.5}
          onClick={() => changeZoom(+(zoom - 0.2).toFixed(1))}
        >
          <Minus size={17} />
        </button>
        <button
          className="pdf-fit-button"
          aria-label={`PDF ${fitLabel}`}
          title={fitLabel}
          disabled={!layout}
          onClick={() => changeZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          className="icon-button"
          aria-label="放大 PDF"
          disabled={!layout || zoom >= 3}
          onClick={() => changeZoom(+(zoom + 0.2).toFixed(1))}
        >
          <Plus size={17} />
        </button>
        <a className="icon-button" href={fileUrl(fileId, true)} aria-label="下载 PDF">
          <Download size={17} />
        </a>
        <button
          type="button"
          ref={outlineToggle}
          className="icon-button"
          aria-label="PDF 目录"
          title={outlineOpen ? '隐藏 PDF 目录' : '显示 PDF 目录'}
          aria-expanded={outlineOpen}
          aria-controls={outlineId}
          disabled={!layout}
          onClick={() => {
            if (outlineOpen) closeOutline();
            else {
              setOutlineLoaded(true);
              setOutlineOpen(true);
            }
          }}
        >
          <List size={18} />
        </button>
      </div>
      {locationError && (
        <p className="inline-error" role="alert">
          {locationError}
        </p>
      )}
      <div className="pdf-body">
        <div
          className={`pdf-scroll${paged && width + gap * 2 <= viewport.width + 1 ? ' is-swipeable' : ''}`}
          ref={scroll}
          tabIndex={0}
          aria-label="PDF 阅读区"
          onScroll={recordScroll}
          inert={outlineOpen && compact}
        >
          {error ? (
            <p className="inline-error" role="alert">
              {error}
            </p>
          ) : !document || !layout ? (
            <Spinner label="正在打开 PDF…" />
          ) : (
            <div
              className="pdf-pages"
              onClick={openMark}
              style={{ height: layout.height, width: Math.max(viewport.width, width + gap * 2) }}
            >
              {layout.boxes.slice(start, end + 1).map((box, offset) => (
                <PdfPage
                  key={start + offset + 1}
                  document={document.pdf}
                  number={start + offset + 1}
                  width={width}
                  height={box.height}
                  top={box.top}
                  onMeasure={measure}
                  marks={marks.get(start + offset + 1)}
                  highlights={
                    sourceLocation?.fileId === fileId
                      ? sourceLocation.rects.filter((rect) => rect.page === start + offset + 1)
                      : undefined
                  }
                />
              ))}
            </div>
          )}
        </div>
        {outlineOpen && compact && (
          <button
            type="button"
            className="pdf-outline-backdrop"
            tabIndex={-1}
            aria-label="收起 PDF 目录"
            onClick={closeOutline}
          />
        )}
        <aside
          id={outlineId}
          className="pdf-outline"
          hidden={!outlineOpen}
          aria-label="PDF 目录面板"
        >
          <div className="pdf-outline-heading">
            <span>目录</span>
            <button
              type="button"
              ref={outlineClose}
              className="icon-button"
              aria-label="隐藏 PDF 目录"
              onClick={closeOutline}
            >
              <X size={16} />
            </button>
          </div>
          {document && outlineLoaded && (
            <PdfOutline
              pdf={document.pdf}
              onNavigate={(target) => {
                measure(target.page, target.aspect);
                move(target.page, target.pageRatio);
                if (compact) setOutlineOpen(false);
                requestAnimationFrame(() => scroll.current?.focus({ preventScroll: true }));
              }}
            />
          )}
        </aside>
      </div>
    </div>
  );
}
