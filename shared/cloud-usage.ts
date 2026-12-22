export interface CloudSource {
  account: string;
  script: string;
  database: string;
  bucket: string;
}
export interface CloudUsage {
  at: number;
  requests: number;
  cpuP50: number | null;
  rowsRead: number;
  rowsWritten: number;
  operations: number;
  storage: number | null;
}
export interface Usage {
  cloud: CloudUsage | null;
  input: number;
  output: number;
  sharedBytes: number;
}

// Query one script, database and bucket. Only aggregate numbers go to the UI.
export async function readCloud(source: CloudSource, token: string): Promise<CloudUsage> {
  const at = Date.now();
  const day = new Date(at).toISOString().slice(0, 10);
  const query = `query Usage($account:string!, $script:string!, $database:string!, $bucket:string!, $start:Time!, $day:Date!, $since:Time!) {
    viewer { accounts(filter:{accountTag:$account}) {
      worker:workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,scriptName:$script}) {
        sum { requests } quantiles { cpuTimeP50 }
      }
      db:d1AnalyticsAdaptiveGroups(limit:1,filter:{date_geq:$day,databaseId:$database}) {
        sum { rowsRead rowsWritten }
      }
      ops:r2OperationsAdaptiveGroups(limit:1,filter:{datetime_geq:$start,bucketName:$bucket}) { sum { requests } }
      storage:r2StorageAdaptiveGroups(limit:1,orderBy:[datetime_DESC],filter:{datetime_geq:$since,bucketName:$bucket}) {
        max { payloadSize metadataSize } dimensions { datetime }
      }
    }}
  }`;
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      query,
      variables: {
        ...source,
        start: day + 'T00:00:00Z',
        day,
        since: new Date(at - 86400000).toISOString(),
      },
    }),
  });
  const result = (await response.json()) as {
    errors?: { message: string }[];
    data?: {
      viewer: {
        accounts: {
          worker: { sum: { requests: number }; quantiles: { cpuTimeP50: number } }[];
          db: { sum: { rowsRead: number; rowsWritten: number } }[];
          ops: { sum: { requests: number } }[];
          storage: { max: { payloadSize: number; metadataSize: number } }[];
        }[];
      };
    };
  };
  const account = result.data?.viewer?.accounts?.[0];
  if (!response.ok || result.errors?.length || !account)
    throw new Error('Cloudflare 分析查询失败。' + (result.errors?.[0]?.message ?? ''));
  const storage = account.storage[0]?.max;
  return {
    at,
    requests: account.worker[0]?.sum.requests ?? 0,
    cpuP50: account.worker[0]?.quantiles.cpuTimeP50 ?? null,
    rowsRead: account.db[0]?.sum.rowsRead ?? 0,
    rowsWritten: account.db[0]?.sum.rowsWritten ?? 0,
    operations: account.ops[0]?.sum.requests ?? 0,
    storage: storage ? storage.payloadSize + storage.metadataSize : null,
  };
}
