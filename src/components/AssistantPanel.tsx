import { AI_PROMPT_LIMIT, GLOBAL_ASSISTANT_ID } from '../../shared/assistant';
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Camera,
  Check,
  CirclePlay,
  Copy,
  FilePlus2,
  FileText,
  MessageSquareQuote,
  MessagesSquare,
  Paperclip,
  Quote,
  RefreshCw,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { QingliIcon } from './QingliIcon';
import { openAssistantThreads } from '../assistant-threads';
import type { NoteDetail } from '../../shared/types';
import { CHAT_FILE_LIMIT, pageLabel, type ChatSource } from '../../shared/chat-files';
import { fileUrl } from '../api';
import { CachedImage } from './CachedImage';
import { useAssistantConversation } from './useAssistantConversation';
import { captureReading } from '../capture';
import { validatePreparedFiles, type AttachmentSource } from '../chat-files';
import { ChatFileDialog } from './ChatFileDialog';
import { AssistantWindow, type AssistantMode } from './AssistantWindow';
import { MarkdownView } from './LazyMarkdown';
import { ScreenshotCrop } from './ScreenshotCrop';
import { ActivityDots, Spinner, useQuestion } from './Primitives';
import { requestFind, requestPage } from '../find-request';

export interface AssistantHandle {
  addQuote: (text: string) => string | undefined;
  addImage: (image: string) => string | undefined;
}

interface Props {
  actionsRef: RefObject<AssistantHandle | null>;
  node?: NoteDetail;
  global?: boolean;
  showLauncher?: boolean;
  // A card in the middle of the screen (Android's 问青藜 window), never a sheet.
  centered?: boolean;
  visible: boolean;
  enabled: boolean;
  mode: AssistantMode;
  onModeChange: (mode: AssistantMode) => void;
  // The reading selection to quote; the global conversation has none.
  selection?: string;
  readingRoot: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onOpen: () => void;
  onChanged: () => void;
  onSettings: () => void;
  onNavigate: (id: string) => void;
  onImage: (src: string, alt: string) => void;
  // How many highlights and notes the file has, to offer sending them along.
  annotationCount?: number;
  // A book page's discussion: the conversation is the discussion note's thread,
  // titled after it, while "attach current file" offers the page itself.
  title?: string;
  fileNode?: NoteDetail;
  // What the conversation carries along, with an action beside it.
  context?: ReactNode;
  // A reply finished (the page's discussion list counts replies).
  onReplied?: () => void;
  headerActions?: ReactNode;
  // Sent once the conversation has loaded (a question asked from the page).
  initialPrompt?: { content: string; quote?: string };
  // A passage chosen on the page, quoted in the next question.
  initialQuote?: string;
  // A discussion not created yet: the first question creates it instead of
  // being sent here.
  onDraftSend?: (content: string, quote: string) => void;
}
export function AssistantPanel(props: Props) {
  const { node, visible } = props;
  const currentFile = props.fileNode ?? node;
  const scopeId = props.global ? GLOBAL_ASSISTANT_ID : node!.id;
  const [capturing, setCapturing] = useState(false),
    [canvas, setCanvas] = useState<HTMLCanvasElement | HTMLIFrameElement | null>(null),
    [copied, setCopied] = useState(''),
    [fileSource, setFileSource] = useState<AttachmentSource | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true),
    bottom = useRef<HTMLDivElement>(null),
    list = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const conversation = useAssistantConversation({
    ...props,
    quoteOrigin: currentFile ? { nodeId: currentFile.id, title: currentFile.title.slice(0, 200) } : undefined,
    scopeId,
    onSend: () => { follow.current = true; },
  });
  const {
    messages, nextBefore, settings, loading, sending, remoteBusy, uploading,
    error, setError, contextNotice, exporting, load, send, save, clear, cancel,
  } = conversation;
  const { prompt, setPrompt, quote, setQuote, quoteSource, image, setImage, withNotes, setWithNotes, files, setFiles } = conversation.composer;
  const scopeLabel = (file: { kind: string; pages?: number[]; pageCount?: number; origin?: ChatSource }) =>
    file.kind === 'image' ? '图片' : file.pages ? file.pages.length === file.pageCount ? '全部页' : `第 ${pageLabel(file.pages)} 页` : file.origin?.section ? `章节：${file.origin.section}` : '全文';
  const currentFiles = files.filter((file) => currentFile && file.origin?.nodeId === currentFile.id);
  const materials = [
    props.context ? '书籍上下文' : '',
    ...currentFiles.map((file) => `已附${scopeLabel(file)}`),
    quote ? '已附选文' : '', withNotes && props.annotationCount ? '已附批注' : '', image ? '已附截图' : '',
    files.length > currentFiles.length ? `另附 ${files.length - currentFiles.length} 个文件` : '',
  ].filter(Boolean).join(' · ') || (currentFile ? '未附正文' : '未附材料');
  const returnToSource = (source: ChatSource, text?: string, page = source.page) => {
    if (page) requestPage(source.nodeId, page);
    else if (text || source.section) requestFind(source.nodeId, text || source.section!);
    props.onClose();
    props.onNavigate(source.nodeId);
  };
  const question = useQuestion();
  const addQuote = (text: string) => {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const start = range?.startContainer;
    const element = start instanceof Element ? start : start?.parentElement;
    const inOriginal = range && element?.closest('.read-content, .pdf-view')
      && props.readingRoot.current?.contains(range.startContainer)
      && props.readingRoot.current.contains(range.endContainer);
    const page = Number(element?.closest<HTMLElement>('.pdf-page')?.dataset.page);
    const error = conversation.addQuote(text, inOriginal && currentFile && currentFile.kind !== 'folder'
      ? { nodeId: currentFile.id, title: currentFile.title.slice(0, 200), ...(page > 0 && currentFile.kind === 'pdf' ? { page } : {}) } : null);
    if (error) return error;
    // On phones the keyboard would cover the sheet; a tap on the field starts typing.
    if (!matchMedia('(pointer: coarse)').matches)
      requestAnimationFrame(() => promptInput.current?.focus({ preventScroll: true }));
  };
  useImperativeHandle(props.actionsRef, () => ({
    addQuote,
    addImage: (value) => {
      if (sending || remoteBusy) return '正在回复，请结束后再加入截图。';
      setError('');
      setImage(value);
      if (!matchMedia('(pointer: coarse)').matches)
        requestAnimationFrame(() => promptInput.current?.focus({ preventScroll: true }));
    },
  }));
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (visible && follow.current) bottom.current?.scrollIntoView({ block: 'nearest' });
  }, [messages, visible, props.mode]);

  const capture = async () => {
    const frame = props.readingRoot.current?.querySelector<HTMLIFrameElement>('iframe.html-book');
    if (frame?.contentDocument && frame.getAttribute('aria-busy') !== 'true' && !frame.dataset.readerError) {
      setError('');
      setCanvas(frame);
      return;
    }
    setCapturing(true);
    setError('');
    try {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const root = props.readingRoot.current?.querySelector<HTMLElement>(
        '.pdf-scroll, .epub-scroll, .html-book, .note-scroll',
      );
      if (!root || root.getAttribute('aria-busy') === 'true' || root.dataset.readerError)
        throw new Error('阅读区尚未加载，请稍后截图。');
      const result = await captureReading(root);
      if (mounted.current) setCanvas(result);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : '截图失败，请重试。');
    } finally {
      if (mounted.current) {
        setCapturing(false);
      }
    }
  };
  return (
    <>
      <AssistantWindow
        title={props.global ? '全局对话' : (props.title ?? node!.title)}
        showLauncher={props.showLauncher}
        centered={props.centered}
        label={props.global ? '全局青藜' : '青藜'}
        visible={visible}
        hidden={!props.enabled || capturing || canvas instanceof HTMLIFrameElement}
        busy={sending || remoteBusy}
        mode={props.mode}
        onModeChange={props.onModeChange}
        readingRoot={props.readingRoot}
        onOpen={props.onOpen}
        onClose={props.onClose}
        actions={
          <>
            {props.headerActions}
            <button
              className="icon-button"
              aria-label="全部青藜对话"
              title="全部青藜对话"
              onClick={openAssistantThreads}
            >
              <MessagesSquare size={16} />
            </button>
            <button
              className="icon-button"
              aria-label="刷新会话"
              disabled={sending || loading}
              onClick={() => void load()}
            >
              <RefreshCw size={16} />
            </button>
            <button
              className="icon-button"
              aria-label="清空会话"
              disabled={sending || remoteBusy || !messages.length}
              onClick={async () => {
                if (
                  !(await question.confirm(
                    props.global ? '清空全局会话？' : '清空这个文件的会话？',
                    '会话、截图和会话附件将被清理，已保存的笔记会保留。',
                    '清空会话',
                    true,
                  ))
                )
                  return;
                await clear();
              }}
            >
              <Trash2 size={16} />
            </button>
          </>
        }
      >
        {/* An empty conversation carries the set-up guide itself. */}
        {settings && !settings.configured && messages.length > 0 && (
          <div className="assistant-config">
            <span>先配置 DeepSeek API Key</span>
            <button className="text-button" onClick={props.onSettings}>
              打开设置
            </button>
          </div>
        )}
        {props.context && <div className="assistant-context">{props.context}</div>}
        <div
          className="assistant-messages"
          data-selection-owner={scopeId}
          ref={list}
          onScroll={() => {
            const el = list.current!;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
          }}
        >
          {nextBefore && (
            <button
              className="text-button older-messages"
              onClick={() => {
                follow.current = false;
                void load(nextBefore);
              }}
            >
              查看更早的消息
            </button>
          )}
          {loading ? (
            <Spinner label="正在读取会话…" />
          ) : !messages.length ? (
            <div className="assistant-empty">
              <QingliIcon size={36} />
              {settings && !settings.configured ? (
                <>
                  <p>配置 DeepSeek API Key 后，就可以向青藜提问。</p>
                  <button className="button primary compact" onClick={props.onSettings}>
                    打开设置
                  </button>
                </>
              ) : (
                <>
                  <p>附上文件、选中文字或截图，开始提问。</p>
                  <div className="assistant-starters" role="group" aria-label="快捷提问建议">
                    {(currentFile && currentFile.kind !== 'folder'
                      ? [
                          {
                            label: '总结本篇要点',
                            run: () => {
                              setPrompt('请总结这篇内容的核心观点与结构脉络。');
                              if (!currentFiles.length && !props.context && files.length < CHAT_FILE_LIMIT)
                                setFileSource({ type: 'note', note: currentFile });
                              else if (!matchMedia('(pointer: coarse)').matches)
                                promptInput.current?.focus({ preventScroll: true });
                            },
                          },
                          ...(props.annotationCount
                            ? [
                                {
                                  label: '梳理我的批注',
                                  run: () => {
                                    setWithNotes(true);
                                    setPrompt('请结合我的高亮与批注，帮我梳理核心思考与待解问题。');
                                    if (!matchMedia('(pointer: coarse)').matches)
                                      promptInput.current?.focus({ preventScroll: true });
                                  },
                                },
                              ]
                            : []),
                          {
                            label: '提炼关键问题',
                            run: () => {
                              setPrompt('这篇内容试图解决什么核心问题？有哪些值得进一步追问的地方？');
                              if (!currentFiles.length && !props.context && files.length < CHAT_FILE_LIMIT)
                                setFileSource({ type: 'note', note: currentFile });
                              else if (!matchMedia('(pointer: coarse)').matches)
                                promptInput.current?.focus({ preventScroll: true });
                            },
                          },
                        ]
                      : [
                          {
                            label: '梳理读书想法',
                            run: () => {
                              setPrompt('帮我梳理并延伸以下读书想法：\n');
                              if (!matchMedia('(pointer: coarse)').matches)
                                promptInput.current?.focus({ preventScroll: true });
                            },
                          },
                          {
                            label: '对比两个概念',
                            run: () => {
                              setPrompt('请帮我对比辨析以下两个概念的异同与适用边界：\n');
                              if (!matchMedia('(pointer: coarse)').matches)
                                promptInput.current?.focus({ preventScroll: true });
                            },
                          },
                          {
                            label: '整理零散记录',
                            run: () => {
                              setPrompt('请帮我将下面这段零散记录整理成结构清晰的笔记：\n');
                              if (!matchMedia('(pointer: coarse)').matches)
                                promptInput.current?.focus({ preventScroll: true });
                            },
                          },
                        ]
                    ).map((starter) => (
                      <button
                        key={starter.label}
                        type="button"
                        className="assistant-starter"
                        disabled={sending}
                        onClick={starter.run}
                      >
                        {starter.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : null}
          {messages.map((message) => (
            <article className={`chat-message chat-${message.role}`} key={message.id}>
              <div className="chat-role">{message.role === 'user' ? '你' : '青藜'}</div>
              {message.quote && (
                <details className="chat-quote">
                  <summary>引用文字</summary>
                  <blockquote>{message.quote}</blockquote>
                  {message.quoteSource && <button className="text-button source-link" title={message.quoteSource.title} onClick={() => returnToSource(message.quoteSource!, message.quote)}>返回原文</button>}
                </details>
              )}
              {message.annotations && (
                <details className="chat-quote">
                  <summary>我的批注</summary>
                  <blockquote>{message.annotations}</blockquote>
                </details>
              )}
              {message.image && (
                <button
                  className="chat-image"
                  aria-label="查看会话截图"
                  onClick={() => props.onImage(fileUrl(message.image!.id), '会话截图')}
                >
                  <CachedImage
                    src={fileUrl(message.image.id)}
                    alt="发送给青藜的截图"
                    loading="lazy"
                  />
                </button>
              )}
              {message.files?.map((file, index) => (
                <details className="chat-file-card" key={index}>
                  <summary>
                    {file.name}
                    <small>
                      {file.pages
                        ? `第 ${pageLabel(file.pages)} 页 · ${file.mode === 'images' ? '整页图片' : '文字优先'} · `
                        : ''}
                      {file.text.length.toLocaleString()} 字符
                      {file.images.length ? ` · ${file.images.length} 张图片` : ''}
                    </small>
                  </summary>
                  {file.text && <pre>{file.text}</pre>}
                  {file.images.map((image, imageIndex) => (
                    <button
                      className="chat-image"
                      key={imageIndex}
                      aria-label={
                        image.page ? `查看 ${file.name} 第 ${image.page} 页` : `查看 ${file.name}`
                      }
                      onClick={() =>
                        props.onImage(
                          fileUrl(image.file.id),
                          image.page ? `${file.name} · 第 ${image.page} 页` : file.name,
                        )
                      }
                    >
                      <CachedImage
                        src={fileUrl(image.file.id)}
                        alt={image.page ? `第 ${image.page} 页` : file.name}
                        loading="lazy"
                      />
                    </button>
                  ))}
                  {file.source && (
                    <a className="text-button" href={fileUrl(file.source.id, true)}>
                      下载原文件
                    </a>
                  )}
                  {file.origin && <button className="text-button source-link" title={file.origin.title} onClick={() => returnToSource(file.origin!, undefined, file.pages?.[0])}>返回原文</button>}
                </details>
              ))}
              {message.role === 'assistant' && message.reasoning && (
                <details className="chat-reasoning">
                  <summary>
                    查看思考过程
                    {message.status === 'pending' && !message.content && <span> · 思考中…</span>}
                  </summary>
                  <div className="chat-reasoning-content">{message.reasoning}</div>
                </details>
              )}
              {message.role === 'user' ? (
                <p className="chat-user-content">{message.content}</p>
              ) : message.content ? (
                <MarkdownView
                  content={message.content}
                  safeImages
                  onNavigate={props.onNavigate}
                  onImage={props.onImage}
                />
              ) : message.status === 'pending' ? (
                <ActivityDots />
              ) : null}
              {message.error && <p className="chat-error">{message.error}</p>}
              {message.role === 'assistant' && !!message.content && (
                <div className="chat-message-actions">
                  {message.status !== 'pending' && (
                    <button
                      className="text-button"
                      disabled={!!exporting}
                      onClick={() => void save(message)}
                    >
                      {message.exportedNodeId ? <Check size={14} /> : <FilePlus2 size={14} />}
                      {exporting === message.id
                        ? '保存中…'
                        : message.exportedNodeId
                          ? props.global
                            ? '打开笔记'
                            : '打开子笔记'
                          : props.global
                            ? '保存为笔记'
                            : '保存为子笔记'}
                    </button>
                  )}
                  {message.status === 'interrupted' && (
                    <button
                      className="text-button"
                      disabled={sending || remoteBusy || !settings?.configured}
                      onClick={() => void send(message.id)}
                    >
                      <CirclePlay size={14} />
                      继续生成
                    </button>
                  )}
                  <button
                    className="icon-button"
                    aria-label={copied === message.id ? '已复制回复' : '复制回复'}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(message.content);
                        setCopied(message.id);
                      } catch {
                        setError('复制失败，可选中回复手动复制。');
                      }
                    }}
                  >
                    <Copy size={14} />
                  </button>
                </div>
              )}
            </article>
          ))}
          <div ref={bottom} />
        </div>
        <form
          className="assistant-compose"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="assistant-materials" role="status" title={materials}><span>本次参考</span><strong>{materials}</strong></div>
          {quote && (
            <div className="context-quote">
              <Quote size={14} />
              <div className="context-quote-text"><span>{quote}</span>
                {quoteSource && <button type="button" className="text-button source-link" title={quoteSource.title} onClick={() => returnToSource(quoteSource, quote)}>返回原文</button>}
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="移除引用"
                disabled={sending}
                onClick={() => setQuote('')}
              >
                <X size={14} />
              </button>
            </div>
          )}
          {withNotes && !!props.annotationCount && (
            <div className="context-quote">
              <MessageSquareQuote size={14} />
              <span>附上这份文件的 {props.annotationCount} 条高亮与批注</span>
              <button
                type="button"
                className="icon-button"
                aria-label="不附上批注"
                disabled={sending}
                onClick={() => setWithNotes(false)}
              >
                <X size={14} />
              </button>
            </div>
          )}
          {image && (
            <div className="context-image">
              <button type="button" onClick={() => props.onImage(image, '待发送截图')}>
                <img src={image} alt="待发送截图" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="移除截图"
                disabled={sending}
                onClick={() => setImage('')}
              >
                <X size={14} />
              </button>
            </div>
          )}
          {!!files.length && (
            <div className="context-files" aria-label="待发送文件">
              {files.map((file) => (
                <div className="context-file" key={file.id}>
                  <Paperclip size={14} />
                  <div>
                    <strong>{file.name}</strong>
                    <small>
                      {scopeLabel(file)} ·{' '}
                      {file.pages
                        ? `第 ${pageLabel(file.pages)} 页 · ${file.mode === 'images' ? '整页图片' : '文字优先'}`
                        : `${file.text.length.toLocaleString()} 字符`}
                      {file.images.length ? ` · ${file.images.length} 张图片` : ''}
                    </small>
                    {file.origin && <button type="button" className="text-button source-link" title={file.origin.title} onClick={() => returnToSource(file.origin!, undefined, file.pages?.[0])}>返回原文</button>}
                  </div>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`移除附件 ${file.name}`}
                    disabled={sending}
                    onClick={() => setFiles((old) => old.filter((item) => item.id !== file.id))}
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="context-actions">
            {node && (props.fileNode ?? node).kind !== 'folder' && (
              <button
                type="button"
                className="text-button"
                disabled={sending || files.length >= CHAT_FILE_LIMIT}
                onClick={() => setFileSource({ type: 'note', note: props.fileNode ?? node })}
              >
                <FileText size={15} />
                <span className="action-label">附上当前文件</span>
              </button>
            )}
            <button
              type="button"
              className="text-button"
              disabled={sending || files.length >= CHAT_FILE_LIMIT}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={15} />
              <span className="action-label">另选文件</span>
            </button>
            <input
              ref={fileInput}
              type="file"
              hidden
              aria-label={props.global ? '选择全局聊天附件' : '选择聊天附件'}
              accept=".md,.markdown,.txt,.pdf,.png,.jpg,.jpeg,.gif,.webp,.avif,.svg"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) setFileSource({ type: 'local', file });
                event.target.value = '';
              }}
            />
            {/* A window of its own has no page to quote or capture. */}
            {!props.centered && props.selection !== undefined && (
              <button
                type="button"
                className="text-button"
                disabled={!props.selection || sending}
                title={props.selection ? undefined : '先在正文中选中文字'}
                onClick={() => {
                  const error = addQuote(props.selection!);
                  if (error) setError(error);
                }}
              >
                <Quote size={15} />
                <span className="action-label">
                  {props.selection ? '引用选中文字' : '选中正文后可引用'}
                </span>
              </button>
            )}
            {!!props.annotationCount && !withNotes && (
              <button
                type="button"
                className="text-button"
                disabled={sending}
                onClick={() => setWithNotes(true)}
              >
                <MessageSquareQuote size={15} />
                <span className="action-label">附上我的批注</span>
              </button>
            )}
            {!props.centered && (
              <button
                type="button"
                className="text-button"
                disabled={!node || sending || capturing}
                onClick={() => void capture()}
              >
                <Camera size={15} />
                <span className="action-label">框选截图</span>
              </button>
            )}
          </div>
          <textarea
            ref={promptInput}
            aria-label="发给青藜的问题"
            rows={3}
            maxLength={AI_PROMPT_LIMIT}
            value={prompt}
            placeholder={settings && !settings.configured ? '配置 API Key 后即可提问' : '问问青藜…'}
            disabled={sending || (!!settings && !settings.configured)}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229 &&
                !matchMedia('(pointer: coarse)').matches
              ) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
          {contextNotice && (
            <p className="field-hint" role="status">
              {contextNotice}
            </p>
          )}
          <div className="assistant-send">
            <span className={uploading || (remoteBusy && !sending) ? undefined : 'send-provider'}>
              {uploading
                ? '正在上传附件…'
                : remoteBusy && !sending
                  ? '其他页面正在生成回复…'
                  : 'DeepSeek'}
            </span>
            {sending ? (
              <button type="button" className="button" onClick={cancel}>
                <Square size={13} />
                {uploading ? '取消发送' : '停止生成'}
              </button>
            ) : (
              <button
                className="button primary"
                disabled={!prompt.trim() || !settings?.configured || remoteBusy || loading}
              >
                <Send size={14} />
                发送
              </button>
            )}
          </div>
        </form>
      </AssistantWindow>
      {fileSource && (
        <ChatFileDialog
          source={fileSource}
          onClose={() => setFileSource(null)}
          onPrepared={(file) => {
            const next = [...files, file];
            validatePreparedFiles(next);
            setFiles(next);
            setFileSource(null);
            setError('');
          }}
        />
      )}
      {capturing && (
        <div className="capture-loading" role="status">
          正在准备截图…
        </div>
      )}
      {canvas && (
        <ScreenshotCrop
          canvas={canvas}
          onDone={(value) => {
            setImage(value);
            setCanvas(null);
          }}
          onClose={() => setCanvas(null)}
        />
      )}
      {question.dialog}
    </>
  );
}
