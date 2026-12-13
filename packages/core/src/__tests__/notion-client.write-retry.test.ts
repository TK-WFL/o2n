import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { committedResourceId, NotionApiError, NotionClient, REQUEST_BLOCKED_MESSAGE } from '../notion-client.js';
import { runMigration } from '../migrator.js';
import { createMockServer, jsonResponse, setupMigration } from './helpers/mock-notion.js';

function fetchSequence(responses: Array<() => Response>) {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    calls.push(init?.method ?? 'GET');
    return responses[Math.min(calls.length - 1, responses.length - 1)]!();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function client(fetchImpl: typeof fetch) {
  return new NotionClient({ token: 't', fetchImpl, retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 2 }, rateLimit: { concurrency: 5, interval: 10, intervalCap: 5 } });
}

describe('書き込みの 5xx は再送しない（Notion の Request limits）', () => {
  for (const status of [500, 502, 503, 504]) {
    it(`POST が ${status} を返したら再送せず、resume を案内する NotionApiError にする`, async () => {
      const { fetchImpl, calls } = fetchSequence([() => json({ code: 'gateway_timeout', message: 'timed out' }, status)]);
      const err = await client(fetchImpl).request({ method: 'POST', path: '/pages', body: {} }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotionApiError);
      expect((err as NotionApiError).status).toBe(status);
      expect((err as NotionApiError).message).toContain('再送していません');
      expect(calls).toHaveLength(1);
    });
  }

  it('PATCH（本文の追記）も 5xx では再送しない', async () => {
    const { fetchImpl, calls } = fetchSequence([() => json({ code: 'internal_server_error' }, 500)]);
    await expect(client(fetchImpl).request({ method: 'PATCH', path: '/pages/x/markdown', body: {} })).rejects.toBeInstanceOf(NotionApiError);
    expect(calls).toHaveLength(1);
  });

  it('GET と DELETE は 5xx でも再試行する', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const { fetchImpl, calls } = fetchSequence([() => json({ code: 'service_unavailable' }, 503), () => json({ ok: true })]);
      await expect(client(fetchImpl).request({ method, path: '/blocks/x' })).resolves.toEqual({ ok: true });
      expect(calls).toHaveLength(2);
    }
  });

  it('529 service_overload は書き込みでも Retry-After を待って再試行する', async () => {
    const { fetchImpl, calls } = fetchSequence([
      () => json({ code: 'service_overload' }, 529, { 'Retry-After': '0' }),
      () => json({ id: 'p' }),
    ]);
    await expect(client(fetchImpl).request({ method: 'POST', path: '/pages', body: {} })).resolves.toEqual({ id: 'p' });
    expect(calls).toHaveLength(2);
  });

  it('429 と 409 は書き込みでも再試行する', async () => {
    for (const status of [429, 409]) {
      const { fetchImpl, calls } = fetchSequence([() => json({ code: 'rate_limited' }, status, { 'Retry-After': '0' }), () => json({ id: 'p' })]);
      await expect(client(fetchImpl).request({ method: 'POST', path: '/pages', body: {} })).resolves.toEqual({ id: 'p' });
      expect(calls).toHaveLength(2);
    }
  });

  it('429 public_api_request_blocked は待っても解消しないので再試行しない', async () => {
    const body = { code: 'rate_limited', additional_data: { rate_limit_reason: 'public_api_request_blocked' } };
    const { fetchImpl, calls } = fetchSequence([() => json(body, 429, { 'Retry-After': '0' })]);
    const err = await client(fetchImpl).request({ method: 'GET', path: '/x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotionApiError);
    expect((err as NotionApiError).message).toBe(REQUEST_BLOCKED_MESSAGE);
    expect(calls).toHaveLength(1);
  });
});

describe('committedResourceId', () => {
  const committed = (id: unknown, status = 503) =>
    new NotionApiError(status, 'service_unavailable', 'x', { additional_data: { committed_resource_id: id, retry_guidance: ['Do not repeat the write.'] } });

  it('503 の additional_data.committed_resource_id を返す', () => {
    expect(committedResourceId(committed('1f2e3d4c-5b6a-7980-a1b2-c3d4e5f60718'))).toBe('1f2e3d4c-5b6a-7980-a1b2-c3d4e5f60718');
  });

  it('503 以外・ID が無い・ID として使えない値は undefined', () => {
    expect(committedResourceId(committed('abc', 500))).toBeUndefined();
    expect(committedResourceId(new NotionApiError(503, 'service_unavailable', 'x', {}))).toBeUndefined();
    expect(committedResourceId(committed('../users/me'))).toBeUndefined();
    expect(committedResourceId(committed(42))).toBeUndefined();
    expect(committedResourceId(new Error('x'))).toBeUndefined();
  });
});

describe('POST /pages が 503 でも作成済みなら、そのページを使う', () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-committed-')));
    await fs.mkdir(path.join(tmpDir, 'Folder'));
    await fs.writeFile(path.join(tmpDir, 'Folder', 'A.md'), '# A\n\n本文\n');
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('committed_resource_id のページを作成済みとして扱い、POST /pages を送り直さない', async () => {
    const mock = createMockServer();
    let created = 0;
    // ノート A のページ作成（タイトルが A の POST /pages）だけ、作成はするが応答は 503 にする。
    // A は見出し 1 で始まるので、本文なしで作ってから insert_content で入れる（#349）
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const res = await mock.fetchImpl(url, init);
      const isNoteCreate = (init?.method ?? 'GET') === 'POST' && new URL(String(url)).pathname === '/v1/pages' && String(init?.body ?? '').includes('"title":[{"text":{"content":"A"}}]');
      if (!isNoteCreate) return res;
      created += 1;
      const page = (await res.json()) as { id: string };
      return jsonResponse(
        {
          object: 'error',
          status: 503,
          code: 'service_unavailable',
          message: 'The change was saved, but the response could not be built in time.',
          additional_data: { committed_resource_id: page.id, retry_guidance: ['Do not repeat the write.'] },
        },
        503,
      );
    }) as typeof fetch;
    const { inventory, plan, api, state } = await setupMigration(tmpDir, fetchImpl);

    await runMigration({ vaultPath: tmpDir, plan, inventory, api, state, dryRun: false });

    expect(created).toBe(1);
    const note = state.getNote('Folder/A.md');
    expect(note?.status).not.toBe('failed');
    expect(note?.pageId).toBeTruthy();
    expect(note?.pageUrl).toContain(note!.pageId!.replace(/-/g, ''));
    expect(mock.calls.some((c) => c.method === 'GET' && c.path === `/pages/${note!.pageId}`)).toBe(true);
  });
});

describe('POST /databases が 503 でも作成済みなら、そのデータベースを使う', () => {
  it('committed_resource_id のデータベースを読み直して data source ID を返す', async () => {
    const { createDatabaseForFolder } = await import('../notion-db.js');
    const posts: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? 'GET';
      posts.push(`${method} ${u.pathname}`);
      if (method === 'POST' && u.pathname === '/v1/databases') {
        return jsonResponse({ code: 'service_unavailable', additional_data: { committed_resource_id: 'db-1' } }, 503);
      }
      if (method === 'GET' && u.pathname === '/v1/databases/db-1') return jsonResponse({ id: 'db-1', data_sources: [{ id: 'ds-1' }] });
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const { NotionApi } = await import('../notion-client.js');
    const api = new NotionApi(client(fetchImpl));
    await expect(createDatabaseForFolder(api, 'root-page', 'F', [])).resolves.toEqual({ databaseId: 'db-1', dataSourceId: 'ds-1' });
    expect(posts).toEqual(['POST /v1/databases', 'GET /v1/databases/db-1']);
  });
});
