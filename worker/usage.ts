import { readCloud, type CloudSource, type CloudUsage, type Usage } from '../shared/cloud-usage';
import { AppError, integer } from './http';
import type { Env } from './types';

type Snapshot = { source: CloudSource; cloud: CloudUsage };
export async function refreshUsage(env: Env) {
  if (!env.CF_ANALYTICS_TOKEN) return;
  const previous = await env.DB.prepare('SELECT cloud_usage FROM site WHERE id=1').first<string>(
    'cloud_usage',
  );
  if (!previous) return;
  const { source } = JSON.parse(previous) as Snapshot;
  const cloud = await readCloud(source, env.CF_ANALYTICS_TOKEN);
  await env.DB.prepare('UPDATE site SET cloud_usage=? WHERE id=1')
    .bind(JSON.stringify({ source, cloud }))
    .run();
}
export async function resourceUsage(env: Env): Promise<Usage> {
  const site = await env.DB.prepare(
    `SELECT ai_input_tokens,ai_output_tokens,cloud_usage,
    (SELECT coalesce(sum(saved),0) FROM (
      SELECT (count(*)-1)*max(size) saved FROM blobs WHERE shared_key IS NOT NULL
      AND state='ready' GROUP BY shared_key HAVING count(*)>1
    )) shared FROM site WHERE id=1`,
  ).first<{
    ai_input_tokens: number;
    ai_output_tokens: number;
    cloud_usage: string | null;
    shared: number;
  }>();
  if (!site) throw new AppError(503, '用量统计不可用。');
  return {
    input: site.ai_input_tokens,
    output: site.ai_output_tokens,
    sharedBytes: site.shared,
    cloud: site.cloud_usage ? (JSON.parse(site.cloud_usage) as Snapshot).cloud : null,
  };
}

// Preview only non-current history. Check ranks and publication again in the
// DELETE so concurrent edits cannot expand what the user confirmed.
const candidates = `WITH ranked AS (
  SELECT v.id,v.body_blob_id,v.created_at,
    row_number() OVER (PARTITION BY v.node_id ORDER BY v.sequence DESC) position
  FROM versions v JOIN nodes n ON n.id=v.node_id
  WHERE n.trash_id IS NULL AND v.id<>n.current_version_id
), eligible AS (
  SELECT * FROM ranked WHERE position>? AND NOT EXISTS (
    SELECT 1 FROM blog_posts p WHERE p.version_id=ranked.id
  ) ORDER BY created_at,id LIMIT 100
)`;
export async function historyPreview(env: Env, keep: unknown) {
  const rows = await env.DB.prepare(
    candidates +
      `
    SELECT e.id,b.size+coalesce((SELECT sum(a.size) FROM version_assets va
      JOIN blobs a ON a.id=va.blob_id WHERE va.version_id=e.id),0) bytes
    FROM eligible e JOIN blobs b ON b.id=e.body_blob_id`,
  )
    .bind(integer(keep, '保留版本数', 0, 5))
    .all<{ id: string; bytes: number }>();
  return {
    ids: rows.results.map((r) => r.id),
    bytes: rows.results.reduce((sum, r) => sum + r.bytes, 0),
  };
}
export async function trimHistory(env: Env, data: Record<string, unknown>) {
  if (
    !Array.isArray(data.ids) ||
    !data.ids.length ||
    data.ids.length > 100 ||
    !data.ids.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id))
  )
    throw new AppError(400, '请重新检查待清理的历史版本。');
  const removed = await env.DB.prepare(
    candidates +
      `
    DELETE FROM versions WHERE id IN (SELECT id FROM eligible)
    AND id IN (SELECT value FROM json_each(?)) RETURNING id`,
  )
    .bind(integer(data.keep, '保留版本数', 0, 5), JSON.stringify(data.ids))
    .all();
  return { removed: removed.results.length };
}
