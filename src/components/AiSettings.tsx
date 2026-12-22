import { rememberSettings } from '../assistant-cache';
import { useEffect, useState } from 'react';
import { QingliIcon } from './QingliIcon';
import {
  AI_DEFAULT_MAX_TOKENS,
  AI_REPLY_LIMITS,
  AI_DEFAULT_THINKING_LEVEL,
  type AssistantSettings,
  type ThinkingLevel,
} from '../../shared/assistant';
import { api } from '../api';
import type { Confirm } from './Primitives';

export function AiSettings({ confirm }: { confirm: Confirm }) {
  const [settings, setSettings] = useState<AssistantSettings | null>(null);
  const [key, setKey] = useState(''),
    [busy, setBusy] = useState(false);
  const [maxTokens, setMaxTokens] = useState<number>(AI_DEFAULT_MAX_TOKENS);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(AI_DEFAULT_THINKING_LEVEL);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  useEffect(() => {
    let live = true;
    api<AssistantSettings>('/api/ai/settings')
      .then((value) => {
        if (live) {
          rememberSettings(value);
          setSettings(value);
          setMaxTokens(value.maxTokens);
          setThinkingLevel(value.thinkingLevel ?? AI_DEFAULT_THINKING_LEVEL);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, []);
  const run = async (action: 'save' | 'test' | 'clear') => {
    if (
      action === 'clear' &&
      !(await confirm('清除 AI 配置？', '会话记录和已保存的笔记会保留。', '清除配置', true))
    )
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (action === 'test') {
        await api('/api/ai/test', 'POST', key.trim() ? { apiKey: key.trim() } : {});
        setNotice(key.trim() ? '连接成功，保存后即可使用。' : '连接成功。');
      } else {
        const saved = await api<AssistantSettings>(
          '/api/ai/settings',
          action === 'save' ? 'PUT' : 'DELETE',
          action === 'save'
            ? { ...(key.trim() ? { apiKey: key.trim() } : {}), maxTokens, thinkingLevel }
            : undefined,
        );
        rememberSettings(saved);
        setSettings(saved);
        setMaxTokens(saved.maxTokens);
        setThinkingLevel(saved.thinkingLevel ?? AI_DEFAULT_THINKING_LEVEL);
        setKey('');
        setNotice(action === 'save' ? 'AI 配置已保存。' : 'AI 配置已清除。');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="settings-section ai-settings">
      <h2>
        <QingliIcon size={24} />
        青藜
      </h2>
      <div className="setting-row">
        <div>
          <strong>DeepSeek</strong>
          <p>deepseek-flash · 文字和图片</p>
        </div>
        <span className="muted">
          {settings ? (settings.configured ? '已配置' : '未配置') : '加载中…'}
        </span>
      </div>
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run('save');
        }}
      >
        <label>
          DeepSeek API Key
          <input
            type="password"
            autoComplete="off"
            name="deepseek-api-key"
            value={key}
            maxLength={512}
            disabled={busy}
            placeholder={settings?.configured ? '输入新 Key 可替换现有配置' : 'sk-…'}
            onChange={(e) => {
              setKey(e.target.value);
              setNotice('');
            }}
          />
        </label>
        <label>
          单次回复上限
          <select
            value={maxTokens}
            disabled={busy || !settings}
            onChange={(e) => {
              setMaxTokens(Number(e.target.value));
              setNotice('');
            }}
          >
            {AI_REPLY_LIMITS.map((limit) => (
              <option key={limit} value={limit}>
                {limit} tokens{limit === AI_DEFAULT_MAX_TOKENS ? '（默认）' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          思考深度
          <select
            value={thinkingLevel}
            disabled={busy || !settings}
            aria-describedby="ai-thinking-hint"
            onChange={(e) => {
              setThinkingLevel(e.target.value as ThinkingLevel);
              setNotice('');
            }}
          >
            <option value="none">关闭（默认）</option>
            <option value="low">低</option>
            <option value="high">高</option>
            <option value="max">最高</option>
          </select>
        </label>
        <p className="field-hint" id="ai-thinking-hint">
          用于青藜会话。深度越高，通常等待越久、消耗越多；思考与回答共用单次回复上限。
        </p>
        <p className="field-hint">
          密钥加密保存在服务端。仅发送你提交的问题、附件、引用、截图和本文件的近期会话；调用按
          DeepSeek 账户计费。
        </p>
        <div className="ai-settings-actions">
          <button
            className="button primary"
            disabled={busy || !settings || (!key.trim() && !settings.configured)}
          >
            保存 AI 配置
          </button>
          <button
            className="button"
            type="button"
            disabled={busy || (!key.trim() && !settings?.configured)}
            onClick={() => void run('test')}
          >
            {busy ? '处理中…' : '测试连接'}
          </button>
          {settings?.configured && (
            <button
              className="text-button danger-text"
              type="button"
              disabled={busy}
              onClick={() => void run('clear')}
            >
              清除配置
            </button>
          )}
        </div>
      </form>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="field-hint" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
