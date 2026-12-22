import { expect, test, type Page } from './fixtures';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { pdfFixture } from './pdf-fixtures';
import { chooseNodeType } from './note-actions';
import { preparePassword } from '../shared/password';
import type { NoteDetail, NoteNode } from '../shared/types';

// A 2×2 PNG: enough for the browser to decode, shrink and re-encode as JPEG.
const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
);
// DeepSeek is the e2e server's local stand-in (scripts/e2e-server.mjs).
async function login(page: Page, baseURL: string) {
  const headers = { origin: new URL(baseURL).origin };
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.initialized ? '/api/auth/login' : '/api/auth/setup', {
    headers,
    data: status.initialized
      ? { password: await preparePassword('Note2026', status.password) }
      : {
          password: await preparePassword('Note2026'),
          token: 'e2e-test-only-setup-token-never-deploy-0001',
        },
  });
  expect(auth.ok()).toBe(true);
  await page.request.put('/api/ai/settings', {
    headers,
    data: { apiKey: 'sk-e2e-placeholder-key' },
  });
}

test('book details edit the title and cover, and pages expose the book contents', async ({ page, baseURL }, info) => {
  test.setTimeout(60_000);
  await login(page, baseURL!);
  const headers = { origin: new URL(baseURL!).origin };
  const book: NoteNode = await (await page.request.post('/api/nodes', { headers, data: { kind: 'folder', title: '量子力学', book: { author: '教材作者', pageCount: 100 } } })).json();
  const pages: NoteNode[] = [];
  for (const number of [1, 2]) pages.push(await (await page.request.post(`/api/nodes/${book.id}/pages`, { headers, data: { page: number, content: `## 波函数与测量\n\n这是第 ${number} 页。` } })).json());
  await page.goto(`/n/${book.id}`);
  const card = page.getByRole('region', { name: '书籍资料' });
  await card.getByRole('button', { name: '书籍资料', exact: true }).click();
  const form = page.getByRole('dialog', { name: '书籍资料' });
  await form.getByLabel('书名', { exact: true }).fill('量子力学入门');
  await form.getByLabel('上传封面', { exact: true }).setInputFiles({ name: 'cover.png', mimeType: 'image/png', buffer: photo });
  await expect(form.getByAltText('待保存的封面')).toBeVisible();
  let failed = false;
  await page.route(`**/api/nodes/${book.id}/book`, async (route) => {
    if (route.request().method() === 'PUT' && !failed) {
      failed = true;
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '暂时无法保存' }) });
    }
    await route.continue();
  });
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('暂时无法保存');
  await expect(form.getByLabel('书名', { exact: true })).toHaveValue('量子力学入门');
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate((value) => window.dispatchEvent(new StorageEvent('storage', { key: 'note:theme', newValue: value })), theme);
    await page.screenshot({ path: info.outputPath(`book-form-${theme}.png`) });
  }
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('量子力学入门');
  await expect(card.getByAltText('《量子力学入门》封面')).toBeVisible();
  const detail: NoteDetail = await (await page.request.get(`/api/nodes/${book.id}`)).json();
  expect(detail.book!.cover_blob_id).toBeTruthy();
  await page.reload();
  await expect(card.getByAltText('《量子力学入门》封面')).toBeVisible();
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate((value) => window.dispatchEvent(new StorageEvent('storage', { key: 'note:theme', newValue: value })), theme);
    await page.screenshot({ path: info.outputPath(`book-cover-${theme}.png`) });
  }
  await page.locator('.book-page-row', { hasText: '第 1 页' }).click();
  // The contents button shares the note actions' row instead of taking its own.
  const actions = page.locator('.note-actions');
  await expect(actions.getByRole('button', { name: '书内目录', exact: true })).toBeVisible();
  await page.locator('.note-toolbar').screenshot({ path: info.outputPath('book-page-toolbar.png') });
  await page.getByRole('button', { name: '书内目录', exact: true }).click();
  const contents = page.getByRole('dialog', { name: '书内目录' });
  await expect(contents.getByRole('button', { name: /第 1 页/ })).toHaveAttribute('aria-current', 'page');
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate((value) => window.dispatchEvent(new StorageEvent('storage', { key: 'note:theme', newValue: value })), theme);
    await page.screenshot({ path: info.outputPath(`book-contents-${theme}.png`) });
  }
  await contents.getByRole('button', { name: /第 2 页/ }).click();
  await expect(page).toHaveURL(new RegExp(`/n/${pages[1].id}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('第 2 页');
  await page.goto(`/n/${book.id}`);
  await card.getByRole('button', { name: '书籍资料', exact: true }).click();
  await form.getByRole('button', { name: '移除封面' }).click();
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(card.locator('.book-cover')).toHaveCount(0);
});

test('a photographed page is read, discussed in 青藜 and summarized into reading notes', async ({
  page,
  baseURL,
}, info) => {
  await login(page, baseURL!);
  await page.goto('/');
  await page.getByRole('button', { name: '新建', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建笔记' });
  await chooseNodeType(form, '书籍');
  await form.getByLabel('标题').fill('人类简史');
  await form.getByLabel('作者').fill('赫拉利');
  await form.getByLabel('总页数').fill('400');
  // A preset fills the role; 青藜 can also write a guide for this book.
  await form
    .getByLabel('阅读角色预设')
    .selectOption({ label: '历史研究者 · 历史、传记与纪实作品' });
  await expect(form.getByLabel('青藜角色')).toHaveValue(/历史研究者/);
  await form.getByRole('button', { name: '让青藜生成' }).click();
  await expect(form.getByLabel('青藜角色')).toHaveValue(
    '你是一位历史研究者，陪读者看清本书的核心论点与证据。',
  );
  await form.getByRole('button', { name: '创建' }).click();
  await expect(page.locator('.document-kind')).toHaveText('书籍');

  // A book adds pages from its card, not from "新建".
  await expect(page.locator('.document-meta')).not.toContainText('新建');
  // The book's own page talks with 青藜 about the whole book.
  await expect(page.locator('.assistant-launcher:visible')).toHaveCount(1);
  const card = page.getByRole('region', { name: '书籍资料' });
  await card.getByRole('button', { name: '手动添加页面' }).click();
  const typed = page.getByRole('dialog', { name: '手动添加页面' });
  await typed.getByLabel('页码').fill('11');
  await typed.getByLabel('正文').fill('农业出现之前，人类以采集为生。');
  await typed.getByRole('button', { name: '保存页面' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('第 11 页');
  await expect(page.locator('.read-content')).toContainText('农业出现之前');
  await expect(page.locator('.document-meta')).not.toContainText('新建');
  await expect(page.locator('.assistant-launcher:visible')).toHaveCount(1);
  await page.locator('.assistant-launcher:visible').click();
  await expect(page.getByRole('complementary', { name: '青藜' })).toBeVisible();
  await expect(page.locator('.reading-with-assistant')).not.toHaveClass(/assistant-docked/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.assistant-launcher:visible')).toHaveCount(1);
  await page.goBack();

  // Photograph page 12: recognized, then summarized with questions.
  await card
    .locator('input[type=file][multiple]')
    .setInputFiles({ name: 'page.png', mimeType: 'image/png', buffer: photo });
  const dialog = page.getByRole('dialog', { name: '识别 1 张书页' });
  await dialog.getByLabel('页码').fill('12');
  await dialog.getByRole('button', { name: '开始识别' }).click();
  const row = page.locator('.book-page-row', { hasText: '第 12 页' });
  await expect(row).toContainText('作者质疑农业革命让生活更好的说法。');
  await expect(card).toContainText('12/400 页');

  await row.click();
  await expect(page.locator('.read-content')).toContainText('小麦驯化了人类');
  const insights = page.getByRole('region', { name: '本页摘要与讨论' });
  await expect(insights).toContainText('作者质疑农业革命让生活更好的说法。');

  // A question starts a discussion in 青藜 and is asked at once.
  await insights.getByRole('button', { name: '为什么说农业革命是骗局？' }).click();
  const qingli = page.getByRole('complementary', { name: '青藜' });
  await expect(qingli).toContainText('为什么说农业革命是骗局？');
  await expect(qingli).toContainText('先回答：作者是说个体的生活变差了。');
  await expect(qingli).toContainText('已带上：《人类简史》');
  await expect(page.locator('.reading-with-assistant')).not.toHaveClass(/assistant-docked/);

  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate((value) => window.dispatchEvent(new StorageEvent('storage', { key: 'note:theme', newValue: value })), theme);
    await page.screenshot({ path: info.outputPath(`book-qingli-${theme}.png`) });
  }

  // Summarize it into the page's reading note.
  await qingli.getByRole('button', { name: '整理到笔记', exact: true }).click();
  await expect(page.getByText('已追加到「第 12 页 · 读书笔记」')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(insights).toContainText('1 条回复 · 已整理到笔记');
  await expect(insights.getByRole('button', { name: /本页读书笔记/ })).toBeVisible();

  // Another question from the page's ask bar is a second discussion.
  await page.getByLabel('就这一页提问').fill('作者的证据可靠吗？');
  await page.getByRole('button', { name: '提问', exact: true }).click();
  await expect(qingli).toContainText('作者的证据可靠吗？');
  await expect(qingli).toContainText('先回答：作者是说个体的生活变差了。');
  await page.keyboard.press('Escape');
  await expect(insights).toContainText('讨论（2）');
  // Discussions stay out of the tree and lists.
  const pageId = new URL(page.url()).pathname.split('/').pop()!;
  const children = await (await page.request.get(`/api/nodes?parent=${pageId}`)).json();
  expect(children.nodes.map((node: { title: string }) => node.title)).toEqual([
    '第 12 页 · 读书笔记',
  ]);

  // The book collects the pages' reading notes.
  await page.goBack();
  await page.getByRole('button', { name: '汇总读书笔记' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('《人类简史》读书笔记');
  await expect(page.locator('.read-content')).toContainText('第 12 页');
  await expect(page.locator('.read-content')).toContainText('多数人的生活并没有变好。');
});

async function epubFixture() {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await zip.add('mimetype', new TextReader('application/epub+zip'), {
    level: 0, extendedTimestamp: false, zip64: false, dataDescriptor: false,
  });
  await zip.add('META-INF/container.xml', new TextReader(
    '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
  ));
  await zip.add('OPS/book.opf', new TextReader(`<package><manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="first" href="one.xhtml" media-type="application/xhtml+xml"/>
    <item id="second" href="two.xhtml" media-type="application/xhtml+xml"/>
    </manifest><spine><itemref idref="first"/><itemref idref="second"/></spine></package>`));
  await zip.add('OPS/nav.xhtml', new TextReader(
    '<nav epub:type="toc"><a href="one.xhtml">第一章</a><a href="two.xhtml">第二章</a></nav>',
  ));
  await zip.add('OPS/one.xhtml', new TextReader(`<html><body><h1>第一章</h1>
    <p>这是选中后要问青藜的电子书正文。</p>
    <img src="../cover.png" alt="书中插图">
    <img src="https://example.invalid/external.png" alt="">
    <a href="two.xhtml#story">继续阅读</a>
    ${'<p>书籍可按屏阅读。左右滑动时，在当前章节内逐屏前进，抵达末尾后进入下一章节。</p>'.repeat(55)}
    </body></html>`));
  await zip.add('OPS/two.xhtml', new TextReader('<h1 id="story">第二章</h1><p>第二章的正文。</p>'));
  await zip.add('cover.png', new Uint8ArrayReader(photo));
  return Buffer.from(await zip.close());
}

async function swipePage(page: Page, area: ReturnType<Page['locator']>, direction: 'left' | 'right') {
  const bounds = (await area.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const start = direction === 'left' ? 0.8 : 0.2;
  const end = 1 - start;
  const y = Math.round(bounds.y + bounds.height * 0.65);
  try {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: Math.round(bounds.x + bounds.width * start), y }],
    });
    for (let step = 1; step <= 6; step++) {
      const x = Math.round(bounds.x + bounds.width * (start + (end - start) * step / 6));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

async function captureColorRange(screenshot: ReturnType<Page['locator']>) {
  return screenshot.evaluate(async (element) => {
    const image = element as HTMLImageElement;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0, 100, 100);
    const pixels = context.getImageData(5, 5, 90, 50).data;
    let lowest = 255, highest = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      lowest = Math.min(lowest, pixels[i]);
      highest = Math.max(highest, pixels[i]);
    }
    return highest - lowest;
  });
}

for (const format of ['PDF', 'EPUB'] as const) {
  test(`reads a book's ${format} and asks 青藜 about the visible area and selected text`, async ({ page, baseURL }, info) => {
    await login(page, baseURL!);
    const headers = { origin: new URL(baseURL!).origin };
    const book: NoteNode = await (await page.request.post('/api/nodes', {
      headers, data: { kind: 'folder', title: '电子书测试', book: {} },
    })).json();
    await page.goto(`/n/${book.id}`);
    const card = page.getByRole('region', { name: '书籍资料' });
    await card.getByRole('button', { name: '书籍资料', exact: true }).click();
    const form = page.getByRole('dialog', { name: '书籍资料' });
    await form.getByLabel('电子书文件').setInputFiles({
      name: `sample.${format.toLowerCase()}`,
      mimeType: format === 'PDF' ? 'application/pdf' : 'application/epub+zip',
      buffer: format === 'PDF' ? pdfFixture() : await epubFixture(),
    });
    await form.getByRole('button', { name: '保存', exact: true }).click();
    const open = card.getByRole('button', { name: `阅读 ${format}`, exact: true });
    await open.click();
    const reader = page.getByRole('dialog', { name: '电子书测试' });
    const selected = format === 'PDF'
      ? reader.locator('.pdf-page[data-page="1"] .pdf-text-layer').getByText('A quiet page - 1', { exact: true })
      : reader.getByText('这是选中后要问青藜的电子书正文。', { exact: true });
    await expect(selected).toBeVisible();
    if (format === 'EPUB') {
      await expect(reader.getByRole('img', { name: '书中插图' })).toHaveAttribute('src', /^blob:/);
      await expect(reader.locator('img[src^="https:"]')).toHaveCount(0);
      await expect(reader.getByLabel('EPUB 目录').locator('option')).toHaveText(['第一章', '第二章']);
    }
    const normalBounds = (await reader.boundingBox())!;
    const maximize = reader.getByRole('button', { name: '最大化阅读窗口' });
    let secondScreen: string | null = null;
    if (info.project.name === 'desktop') {
      expect(normalBounds.width).toBeLessThan(page.viewportSize()!.width);
      await maximize.click();
    } else {
      await expect(maximize).toBeHidden();
      const phoneFull = reader.getByRole('button', { name: '全屏阅读', exact: true });
      await phoneFull.click();
      await expect(reader.getByRole('toolbar', { name: `${format} 阅读工具` })).toBeHidden();
      const area = reader.getByLabel(`${format} 阅读区`);
      if (format === 'PDF') {
        await swipePage(page, area, 'left');
        await expect(area.locator('.pdf-page[data-page="2"]')).toHaveAttribute('aria-busy', 'false');
        await expect(area.locator('.pdf-page[data-page="1"]')).toHaveCount(0);
        await swipePage(page, area, 'right');
        await expect(selected).toBeVisible();
      } else {
        await swipePage(page, area, 'left');
        await expect.poll(() => area.evaluate((el) => Math.round(el.scrollLeft / el.clientWidth))).toBe(1);
        await expect(area.getByRole('heading', { name: '第二章' })).toHaveCount(0);
        await reader.getByRole('button', { name: '就当前屏幕问青藜' }).click();
        const assistant = reader.locator('.assistant-panel');
        const screenshot = assistant.getByAltText('待发送截图');
        await expect(screenshot).toBeVisible();
        expect(await captureColorRange(screenshot)).toBeGreaterThan(35);
        secondScreen = await screenshot.getAttribute('src');
        await assistant.getByRole('button', { name: '关闭青藜' }).click();
        await swipePage(page, area, 'right');
        await expect.poll(() => area.evaluate((el) => el.scrollLeft)).toBe(0);
      }
    }
    const fullBounds = (await reader.boundingBox())!;
    expect(fullBounds.width).toBe(page.viewportSize()!.width);
    expect(fullBounds.height).toBe(page.viewportSize()!.height);

    for (const theme of ['light', 'dark', 'starry']) {
      await page.evaluate((value) => window.dispatchEvent(new StorageEvent('storage', {
        key: 'note:theme', newValue: value,
      })), theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      if (format === 'PDF') {
        await expect(reader.locator('.pdf-page[data-page="1"]')).toHaveAttribute('aria-busy', 'false');
      }
      await page.screenshot({ path: info.outputPath(`reader-${theme}.png`) });
    }

    const quoted = await selected.textContent();
    await selected.evaluate((element) => {
      const selection = getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await reader.getByRole('toolbar', { name: '选中文字操作' }).getByRole('button', { name: '问青藜' }).click();
    const assistant = reader.locator('.assistant-panel');
    await expect(assistant.locator('.context-quote-text')).toHaveText(quoted!);
    await assistant.getByRole('button', { name: '关闭青藜' }).click();

    await reader.getByRole('button', { name: '就当前屏幕问青藜' }).click();
    const screenshot = assistant.getByAltText('待发送截图');
    await expect(screenshot).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
    expect(await captureColorRange(screenshot)).toBeGreaterThan(35);
    if (secondScreen) expect(await screenshot.getAttribute('src')).not.toBe(secondScreen);
    await assistant.getByRole('textbox', { name: '发给青藜的问题' }).fill('解释这段内容');
    const send = page.waitForRequest((request) =>
      request.method() === 'POST' && request.url().endsWith(`/api/nodes/${book.id}/assistant`));
    await assistant.getByRole('button', { name: '发送', exact: true }).click();
    expect((await send).postDataJSON()).toMatchObject({
      content: '解释这段内容',
      quote: quoted,
      image: expect.stringMatching(/^data:image\/jpeg;base64,/),
    });
    await expect(assistant.getByText('先回答：作者是说个体的生活变差了。')).toBeVisible();
    await assistant.getByRole('button', { name: '关闭青藜' }).click();

    if (info.project.name === 'mobile') {
      await reader.getByRole('button', { name: '退出全屏阅读' }).click();
      await expect(reader.getByRole('toolbar', { name: `${format} 阅读工具` })).toBeVisible();
    }
    if (format === 'PDF') {
      await reader.getByRole('button', { name: '下一页' }).click();
      await expect(reader.getByLabel('PDF 页码')).toHaveValue('2');
    } else {
      await reader.getByRole('link', { name: '继续阅读' }).click();
      await expect(reader.getByRole('heading', { name: '第二章' })).toBeVisible();
      if (info.project.name === 'mobile') {
        const area = reader.getByLabel('EPUB 阅读区');
        await swipePage(page, area, 'right');
        await expect(reader.getByLabel('EPUB 目录')).toHaveValue('0');
        await expect.poll(() => area.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
        await swipePage(page, area, 'left');
        await expect(reader.getByRole('heading', { name: '第二章' })).toBeVisible();
      }
    }
    if (info.project.name === 'desktop') {
      await reader.getByRole('button', { name: '还原阅读窗口' }).click();
      expect(await reader.boundingBox()).toEqual(normalBounds);
      if (format === 'PDF') await expect(reader.getByLabel('PDF 页码')).toHaveValue('2');
      else await expect(reader.getByRole('heading', { name: '第二章' })).toBeVisible();
    }
    await reader.getByRole('button', { name: '退出阅读' }).click();
    await open.click();
    if (format === 'PDF') await expect(reader.getByLabel('PDF 页码')).toHaveValue('2');
    else await expect(reader.getByRole('heading', { name: '第二章' })).toBeVisible();
  });
}

test('imports an HTML collection in order and reads isolated chapters and shared images', async ({ page, baseURL }, info) => {
  await login(page, baseURL!);
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await zip.add('book.json', new TextReader(JSON.stringify({
    version: 1, title: '物理讲义', author: '作者', volumes: [
      { title: '力学', entry: 'one/index.html', cover: 'shared/photo.png' },
      { title: '电学', entry: 'two/index.html' },
    ],
  })));
  await zip.add('shared/photo.png', new Uint8ArrayReader(photo));
  await zip.add('shared/main.css', new TextReader('a { color: rgb(20, 80, 150) }'));
  await zip.add('one/index.html', new TextReader(`<link rel="stylesheet" href="../shared/main.css">
    <script>parent.document.title="不应执行"</script>
    <img src="../shared/photo.png" alt="插图"><img src="https://example.org/test.png">
    <a href="章节/a.html#formula">第一章</a>`));
  const paragraphs = '<div class="bi-row"><p style="height:35vh">正文</p></div>'.repeat(50);
  await zip.add('one/章节/a.html', new TextReader(`<article class="book-article">${paragraphs}
    <div class="bi-row" id="formula" style="background:rgb(40,120,200)"><p>牛顿定律</p><a href="../../two/">下一卷</a><p style="height:55vh"></p></div>
    ${paragraphs}</article>`));
  // An unrelated asset large enough to keep the archive off the small-file path.
  await zip.add('one/unused.jpg', new Uint8ArrayReader(new Uint8Array(6200000)), { level: 0 });
  await zip.add('two/index.html', new TextReader('<p>电磁场</p>'));
  await page.goto('/');
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await page.getByRole('button', { name: '导入书籍…' }).click();
  const form = page.getByRole('dialog', { name: '导入书籍' });
  await form.locator('input[type=file]').first().setInputFiles({
    name: 'physics.htmlbook', mimeType: 'application/zip', buffer: Buffer.from(await zip.close()),
  });
  await expect(form.locator('li')).toHaveText(['力学', '电学']);
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await form.screenshot({ path: info.outputPath('import-' + theme + '.png') });
  }
  const nodes: NoteNode[] = [];
  page.on('response', async res => {
    if (res.url().endsWith('/api/nodes') && res.request().method() === 'POST') nodes.push(await res.json());
  });
  await form.getByRole('button', { name: '导入', exact: true }).click();
  await expect(form).toHaveCount(0, { timeout: 15000 });
  await expect.poll(() => nodes.map(n => n.title)).toEqual(['物理讲义', '力学', '电学']);
  expect(nodes.slice(1).map(n => n.parent_id)).toEqual([nodes[0].id, nodes[0].id]);
  await page.goto('/n/' + nodes[1].id);
  const ranges: number[] = [];
  page.on('response', response => {
    if (response.headers()['content-type'] === 'application/x-htmlbook')
      ranges.push(Number(response.headers()['content-length']));
  });
  const open = page.getByRole('button', { name: '阅读 HTML' });
  await open.click();
  const reader = page.locator('.html-reader');
  const launcher = reader.getByRole('button', { name: '打开青藜', exact: true });
  const frame = page.frameLocator('iframe.html-book');
  await expect(launcher).toBeVisible();
  await expect(page.locator('dialog.book-reader, .html-reader .modal-heading')).toHaveCount(0);
  const viewport = page.viewportSize()!;
  await expect.poll(() => reader.locator('iframe').boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
  const button = (await launcher.boundingBox())!;
  expect(viewport.width - button.x - button.width).toBeLessThanOrEqual(24);
  expect(viewport.height - button.y - button.height).toBeLessThanOrEqual(24);
  await expect(frame.getByRole('img', { name: '插图' })).toHaveAttribute('src', /^blob:/);
  await expect(frame.locator('img[src^="https:"]')).toHaveCount(0);
  await expect(frame.getByText('第一章')).toHaveCSS('color', 'rgb(20, 80, 150)');
  await expect(page).not.toHaveTitle('不应执行');
  expect(ranges.length).toBeGreaterThan(0);
  expect(ranges.reduce((total, size) => total + size, 0)).toBeLessThan(1_000_000);
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await page.screenshot({ path: info.outputPath('reader-' + theme + '.png') });
  }
  await launcher.click();
  await expect(reader.getByRole('textbox', { name: '发给青藜的问题' })).toBeVisible();
  await page.getByRole('button', { name: '关闭青藜' }).click();
  await frame.getByText('第一章').click();
  await expect(frame.getByText('牛顿定律')).toBeInViewport();
  await page.getByRole('button', { name: '退出阅读' }).click();
  await open.click();
  await expect(frame.getByText('牛顿定律')).toBeInViewport();
  const beforeCapture = ranges.length;
  await launcher.click();
  await page.getByRole('button', { name: '框选截图' }).click();
  const preview = page.locator('.live-crop .capture-stage');
  await expect(preview).toBeVisible();
  await expect(page.getByAltText('当前阅读区截图')).toHaveCount(0);
  for (const theme of ['light', 'dark', 'starry']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await page.screenshot({ path: info.outputPath('live-' + theme + '.png') });
  }
  const box = (await preview.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5);
  await page.mouse.up();
  await page.getByRole('button', { name: '采用截图' }).click();
  await expect(page.getByAltText('待发送截图')).toBeVisible();
  // The row at the restored scroll position must stay in the crop.
  expect(await page.getByAltText('待发送截图').evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 3);
    return [...context.getImageData(0, 0, 1, 1).data];
  }).then(([r,g,b]) => Math.abs(r-40) + Math.abs(g-120) + Math.abs(b-200))).toBeLessThan(10);
  expect(ranges).toHaveLength(beforeCapture);
  await page.getByRole('button', { name: '移除截图' }).click();
  await page.getByRole('button', { name: '关闭青藜' }).click();
  await frame.getByText('下一卷').click();
  await expect(page).toHaveURL(new RegExp(nodes[2].id));
  await open.click();
  await expect(frame.getByText('电磁场')).toBeVisible();
  await launcher.click();
  await page.getByRole('button', { name: '框选截图' }).click();
  await page.getByRole('button', { name: '选择整个阅读区' }).click();
  await page.getByRole('button', { name: '采用截图' }).click();
  await expect(page.getByAltText('待发送截图')).toBeVisible();
  await page.getByRole('button', { name: '关闭青藜' }).click();
  await frame.getByText('电磁场').click();
  await page.keyboard.press('Escape');
  await expect(reader).toHaveCount(0);
  await expect(open).toBeVisible();
});
