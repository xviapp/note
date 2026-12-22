import { expect, it, vi, afterEach } from 'vitest';
import { readCloud } from '../shared/cloud-usage';
const source = { account: 'a', database: 'db', bucket: 'r2', script: 'app' };
afterEach(() => {
  vi.unstubAllGlobals();
});

it('limits analytics to the selected resources and returns only aggregate counters', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              worker: [{ sum: { requests: 123 }, quantiles: { cpuTimeP50: 1234 } }],
              db: [{ sum: { rowsRead: 99, rowsWritten: 8 } }],
              ops: [{ sum: { requests: 14 } }],
              storage: [{ max: { payloadSize: 100, metadataSize: 8 } }],
            },
          ],
        },
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const result = await readCloud(source, 'test-only');
  expect(result).toEqual({
    at: expect.any(Number),
    requests: 123,
    cpuP50: 1234,
    rowsRead: 99,
    rowsWritten: 8,
    operations: 14,
    storage: 108,
  });
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).variables).toMatchObject(source);
});
it('rejects partial analytics responses instead of replacing the last snapshot', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ errors: [{ message: 'denied' }] }));
  await expect(readCloud(source, 'test-only')).rejects.toThrow('denied');
});
