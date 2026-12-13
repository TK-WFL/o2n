import { afterEach, describe, expect, it } from 'vitest';
import { startLocalCallbackServer } from './login.js';

let closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

async function start(state: string, timeoutMs?: number) {
  const server = await startLocalCallbackServer(state, timeoutMs);
  closers.push(server.close);
  return server;
}

describe('ブラウザログインのコールバック待ち受け', () => {
  it('state の合わないリクエストは 400 にするだけで、待機を続ける', async () => {
    const server = await start('expected-state');
    let settled = false;
    void server.waitForCallback.then(() => { settled = true; }, () => { settled = true; });

    const stray = await fetch(`http://127.0.0.1:${server.port}/callback?state=someone-else&handoff=x`);
    expect(stray.status).toBe(400);
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    const real = await fetch(`http://127.0.0.1:${server.port}/callback?state=expected-state&handoff=the-code&workspaceName=WS`);
    expect(real.status).toBe(200);
    await expect(server.waitForCallback).resolves.toEqual({ handoffCode: 'the-code', workspaceName: 'WS' });
  });

  it('正しい state でエラーが返ってきたときは失敗にする', async () => {
    const server = await start('expected-state');
    const res = await fetch(`http://127.0.0.1:${server.port}/callback?state=expected-state&error=access_denied`);
    expect(res.status).toBe(400);
    await expect(server.waitForCallback).rejects.toThrow('access_denied');
  });

  it('誰も await していない間にタイムアウトしても、未処理の Promise 拒否にならない', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const server = await start('expected-state', 5);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
      await expect(server.waitForCallback).rejects.toThrow('timed out');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
