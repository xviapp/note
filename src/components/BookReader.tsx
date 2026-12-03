import { lazy, Suspense, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Maximize2, Minimize2, ScanLine, X } from 'lucide-react';
import type { FileInfo, NoteDetail, ReadingPosition } from '../../shared/types';
import { captureReading, cropScreenshot } from '../capture';
import { useAssistantHost } from '../assistant-host';
import { SelectionToolbar } from './SelectionToolbar';
import { Spinner } from './Primitives';
import './book-reader.css';

const PdfView = lazy(() => import('./PdfView'));
const EpubView = lazy(() => import('./EpubView'));

export default function BookReader({
  note, file, readingRoot, assistantOpen, onCloseAssistant, onClose, onQuote, onScreen, onSelection,
}: {
  note: NoteDetail;
  file: FileInfo;
  readingRoot: RefObject<HTMLDivElement | null>;
  assistantOpen: boolean;
  onCloseAssistant: () => void;
  onClose: () => void;
  onQuote: (text: string) => string | undefined;
  onScreen: (image: string) => string | undefined;
  onSelection: (text: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const owner = `book-reader-${note.id}`;
  const [maximized, setMaximized] = useState(false);
  const sizeLabel = maximized ? '还原阅读窗口' : '最大化阅读窗口';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const positionKey = `book-source-position:${file.id}`;
  const [initial] = useState<ReadingPosition>(() => {
    try {
      return JSON.parse(localStorage.getItem(positionKey) ?? '{}') ?? {};
    } catch {
      return {};
    }
  });
  const position = useRef<ReadingPosition | null>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const savePosition = () => {
      if (!position.current) return;
      try {
        localStorage.setItem(positionKey, JSON.stringify(position.current));
      } catch {
        /* Reading can continue without storage. */
      }
    };
    window.addEventListener('pagehide', savePosition);
    return () => {
      element.close();
      window.removeEventListener('pagehide', savePosition);
      savePosition();
    };
  }, [positionKey]);
  useAssistantHost(dialog);

  const capture = async () => {
    const area = readingRoot.current?.querySelector<HTMLElement>('.pdf-scroll, .epub-scroll');
    if (!area || area.getAttribute('aria-busy') === 'true' || area.dataset.readerError || !area.clientHeight) {
      setError('阅读内容尚未显示，请稍后重试。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const canvas = await captureReading(area);
      if (!area.isConnected) return;
      const { width, height } = canvas;
      const image = cropScreenshot(canvas, { x: 0, y: 0, width, height }, width, height);
      setError(onScreen(image) ?? '');
    } catch (error) {
      setError(error instanceof Error ? error.message : '截图失败，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby={heading}
      className={`modal modal-wide book-reader${maximized ? ' is-maximized' : ''}`}
      onCancel={(event) => {
        event.preventDefault();
        if (assistantOpen) onCloseAssistant();
        else if (maximized) setMaximized(false);
        else onClose();
      }}
    >
      <header className="modal-heading">
        <h2 id={heading}>{note.title}</h2>
        <div className="modal-heading-actions">
          <button type="button" className="button compact" disabled={busy} onClick={() => void capture()}>
            <ScanLine size={16} />
            {busy ? '正在截图…' : '就当前屏幕问青藜'}
          </button>
          <button
            type="button"
            className="icon-button book-reader-size"
            aria-label={sizeLabel}
            title={sizeLabel}
            disabled={busy}
            onClick={() => setMaximized((value) => !value)}
          >
            {maximized ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </button>
          <button type="button" className="icon-button" aria-label="退出阅读" onClick={onClose}>
            <X size={20} />
          </button>
        </div>
      </header>
      {error && <p className="inline-error book-reader-error" role="alert">{error}</p>}
      <div className="book-reader-content" ref={readingRoot}>
        <Suspense fallback={<Spinner label="正在打开电子书…" />}>
          {file.mime === 'application/pdf' ? (
            <PdfView fileId={file.id} cacheNote={note} initialPosition={initial} selectionOwner={owner}
              onPosition={(next) => { position.current = next; }} />
          ) : (
            <EpubView file={file} note={note} owner={owner} initial={initial}
              onPosition={(next) => { position.current = next; }} />
          )}
        </Suspense>
      </div>
      <SelectionToolbar owner={owner} onSelection={onSelection} onQuote={onQuote} />
    </dialog>
  );
}
