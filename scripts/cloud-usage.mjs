import { execFileSync } from 'node:child_process';
import { unstable_readConfig } from 'wrangler';
import { readCloud } from '../shared/cloud-usage.ts';

const config = unstable_readConfig({ config: 'wrangler.selfhost.jsonc', env: 'production' });
const source = {
  account: config.account_id,
  script: config.name,
  database: config.d1_databases.find((x) => x.binding === 'DB').database_id,
  bucket: config.r2_buckets.find((x) => x.binding === 'FILES').bucket_name,
};
const cli = 'node_modules/wrangler/bin/wrangler.js';
const { token } = JSON.parse(
  execFileSync(process.execPath, [cli, 'auth', 'token', '--json'], { encoding: 'utf8' }),
);
const cloud = await readCloud(source, token);
console.log(cloud);
if (process.argv.includes('--save')) {
  const data = JSON.stringify({ source, cloud }).replaceAll("'", "''");
  execFileSync(
    process.execPath,
    [
      'scripts/cloudflare.mjs',
      'd1',
      'execute',
      'DB',
      '--remote',
      '--command',
      `UPDATE site SET cloud_usage='${data}' WHERE id=1`,
    ],
    { stdio: 'inherit' },
  );
}
