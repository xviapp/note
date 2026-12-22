import { expect, it, vi } from 'vitest';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { BookRanges } from './book-ranges';
import { openPackage } from './html-book';

it('opens just the ZIP directory and first chapter, reuses the preview, then fills gaps', async () => {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: 0 });
  await zip.add('book.json', new TextReader('{"entry":"start.html"}'));
  await zip.add('start.html', new TextReader('第一章'));
  await zip.add('unrelated.jpg', new Uint8ArrayReader(new Uint8Array(3_000_000)));
  const source = new Blob([new Uint8Array(await zip.close())]);
  const load = vi.fn(async (a: number, b: number) => source.slice(a, b));
  const ranges = new BookRanges(source.size, load);
  const first = await openPackage(ranges);
  expect(await (await first.read(first.volumes[0].entry)).text()).toBe('第一章');
  await first.close();
  expect(load.mock.calls.reduce((sum, [a, b]) => sum + b - a, 0)).toBeLessThan(600000);
  const resumed = new BookRanges(source.size, load, ranges.preview());
  load.mockClear();
  const second = await openPackage(resumed);
  expect(await (await second.read('start.html')).text()).toBe('第一章');
  expect(load).not.toHaveBeenCalled();
  const complete = await resumed.complete('application/x-htmlbook');
  expect(load).toHaveBeenCalledTimes(1);
  expect(await complete.arrayBuffer()).toEqual(await source.arrayBuffer());
  await second.close();
});

it('shares overlapping reads, rejects short ranges and retries missing blocks', async () => {
  const data = new Blob([new Uint8Array(1_000_000)]);
  const load = vi
    .fn(async (a: number, b: number) => data.slice(a, b))
    .mockResolvedValueOnce(new Blob());
  const reader = new BookRanges(data.size, load);
  await expect(reader.readUint8Array(0, 32)).rejects.toThrow('不完整');
  const [a, b] = await Promise.all([reader.readUint8Array(0, 32), reader.readUint8Array(15, 10)]);
  expect(a.length).toBe(32);
  expect(b.length).toBe(10);
  expect(load).toHaveBeenCalledTimes(2);
});

it('accepts a complete response from a proxy without issuing further reads', async () => {
  const data = new Blob([new Uint8Array(1_000_000), 'end']);
  const load = vi.fn(async () => data);
  const reader = new BookRanges(data.size, load);
  await reader.readUint8Array(1, 10);
  expect(new TextDecoder().decode(await reader.readUint8Array(1_000_000, 9))).toBe('end');
  expect(load).toHaveBeenCalledTimes(1);
});

it('fills contiguous gaps sequentially without splitting at fixed window boundaries', async () => {
  const width = 262144;
  const data = new Blob([new Uint8Array(42 * width)]);
  let active = 0;
  const load = vi.fn(async (a: number, b: number) => {
    expect(++active).toBe(1);
    await Promise.resolve();
    active--;
    return data.slice(a, b);
  });
  const reader = new BookRanges(data.size, load);
  await reader.readUint8Array(0, 1);
  await reader.readUint8Array(33 * width, 1);
  load.mockClear();
  expect((await reader.complete('application/x-htmlbook')).size).toBe(data.size);
  expect(load.mock.calls).toEqual([
    [width, 33 * width],
    [34 * width, data.size],
  ]);
});

it('restores every downloaded block across sessions, including early chapters', async () => {
  const width = 262144;
  const source = new Blob([new Uint8Array(26 * width)]);
  const load = vi.fn(async (a: number, b: number) => source.slice(a, b));
  const book = new BookRanges(source.size, load);
  await book.readUint8Array(0, 21 * width);
  const reopened = new BookRanges(source.size, load, book.preview());
  load.mockClear();
  await reopened.readUint8Array(width, 20 * width);
  expect(load).not.toHaveBeenCalled();
  await reopened.complete('application/x-htmlbook');
  expect(load.mock.calls).toEqual([[21 * width, source.size]]);
});
