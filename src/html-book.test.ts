import { describe, expect, it } from 'vitest';
import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { openPackage, resolvePath, singleBook } from './html-book';
import { sniffMime } from '../shared/encryption';

async function zip(files: Record<string, string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [path, data] of Object.entries(files))
    await writer.add(path, new TextReader(data), { level: 0 });
  return new File([new Uint8Array(await writer.close())], '教材.zip');
}

describe('HTML book packages', () => {
  it('preserves a nested ZIP, UTF-8 paths and chapter anchors', async () => {
    const file = await singleBook(
      await zip({
        '教材/index.html': '<a href="章节/一.html">一</a>',
        '教材/章节/一.html': '正文',
      }),
    );
    expect(sniffMime(new Uint8Array(await file.arrayBuffer()))).toBe('application/x-htmlbook');
    const book = await openPackage(file);
    expect(book.volumes[0].entry).toBe('教材/index.html');
    expect(await (await book.read('教材/章节/一.html')).text()).toBe('正文');
    await book.close();
    expect(resolvePath('教材/章节/一.html', '../index.html#%E7%9B%AE%E5%BD%95')).toEqual({
      path: '教材/index.html',
      anchor: '目录',
    });
    expect(resolvePath('index.html', 'https://example.org/')).toBeNull();
    expect(resolvePath('index.html', 'javascript:alert(1)')).toBeNull();
  });

  it('rejects invalid directories, missing entries and overlapping volumes', async () => {
    await expect(openPackage(await zip({ '../index.html': '' }))).rejects.toThrow('无效');
    await expect(openPackage(await zip({ 'only.css': '' }))).rejects.toThrow('入口');
    await expect(
      openPackage(
        await zip({
          'book.json': JSON.stringify({
            volumes: [{ entry: 'index.html' }, { entry: 'sub/index.html' }],
          }),
          'index.html': '',
          'sub/index.html': '',
        }),
      ),
    ).rejects.toThrow('无效');
  });
});

it('places reader assets and chapter illustrations before unrelated media', async () => {
  const source = await zip({
    'unused.png': 'unused',
    'second.html': 'second',
    'index.html': '<img src="photo.png">',
    'photo.png': 'photo',
    'reader.css': 'body{}',
    'font.woff2': 'font',
  });
  const packed = await openPackage(await singleBook(source));
  expect([...packed.files.keys()].slice(2)).toEqual([
    'reader.css',
    'font.woff2',
    'index.html',
    'photo.png',
    'second.html',
    'unused.png',
  ]);
  await packed.close();
});
