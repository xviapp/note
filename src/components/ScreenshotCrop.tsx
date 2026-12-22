import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { captureReading, cropScreenshot } from '../capture';
import { Modal } from './Primitives';

type Area = { x: number; y: number; width: number; height: number };
export function ScreenshotCrop({
  canvas,
  onDone,
  onClose,
}: {
  canvas: HTMLCanvasElement | HTMLIFrameElement;
  onDone: (image: string) => void;
  onClose: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null),
    start = useRef<{ x: number; y: number } | null>(null);
  const [area, setArea] = useState<Area | null>(null),
    [error, setError] = useState('');
  const live = canvas instanceof HTMLIFrameElement;
  const [busy, setBusy] = useState(false);
  const [url] = useState(() => (live ? '' : canvas.toDataURL('image/png')));
  const cancelled = useRef(false);
  const close = () => {
    cancelled.current = true;
    onClose();
  };
  useEffect(() => {
    cancelled.current = false;
    let previous = '';
    const observer = new ResizeObserver(([entry]) => {
      const size = `${entry.contentRect.width}:${entry.contentRect.height}`;
      if (previous && previous !== size) setArea(null);
      previous = size;
    });
    observer.observe(stage.current!);
    return () => {
      cancelled.current = true;
      observer.disconnect();
    };
  }, []);
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = stage.current!.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    };
  };
  return (
    <Modal
      title="框选截图"
      wide
      className={live ? 'capture-modal live-crop' : 'capture-modal'}
      onClose={close}
    >
      <div
        className="capture-stage"
        ref={stage}
        aria-label="拖动选择截图区域"
        onPointerDown={(e) => {
          if (busy || e.button !== 0) return;
          e.preventDefault();
          stage.current!.setPointerCapture(e.pointerId);
          start.current = point(e);
          setArea(null);
        }}
        onPointerMove={(e) => {
          if (!start.current) return;
          const p = point(e),
            s = start.current;
          setArea({
            x: Math.min(p.x, s.x),
            y: Math.min(p.y, s.y),
            width: Math.abs(p.x - s.x),
            height: Math.abs(p.y - s.y),
          });
        }}
        onPointerUp={() => {
          start.current = null;
        }}
        onPointerCancel={() => {
          start.current = null;
        }}
      >
        {!live && <img src={url} alt="当前阅读区截图" draggable={false} />}
        {area && (
          <div
            className="capture-box"
            style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
          />
        )}
      </div>

      <div className="dialog-actions">
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <button
          disabled={busy}
          className="button"
          onClick={() => {
            const rect = stage.current!.getBoundingClientRect();
            setArea({ x: 0, y: 0, width: rect.width, height: rect.height });
          }}
        >
          选择整个阅读区
        </button>
        <button
          className="button primary"
          disabled={busy || !area || area.width < 8 || area.height < 8}
          onClick={async () => {
            if (!area) return;
            setBusy(true);
            try {
              const rect = stage.current!.getBoundingClientRect();
              if (live) {
                if (!canvas.isConnected || !canvas.contentDocument)
                  throw new Error('阅读区已关闭。');
                const sx = canvas.clientWidth / rect.width,
                  sy = canvas.clientHeight / rect.height;
                const image = await captureReading(canvas, {
                  x: area.x * sx,
                  y: area.y * sy,
                  width: area.width * sx,
                  height: area.height * sy,
                });
                if (!cancelled.current)
                  onDone(
                    cropScreenshot(
                      image,
                      { x: 0, y: 0, width: image.width, height: image.height },
                      image.width,
                      image.height,
                    ),
                  );
              } else onDone(cropScreenshot(canvas, area, rect.width, rect.height));
            } catch (e) {
              setBusy(false);
              setError(e instanceof Error ? e.message : '截图失败，请重新框选。');
            }
          }}
        >
          {busy ? '正在截图…' : '采用截图'}
        </button>
      </div>
    </Modal>
  );
}
