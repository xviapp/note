import { bookRead, bookDownload } from './book-metrics';
import type { FileInfo } from '../shared/types';
import { openBlob } from './encryption';
import { BookRanges } from './book-ranges';
import { openPackage } from './html-book';
import { bookRangeLoader, cachedBookPreview, cachedFile, rawFile } from './offline-cache';
import { proxyReady } from './proxy';

// Reuse inflated chapters, styles and fonts only within the open book. Never
// persist unsealed bytes, and keep the working set bounded on phones.
function memoize(book: Awaited<ReturnType<typeof openPackage>>) {
  const read = book.read;
  const cache = new Map<string, Blob>();
  const pending = new Map<string, Promise<Blob>>();
  let size = 0;
  book.read = async (path) => {
    const hit = cache.get(path);
    if (hit) {
      cache.delete(path);
      cache.set(path, hit);
      return hit;
    }
    const request = pending.get(path);
    if (request) return request;
    const result = read(path)
      .then((blob) => {
        if (blob.size <= 10_000_000) {
          cache.set(path, blob);
          size += blob.size;
          while (size > 20_000_000 || cache.size > 256) {
            const first = cache.keys().next().value!;
            size -= cache.get(first)!.size;
            cache.delete(first);
          }
        }
        return blob;
      })
      .finally(() => pending.delete(path));
    pending.set(path, result);
    return result;
  };
  return book;
}

export async function readingPackage(noteId: string, file: FileInfo, signal: AbortSignal) {
  const saved = await cachedFile(file.id);
  signal.throwIfAborted();
  if (!saved && !file.key_id && file.size >= 5_000_000) {
    await proxyReady();
    const savedBlocks = await cachedBookPreview(noteId, file);
    signal.throwIfAborted();
    const load = bookRangeLoader(file, signal);
    const ranges = new BookRanges(
      file.size,
      async (start, end) => {
        const block = await load(start, end);
        bookDownload(block.size);
        return block;
      },
      savedBlocks,
    );
    const initial = ranges.preview().length;
    const archive = memoize(await openPackage(ranges));
    bookRead(initial > 0 && initial === ranges.preview().length);
    return { archive, ranges, complete: () => ranges.complete(file.mime) };
  }
  const blob = saved ?? (await rawFile(file.id));
  bookRead(!!saved);
  if (!saved) bookDownload(blob.size);
  signal.throwIfAborted();
  const archive = memoize(await openPackage(await openBlob(blob)));
  return { archive, ranges: null, complete: saved ? null : async () => blob };
}
