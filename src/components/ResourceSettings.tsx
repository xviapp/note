import { useEffect, useState } from 'react';
import type { Usage } from '../../shared/cloud-usage';
import { api, formatBytes } from '../api';
import { bookMetrics } from '../book-metrics';
import { useCache } from './OfflineCache';
import { Spinner, type Confirm } from './Primitives';

function Stats({ values }: { values: [string, string | number][] }) {
  return (
    <div className="storage-breakdown">
      {values.map(([label, value]) => (
        <div key={label}>
          <span>{label}</span>
          <strong>{value.toLocaleString()}</strong>
        </div>
      ))}
    </div>
  );
}

export function ResourceSettings() {
  const [usage, setUsage] = useState<Usage>();
  const [error, setError] = useState('');
  const cache = useCache();
  const books = cache.notes.filter((item) => item.bookSource);
  const counters = bookMetrics();
  useEffect(() => {
    void api<Usage>('/api/storage/resources')
      .then(setUsage)
      .catch((e) => setError(e.message));
  }, []);
  const cloud = usage?.cloud;
  return (
    <>
      <section className="settings-section resource-section">
        <h2>Cloudflare</h2>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        {!usage && !error && <Spinner />}
        {cloud && (
          <>
            <p className="field-hint">
              {new Date(cloud.at).toISOString().slice(0, 16).replace('T', ' ')} UTC · 当日累计
            </p>
            <Stats
              values={[
                ['Worker 请求', cloud.requests],
                [
                  'CPU 中位数',
                  cloud.cpuP50 == null ? '—' : (cloud.cpuP50 / 1000).toFixed(2) + ' ms',
                ],
                ['D1 读取行数', cloud.rowsRead],
                ['D1 写入行数', cloud.rowsWritten],
                ['R2 操作', cloud.operations],
                ['R2 占用', cloud.storage == null ? '—' : formatBytes(cloud.storage)],
              ]}
            />
          </>
        )}
        {usage && !cloud && <p role="status">未同步 Cloudflare 用量</p>}
        {usage && (
          <Stats
            values={[
              ['去重节省', formatBytes(usage.sharedBytes)],
              ['青藜累计输入 Token', usage.input],
              ['青藜累计输出 Token', usage.output],
            ]}
          />
        )}
      </section>
      <section className="settings-section resource-section">
        <h2>本机缓存</h2>
        <div className="usage-heading">
          <strong>{formatBytes(cache.bytes)}</strong> / {formatBytes(cache.limit)}
        </div>
        <progress value={cache.bytes} max={cache.limit} />
        <Stats
          values={[
            [
              '本次运行 HTML 开卷命中',
              counters.reads
                ? Math.round((counters.hits / counters.reads) * 100) +
                  '%（' +
                  counters.hits +
                  '/' +
                  counters.reads +
                  '）'
                : '—',
            ],
            ['下载请求', counters.requests],
            ['下载量', formatBytes(counters.bytes)],
          ]}
        />
        {books.map(({ node, bytes, complete }) => (
          <div className="resource-book" key={node.id}>
            <span>{node.title}</span>
            <span>
              {complete ? '整卷' : '部分'} · {formatBytes(bytes)}
            </span>
          </div>
        ))}
      </section>
    </>
  );
}

export function HistorySettings({
  confirm,
  onChanged,
}: {
  confirm: Confirm;
  onChanged: () => void;
}) {
  const [keep, setKeep] = useState(3);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function review() {
    setBusy(true);
    setMessage('');
    try {
      const { ids, bytes } = await api<{ ids: string[]; bytes: number }>(
        `/api/storage/history?keep=${keep}`,
      );
      if (!ids.length) return setMessage('没有可清理的版本。');
      if (
        !(await confirm(
          `永久删除 ${ids.length} 个历史版本？`,
          `全库本批所含文件共 ${formatBytes(bytes)}，含重复引用。保留当前版本、最近 ${keep} 个历史版本、博客发布版本和回收站内容。未引用的文件将在清理后释放。`,
          '永久删除',
        ))
      )
        return;
      const { removed } = await api<{ removed: number }>('/api/storage/history', 'DELETE', {
        ids,
        keep,
      });
      setMessage(`已清理 ${removed} 个历史版本。`);
      onChanged();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="settings-section resource-section">
      <h2>清理历史版本</h2>
      <div className="quota-form">
        <label>
          每篇保留的历史版本
          <select
            value={keep}
            onChange={(e) => {
              setKeep(Number(e.target.value));
              setMessage('');
            }}
            disabled={busy}
          >
            {[0, 1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n} 个
              </option>
            ))}
          </select>
        </label>
        <button className="button" disabled={busy} onClick={review}>
          检查可清理版本
        </button>
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
