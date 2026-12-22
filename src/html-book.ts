import {
  BlobReader,
  BlobWriter,
  TextReader,
  ZipReader,
  ZipWriter,
  type FileEntry,
} from '@zip.js/zip.js';
import { BookRanges } from './book-ranges';
import { HTML_BOOK_MIME } from '../shared/types';
import { sniffMime } from '../shared/encryption';

type Volume = {
  title: string;
  author: string;
  entry: string;
  cover?: string;
  links?: Record<string, string>;
};
type Manifest = Partial<Volume> & { version?: number; volumes?: Partial<Volume>[] };
const invalid = () => new Error('书籍包目录或 book.json 无效。');
const html = /\.html?$/i;
const image = /\.(png|jpe?g|webp|gif|avif|svg)$/i;
const directory = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

export function resolvePath(base: string, href: string) {
  try {
    const url = new URL(
      href,
      'https://book.invalid/' + base.split('/').map(encodeURIComponent).join('/'),
    );
    if (url.origin !== 'https://book.invalid') return null;
    const path = decodeURIComponent(url.pathname.slice(1));
    return {
      path: path.endsWith('/') || !path ? path + 'index.html' : path,
      anchor: decodeURIComponent(url.hash.slice(1)),
    };
  } catch {
    return null;
  }
}

async function extract(entry: FileEntry) {
  const bytes = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      },
    }),
    { checkSignature: true },
  );
  if (offset !== bytes.length) throw invalid();
  return new Blob([bytes]);
}

export async function openPackage(input: Blob | File[] | BookRanges, fallback = '未命名书籍') {
  const ranges = input instanceof BookRanges ? input : null;
  ranges?.warm(0, 1);
  const reader = Array.isArray(input)
    ? null
    : new ZipReader<unknown>(input instanceof BookRanges ? input : new BlobReader(input));
  const files = new Map<string, () => Promise<Blob>>();
  let total = 0;
  function add(path: string, size: number, read: () => Promise<Blob>) {
    if (
      path.split('/').some((part) => !part || part === '..' || part === '.') ||
      /[\\\0]/.test(path) ||
      files.has(path)
    )
      throw invalid();
    if (files.size >= 30000 || size > 50_000_000 || (total += size) > 1_500_000_000)
      throw new Error('书籍包解压后过大或文件过多。');
    files.set(path, read);
  }
  async function read(path: string) {
    const load = files.get(path);
    if (!load) throw new Error('书籍包缺少文件 ' + path);
    return load();
  }
  try {
    if (Array.isArray(input)) {
      for (const file of input) {
        const path = file.webkitRelativePath.split('/').slice(1);
        if (!path.some((part) => part.startsWith('.')))
          add(path.join('/'), file.size, async () => file);
      }
    } else if (reader) {
      let styles = 0;
      for await (const entry of reader.getEntriesGenerator()) {
        if (entry.directory || entry.filename.startsWith('__MACOSX/')) continue;
        if (entry.encrypted) throw new Error('请先移除 ZIP 密码。');
        // Overlap the common reader styles with the first chapter request.
        if (
          ranges &&
          /\/(reader|mobile-reader|katex\.min|edition|epub)\.css$/i.test(entry.filename) &&
          styles++ < 4
        )
          ranges.warm(entry.offset, Math.min(entry.compressedSize + 256, 65536));
        add(entry.filename, entry.uncompressedSize, () => {
          ranges?.warm(entry.offset, entry.compressedSize + 30 + entry.filename.length);
          return extract(entry);
        });
      }
    }
    const paths = [...files.keys()];
    const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length;
    const indexes = paths.filter((path) => /(^|\/)index\.html?$/i.test(path)).sort(byDepth);
    const metadata = paths.filter((path) => /(^|\/)book\.json$/.test(path)).sort(byDepth)[0];
    const manifest: Manifest = metadata ? JSON.parse(await (await read(metadata)).text()) : {};
    if (
      !manifest ||
      Array.isArray(manifest) ||
      typeof manifest !== 'object' ||
      (manifest.version != null && manifest.version !== 1)
    )
      throw invalid();
    if (!metadata && indexes.length > 1 && byDepth(indexes[0], indexes[1]) === 0)
      throw new Error('有多个 HTML 入口，请用 book.json 指定分卷目录。');
    const prefix = metadata ? directory(metadata) : '';
    const title = (manifest.title || fallback).trim();
    if (title.length > 200) throw new Error('书名不能超过 200 个字符。');
    const entries = manifest.volumes ?? [manifest];
    if (!Array.isArray(entries) || !entries.length || entries.length > 200 || !title)
      throw invalid();
    const volumes: Volume[] = entries.map((item) => {
      if (manifest.volumes && !item.entry) throw invalid();
      const entry = item.entry ? prefix + item.entry : indexes[0];
      if (!entry || !html.test(entry) || !files.has(entry))
        throw new Error('书籍包缺少 HTML 入口，请检查 index.html 或 book.json。');
      const cover = item.cover ? prefix + item.cover : undefined;
      const name = (item.title || title).trim();
      if (!name || name.length > 200 || (cover && !files.has(cover))) throw invalid();
      const author = (item.author || manifest.author || '').trim();
      if (author.length > 200) throw new Error('作者不能超过 200 个字符。');
      return { title: name, author, entry, cover, links: item.links };
    });
    const roots = volumes.map((v) => directory(v.entry));
    if (roots.some((root, i) => roots.some((other, j) => i !== j && root.startsWith(other))))
      throw invalid();
    return {
      title,
      volumes,
      files,
      read,
      close: async () => {
        await reader?.close();
      },
    };
  } catch (error) {
    await reader?.close();
    if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) throw error;
    throw invalid();
  }
}

export async function packVolume(
  book: Awaited<ReturnType<typeof openPackage>>,
  volume: Volume,
  ids: string[],
) {
  const links: Record<string, string> = {};
  for (const [i, other] of book.volumes.entries()) {
    if (other !== volume) links[directory(other.entry)] = ids[i];
  }
  const otherRoots = Object.keys(links);
  const writer = new ZipWriter(new BlobWriter(), {
    extendedTimestamp: false,
    lastModDate: new Date(2000, 0, 1),
  });
  await writer.add('mimetype', new TextReader(HTML_BOOK_MIME), { level: 0 });
  await writer.add('book.json', new TextReader(JSON.stringify({ version: 1, ...volume, links })));
  const root = directory(volume.entry);
  // Keep common styles, fonts and the landing page near the manifest.
  // Write media with the first chapter that uses it, preserving original URLs.
  const available = new Set(
    [...book.files.keys()].filter(
      (path) =>
        path !== 'book.json' &&
        path !== 'mimetype' &&
        !otherRoots.some((dir) => path.startsWith(dir)),
    ),
  );
  const priority = (path: string) =>
    /\.css$/i.test(path)
      ? 0
      : /\.(woff2?|ttf|otf)$/i.test(path)
        ? 1
        : path === volume.entry
          ? 2
          : html.test(path)
            ? 3
            : 4;
  const ordered = [...available].sort((a, b) => priority(a) - priority(b));
  const media = new Set<string>();
  async function append(path: string) {
    if (!available.delete(path)) return;
    const blob = await book.read(path);
    await writer.add(path, new BlobReader(blob), {
      level: /\.(png|jpe?g|webp|avif|woff2?)$/i.test(path) ? 0 : 3,
    });
    if (!/\.(html?|css|svg)$/i.test(path)) return;
    for (const match of (await blob.text()).matchAll(
      /(?:src|href)\s*=\s*["']([^"']+)|url\(\s*["']?([^"')]+)/gi,
    )) {
      const target = resolvePath(path, match[1] || match[2]);
      if (target && image.test(target.path) && available.has(target.path)) media.add(target.path);
    }
  }
  for (const path of ordered) {
    if (image.test(path)) continue;
    await append(path);
    if (html.test(path)) {
      for (const asset of media) await append(asset);
      media.clear();
    }
  }
  for (const path of available)
    if (book.volumes.length === 1 || path.startsWith(root) || path === volume.cover)
      await append(path);
  for (const asset of media) await append(asset);
  const blob = await writer.close();
  if (blob.size > 50_000_000) throw new Error(volume.title + ' 压缩后超过 50 MB。');
  return new File([blob], volume.title + '.htmlbook', { type: HTML_BOOK_MIME });
}

export async function singleBook(file: File) {
  const book = await openPackage(file, file.name.replace(/\.[^.]+$/, ''));
  try {
    if (book.volumes.length !== 1) throw new Error('多卷书籍请从「新建」中导入。');
    return await packVolume(book, book.volumes[0], []);
  } finally {
    await book.close();
  }
}

export async function checkSource(file: File) {
  const mime = sniffMime(new Uint8Array(await file.slice(0, 64).arrayBuffer()));
  if (mime !== 'application/pdf' && mime !== 'application/epub+zip')
    throw new Error('无法识别 PDF 或 EPUB 文件。');
}
