import { resolvePath, type openPackage } from './html-book';

type Book = Awaited<ReturnType<typeof openPackage>>;
const types: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

// Keep real nodes for in-page links, selection and search. Let the browser
// skip layout and paint of off-screen formula trees until they approach view.
export const readingBlocks =
  '.book-article > .bi-row, .book-article > :is(.gu-qiao-content,.landau-content,.edition-content) > :is(p,.eq-math,.eq-block)';

// Parse into an inert template. Only mount the resulting nodes in the scriptless,
// network-restricted frame, never in the application document.
export async function chapter(book: Book, path: string, doc: Document, signal: AbortSignal) {
  const markup = await (await book.read(path)).text();
  signal.throwIfAborted();
  const template = doc.createElement('template');
  template.innerHTML = markup;
  const content = template.content;
  content
    .querySelectorAll(
      'script,iframe,frame,object,embed,base,meta,title,template,area,animate,animateMotion,animateTransform,set,foreignObject',
    )
    .forEach((el) => el.remove());
  const urls = new Map<string, Promise<string>>();
  const sprites = new Map<string, Promise<Document>>();
  const links = new WeakMap<Element, string>();
  async function resource(base: string, ref: string) {
    if (/^data:(image|font)\//i.test(ref) || ref.startsWith('#')) return ref;
    const target = resolvePath(base, ref);
    if (!target || !book.files.has(target.path)) return '';
    const name = target.path;
    const type = types[name.split('.').pop()!.toLowerCase()];
    if (!type) return '';
    if (!urls.has(name))
      urls.set(
        name,
        book.read(name).then((blob) => {
          signal.throwIfAborted();
          const url = URL.createObjectURL(blob.slice(0, blob.size, type));
          signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
          return url;
        }),
      );
    return (await urls.get(name)) + (target.anchor ? '#' + target.anchor : '');
  }
  async function stylesheet(base: string, css: string) {
    // KaTeX publishes three encodings of each face. All supported engines
    // understand WOFF2, so avoid extracting both fallback files as well.
    css = css.replace(
      /(url\([^)]*\.woff2\) format\("woff2"\)),url\([^)]*\.woff\) format\("woff"\),url\([^)]*\.ttf\) format\("truetype"\)/gi,
      '$1',
    );
    const refs = [...css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)];
    const values = await Promise.all(refs.map((m) => resource(base, m[2])));
    let i = 0;
    return css.replace(
      /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
      () => 'url("' + (values[i++] || 'data:,') + '")',
    );
  }
  const pending: Promise<void>[] = [];
  const lazy = new Map<Element, (() => Promise<void>)[]>();
  function defer(el: Element, load: () => Promise<void>) {
    const tasks = lazy.get(el);
    if (tasks) tasks.push(load);
    else lazy.set(el, [load]);
  }
  const hasMath = !!content.querySelector('.katex');
  for (const el of content.querySelectorAll('*')) {
    const tag = el.localName;
    if (!el.hasAttributes() && tag !== 'style') continue;
    const ref = el.getAttribute('href') || el.getAttribute('xlink:href') || el.getAttribute('src');
    for (const name of el.getAttributeNames()) {
      if (
        /^(?:.*:)?(?:on|src|href|target|action|formaction|ping|poster|background|autofocus|download)/i.test(
          name,
        )
      )
        el.removeAttribute(name);
    }
    if (tag === 'style')
      pending.push(
        stylesheet(path, el.textContent || '').then((css) => {
          el.textContent = css;
        }),
      );
    const inline = el.getAttribute('style');
    if (inline?.includes('url('))
      pending.push(
        stylesheet(path, inline).then((css) => {
          el.setAttribute('style', css);
        }),
      );
    if (!ref) continue;
    const target = resolvePath(path, ref);
    if (tag === 'link' && !hasMath && target?.path.endsWith('/katex.min.css')) {
      el.remove();
      continue;
    }
    if (tag === 'link') {
      if (el.getAttribute('rel') === 'stylesheet' && target && book.files.has(target.path)) {
        const style = doc.createElement('style');
        el.replaceWith(style);
        pending.push(
          book
            .read(target.path)
            .then((blob) => blob.text())
            .then(async (css) => {
              // Apply the formula layout immediately. Local font files may
              // still require a network round trip on a first visit.
              if (target.path.endsWith('/katex.min.css')) {
                const faces = css.match(/@font-face\s*\{[^{}]*\}/gi);
                if (faces) {
                  css = css.replace(/@font-face\s*\{[^{}]*\}/gi, '');
                  const fonts = doc.createElement('style');
                  style.parentNode!.insertBefore(fonts, style.nextSibling);
                  void stylesheet(
                    target.path,
                    faces.join('').replaceAll('font-display:block', 'font-display:swap'),
                  )
                    .then((text) => {
                      if (!signal.aborted) fonts.textContent = text;
                    })
                    .catch(() => {});
                }
              }
              style.textContent = await stylesheet(target.path, css);
            }),
        );
      } else el.remove();
    } else if (tag === 'a' && target) {
      links.set(el, ref);
      el.setAttribute('href', '#');
    } else if (tag === 'img' || tag === 'image') {
      if (tag === 'img') el.setAttribute('loading', 'lazy');
      defer(el, async () => {
        const url = await resource(path, ref);
        if (url) el.setAttribute(tag === 'img' ? 'src' : 'href', url);
      });
    } else if (tag === 'use' && target?.anchor) {
      if (target.path === path) el.setAttribute('href', '#' + target.anchor);
      else if (book.files.has(target.path)) {
        // Materialize only glyphs inside visible MathJax formulas.
        defer(el.closest('svg') ?? el, async () => {
          if (!sprites.has(target.path))
            sprites.set(
              target.path,
              book
                .read(target.path)
                .then((blob) => blob.text())
                .then((text) => new DOMParser().parseFromString(text, 'image/svg+xml')),
            );
          const svg = await sprites.get(target.path)!;
          const d = svg.getElementById(target.anchor)?.getAttribute('d');
          if (!d || signal.aborted) return;
          const glyph = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
          glyph.setAttribute('d', d);
          glyph.setAttribute('transform', el.getAttribute('transform') || '');
          el.replaceWith(glyph);
        });
      }
    }
  }
  await Promise.all(pending);
  signal.throwIfAborted();
  const body = markup.match(/<body\b[^>]*>/i)?.[0] ?? '';
  doc.documentElement.lang = markup.match(/<html\b[^>]*\blang=["']([^"']+)/i)?.[1] ?? '';
  doc.body.className = body.match(/\bclass=["']([^"']+)/i)?.[1] ?? '';
  doc.body.replaceChildren(content);
  if (lazy.size) {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting || signal.aborted) continue;
          observer.unobserve(target);
          for (const task of lazy.get(target) ?? []) void task().catch(() => {});
          lazy.delete(target);
        }
      },
      { root: doc, rootMargin: '900px 0px' },
    );
    for (const el of lazy.keys()) observer.observe(el);
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }
  return links;
}
