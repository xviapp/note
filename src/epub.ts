import { BlobReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import DOMPurify from 'dompurify';
import { sniffMime } from '../shared/encryption';

const ORIGIN = 'https://epub.invalid';
const MARKUP_LIMIT = 4 * 1024 * 1024;
const IMAGE_LIMIT = 10 * 1024 * 1024;
const invalid = () => new Error('EPUB 文件损坏，或缺少可读章节。');

function target(base: string, href: string) {
  try {
    // These URLs only resolve ZIP paths; they are never passed to fetch.
    const url = new URL(href, ORIGIN + '/' + base.split('/').map(encodeURIComponent).join('/'));
    if (url.origin !== ORIGIN) return null;
    return { path: decodeURIComponent(url.pathname.slice(1)), anchor: decodeURIComponent(url.hash.slice(1)) };
  } catch {
    return null;
  }
}

async function entryBytes(entry: FileEntry, limit: number, signal?: AbortSignal) {
  if (entry.encrypted) throw new Error('这本 EPUB 需要额外的文件密码。');
  if (entry.uncompressedSize > limit) throw new Error('EPUB 内的单个文件过大。');
  const bytes = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    },
  }), { checkSignature: true, signal });
  if (offset !== bytes.length) throw invalid();
  return bytes;
}

function xml(text: string) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagNameNS('*', 'parsererror').length) throw invalid();
  return doc;
}

function elements(node: Document | Element, tag: string) {
  return Array.from(node.getElementsByTagNameNS('*', tag));
}

function template(text: string) {
  const node = document.createElement('template');
  node.innerHTML = text;
  return node.content;
}

interface Chapter {
  path: string;
  title: string;
  mime: string;
}
type Jump = (path: string, anchor: string) => void;

export async function openEpub(blob: Blob, signal?: AbortSignal) {
  const reader = new ZipReader(new BlobReader(blob));
  try {
    const entries = new Map<string, FileEntry>();
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (!entry.directory) entries.set(entry.filename, entry);
    }
    const read = async (path: string, signal?: AbortSignal) => {
      const entry = entries.get(path);
      if (!entry) throw invalid();
      return new TextDecoder().decode(await entryBytes(entry, MARKUP_LIMIT, signal));
    };
    const container = xml(await read('META-INF/container.xml', signal));
    const root = elements(container, 'rootfile')[0]?.getAttribute('full-path');
    const packagePath = root && target('', root)?.path;
    if (!packagePath) throw invalid();
    const pkg = xml(await read(packagePath, signal));
    const spine = elements(pkg, 'spine')[0];
    if (!spine) throw invalid();
    const manifest = new Map(elements(pkg, 'item').map((item) => [item.getAttribute('id'), item]));
    const nav = [...manifest.values()].find((item) => item.getAttribute('properties')?.split(/\s+/).includes('nav'));
    const ncx = manifest.get(spine.getAttribute('toc'));
    const toc = new Map<string, string>();
    const label = (from: string, href: string, title: string) => {
      const link = target(from, href);
      if (link && title.trim() && !toc.has(link.path)) toc.set(link.path, title.trim().replace(/\s+/g, ' '));
    };
    try {
      const path = target(packagePath, (nav ?? ncx)?.getAttribute('href') || '')?.path;
      if (path && nav) {
        const fragment = template(await read(path, signal));
        const section = [...fragment.querySelectorAll('nav')].find((item) =>
          item.getAttribute('epub:type')?.split(/\s+/).includes('toc'),
        ) ?? fragment.querySelector('nav');
        for (const a of section?.querySelectorAll('a[href]') ?? [])
          label(path, a.getAttribute('href')!, a.textContent || '');
      } else if (path && ncx) {
        for (const point of elements(xml(await read(path, signal)), 'navPoint')) {
          const href = elements(point, 'content')[0]?.getAttribute('src');
          if (href) label(path, href, elements(point, 'text')[0]?.textContent || '');
        }
      }
    } catch {
      // The spine still gives the reading order if the optional directory is damaged.
      signal?.throwIfAborted();
    }
    const chapters: Chapter[] = [];
    for (const ref of elements(spine, 'itemref')) {
      const item = manifest.get(ref.getAttribute('idref'));
      const href = item?.getAttribute('href');
      const mime = item?.getAttribute('media-type') || '';
      const path = href && target(packagePath, href)?.path;
      if (path && entries.has(path) && /^(application\/xhtml\+xml|text\/html|image\/(png|jpeg|gif|webp|avif))$/.test(mime))
        chapters.push({ path, mime, title: toc.get(path) ?? `第 ${chapters.length + 1} 节` });
    }
    if (!chapters.length) throw invalid();

    return {
      chapters,
      async chapter(index: number, jump: Jump, signal: AbortSignal) {
        const { path, mime } = chapters[index];
        const urls = new Map<string, string>();
        const dispose = () => urls.forEach((url) => URL.revokeObjectURL(url));
        let total = 0;
        const image = async (imagePath: string) => {
          if (urls.has(imagePath)) return urls.get(imagePath);
          const entry = entries.get(imagePath);
          if (!entry || total + entry.uncompressedSize > 32 * 1024 * 1024) return;
          const bytes = await entryBytes(entry, IMAGE_LIMIT, signal);
          const type = sniffMime(bytes);
          if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) return;
          signal.throwIfAborted();
          total += bytes.length;
          const url = URL.createObjectURL(new Blob([bytes], { type }));
          urls.set(imagePath, url);
          return url;
        };
        try {
          const raw = mime.startsWith('image/') ? template('<img>') : template(await read(path, signal));
          // Some EPUB covers wrap a raster image in SVG to preserve its aspect ratio.
          for (const svg of raw.querySelectorAll('svg')) {
            const src = svg.querySelector('image')?.getAttribute('href') ||
              svg.querySelector('image')?.getAttribute('xlink:href');
            if (!src) continue;
            const img = document.createElement('img');
            img.setAttribute('data-epub-src', src);
            svg.replaceWith(img);
          }
          for (const img of raw.querySelectorAll('img[src]'))
            img.setAttribute('data-epub-src', img.getAttribute('src')!);
          for (const a of raw.querySelectorAll('a[href]'))
            a.setAttribute('data-epub-link', a.getAttribute('href')!);
          if (mime.startsWith('image/')) raw.querySelector('img')!.setAttribute('data-epub-src', '');
          const content = DOMPurify.sanitize(raw, {
            RETURN_DOM_FRAGMENT: true,
            ALLOWED_TAGS: ['a', 'abbr', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'cite',
              'code', 'dd', 'del', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3',
              'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby',
              's', 'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th',
              'thead', 'tr', 'u', 'ul'],
            ALLOWED_ATTR: ['alt', 'colspan', 'dir', 'id', 'lang', 'rowspan', 'start', 'title', 'data-epub-src', 'data-epub-link'],
            ALLOW_DATA_ATTR: false,
            ALLOW_ARIA_ATTR: false,
            ADD_FORBID_CONTENTS: ['title'],
            SANITIZE_NAMED_PROPS: true,
          });
          for (const img of content.querySelectorAll('img')) {
            const src = img.getAttribute('data-epub-src');
            img.removeAttribute('data-epub-src');
            const link = src === null ? null : target(path, src);
            if (!link) continue;
            try {
              const url = await image(link.path);
              if (url) img.src = url;
            } catch {
              signal.throwIfAborted();
            }
          }
          for (const a of content.querySelectorAll('a[data-epub-link]')) {
            const link = target(path, a.getAttribute('data-epub-link')!);
            a.removeAttribute('data-epub-link');
            if (!link || !chapters.some((chapter) => chapter.path === link.path)) continue;
            a.setAttribute('href', '#');
            a.addEventListener('click', (event) => {
              event.preventDefault();
              jump(link.path, link.anchor);
            });
          }
          signal.throwIfAborted();
          return { content, dispose };
        } catch (error) {
          dispose();
          throw error;
        }
      },
      close: () => reader.close(),
    };
  } catch (error) {
    await reader.close();
    throw error;
  }
}
