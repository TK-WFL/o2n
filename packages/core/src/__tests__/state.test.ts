import { createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateIntegrityError, StateStore, loadStateForVerify, planHash, statePath } from '../state.js';
import { atomicWriteVaultStateFile } from '../local-state-io.js';

let tmpDir: string;

beforeEach(async () => {
  const createdRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-state-test-'));
  tmpDir = await fs.realpath(createdRoot);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('StateStore readOnly（dry-run用）', () => {
  it('readOnly:true では setNote/setFile/setFolder がディスクに書き込まない', async () => {
    const state = await StateStore.load(tmpDir, 'root-page', { readOnly: true });
    await state.setNote('Note.md', { status: 'done', pageId: 'dry-run-x', contentHash: 'sha256:abc' });
    await state.setFile('img.png', { status: 'attached', fileUploadId: 'dry-run-upload' });
    await state.setFolder('Folder', { status: 'created', kind: 'page', notionId: 'dry-run-page' });

    await expect(fs.readFile(statePath(tmpDir), 'utf-8')).rejects.toThrow();
    // メモリ上には反映されている（dry-run内での進捗表示・レポート生成には使える）
    expect(state.getNote('Note.md')?.status).toBe('done');
  });

  it('readOnly指定なし（デフォルトfalse）では通常どおりディスクに書き込む', async () => {
    const state = await StateStore.load(tmpDir, 'root-page');
    await state.setNote('Note.md', { status: 'done', pageId: 'page-123', contentHash: 'sha256:abc' });

    const raw = await fs.readFile(statePath(tmpDir), 'utf-8');
    const parsed = JSON.parse(raw);
    expect(parsed.notes['Note.md'].pageId).toBe('page-123');
  });

  it('dry-runで書いた内容は、後で readOnly:false で読み込んでも見えない', async () => {
    const dryState = await StateStore.load(tmpDir, 'root-page', { readOnly: true });
    await dryState.setNote('Note.md', { status: 'done', pageId: 'dry-run-x', contentHash: 'sha256:abc' });

    const realState = await StateStore.load(tmpDir, 'root-page');
    expect(realState.getNote('Note.md')).toBeUndefined();
  });
});

describe('StateStore integrity guard', () => {
  it('既存stateのparentPageIdが現在の計画と異なる場合は停止する', async () => {
    const state = await StateStore.load(tmpDir, 'root-page');
    await state.setNote('Note.md', { status: 'created', pageId: 'page-123', contentHash: 'sha256:abc' });

    await expect(StateStore.load(tmpDir, 'other-root')).rejects.toBeInstanceOf(StateIntegrityError);
  });

  it('署名済みstateのNotion IDが改ざんされた場合は停止する', async () => {
    const plan = { version: 1, vaultPath: tmpDir, parentPageId: 'root-page', folders: [], frontmatterMappings: {}, skipList: [] };
    const state = await StateStore.load(tmpDir, 'root-page', {
      planHash: planHash(plan),
      notionWorkspaceId: 'workspace-a',
      notionBotId: 'bot-a',
    });
    await state.setNote('Note.md', { status: 'created', pageId: 'page-123', contentHash: 'sha256:abc' });

    const parsed = JSON.parse(await fs.readFile(statePath(tmpDir), 'utf-8'));
    parsed.notes['Note.md'].pageId = 'attacker-page';
    await fs.writeFile(statePath(tmpDir), JSON.stringify(parsed, null, 2), 'utf-8');

    await expect(
      StateStore.load(tmpDir, 'root-page', {
        planHash: planHash(plan),
        notionWorkspaceId: 'workspace-a',
        notionBotId: 'bot-a',
      }),
    ).rejects.toBeInstanceOf(StateIntegrityError);
  });
});

describe('state.json の書き込みまとめ（#111）', () => {
  it('連続した setNote は書き込み回数がまとめられ、flush 後には全て反映されている', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-state-coalesce-')));
    try {
      const store = await StateStore.load(dir, 'root');
      const { promises: fsp } = await import('node:fs');
      const origWrite = fsp.writeFile;
      let writes = 0;
      const spy = vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
        if (String(args[0]).includes('state.json')) writes += 1;
        return origWrite.apply(fsp, args as Parameters<typeof origWrite>);
      });
      const pending: Promise<void>[] = [];
      for (let i = 0; i < 200; i += 1) pending.push(store.setNote(`n${i}.md`, { status: 'done', pageId: `p${i}` }));
      await Promise.all(pending);
      await store.flush();
      spy.mockRestore();
      expect(writes).toBeLessThan(200);
      const reloaded = await StateStore.load(dir, 'root');
      expect(Object.keys(reloaded.snapshot.notes)).toHaveLength(200);
      expect(reloaded.getNote('n199.md')?.pageId).toBe('p199');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('verify 用の state 読み込み（#251）', () => {
  let vault: string;
  let home: string;

  beforeEach(async () => {
    vault = path.join(tmpDir, 'vault');
    home = path.join(tmpDir, 'home');
    await fs.mkdir(vault);
    await fs.mkdir(home, { mode: 0o700 });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** この端末で移行した状態を作る（署名鍵と署名済みの state.json ができる） */
  async function migrateOnce(): Promise<void> {
    const store = await StateStore.load(vault, 'root-page');
    await store.setNote('Note.md', { status: 'done', pageId: 'page-123', pageUrl: 'https://www.notion.so/page-123' });
    await store.flush();
  }

  it('この端末で署名した state はそのまま読める', async () => {
    await migrateOnce();
    const { state, signatureChecked } = await loadStateForVerify(vault);
    expect(signatureChecked).toBe(true);
    expect(state.notes['Note.md']?.pageId).toBe('page-123');
  });

  it('キーをスキーマと違う順で書いた state も、読み直して署名が合う', async () => {
    const store = await StateStore.load(vault, 'root-page');
    // 実行中の更新では、スキーマの並びと違う順でキーが付くことがある
    await store.setNote('Note.md', {
      status: 'done',
      pageId: 'page-123',
      deferredLinks: [{ targetPath: 'B.md', text: '[[B]]', displayText: 'B' }],
      attachedPlaceholders: ['p-0'],
      error: undefined,
    });
    await store.flush();

    const { signatureChecked } = await loadStateForVerify(vault);
    expect(signatureChecked).toBe(true);
    const again = await StateStore.load(vault, 'root-page', { allowUnsignedState: false });
    expect(again.getNote('Note.md')?.attachedPlaceholders).toEqual(['p-0']);
  });

  it('旧バージョンがキー順のまま署名した state も読め、次の書き込みで正規形の署名になる', async () => {
    await migrateOnce();
    const key = (await fs.readFile(path.join(home, '.o2n', 'state-signing-key'), 'utf-8')).trim();
    const file = JSON.parse(await fs.readFile(statePath(vault), 'utf-8'));
    delete file.signature;
    file.notes['Note.md'] = { status: 'done', pageId: 'page-123', deferredLinks: [], attachedPlaceholders: ['p-0'] };
    const legacySignature = 'hmac-sha256:' + createHmac('sha256', key).update(JSON.stringify(file)).digest('hex');
    await atomicWriteVaultStateFile(vault, 'state.json', JSON.stringify({ ...file, signature: legacySignature }, null, 2));

    expect((await loadStateForVerify(vault)).signatureChecked).toBe(true);
    const store = await StateStore.load(vault, 'root-page', { allowUnsignedState: false });
    await store.setNote('Other.md', { status: 'done', pageId: 'page-456' });
    await store.flush();
    const rewritten = JSON.parse(await fs.readFile(statePath(vault), 'utf-8'));
    expect(rewritten.signature).not.toBe(legacySignature);
    expect((await loadStateForVerify(vault)).signatureChecked).toBe(true);
  });

  it('署名後に書き換えられた state は使わない', async () => {
    await migrateOnce();
    const parsed = JSON.parse(await fs.readFile(statePath(vault), 'utf-8'));
    parsed.notes['Note.md'].pageId = '../users/me';
    await fs.writeFile(statePath(vault), JSON.stringify(parsed), 'utf-8');
    await expect(loadStateForVerify(vault)).rejects.toBeInstanceOf(StateIntegrityError);
  });

  it('署名鍵がある端末では、署名の無い state（旧形式、署名欄を消したもの）は使わない', async () => {
    await migrateOnce();
    const signed = JSON.parse(await fs.readFile(statePath(vault), 'utf-8'));
    const { signature, ...unsigned } = signed;
    void signature;
    for (const crafted of [unsigned, { ...unsigned, version: 1 }, { version: 1, parentPageId: 'x', notes: {}, files: {} }]) {
      await fs.writeFile(statePath(vault), JSON.stringify(crafted), 'utf-8');
      await expect(loadStateForVerify(vault)).rejects.toBeInstanceOf(StateIntegrityError);
    }
  });

  it('署名鍵が無い端末では、スキーマだけ確かめて signatureChecked: false を返す。鍵は作らない', async () => {
    const crafted = { version: 2, parentPageId: 'root-page', notes: { 'a.md': { status: 'done', pageId: 'p1' } }, files: {}, folders: {} };
    await atomicWriteVaultStateFile(vault, 'state.json', JSON.stringify(crafted));
    const { state, signatureChecked } = await loadStateForVerify(vault);
    expect(signatureChecked).toBe(false);
    expect(state.notes['a.md']?.pageId).toBe('p1');
    await expect(fs.access(path.join(home, '.o2n', 'state-signing-key'))).rejects.toThrow();
  });

  it('スキーマに合わない state、JSON として読めない state は使わない', async () => {
    for (const raw of [
      JSON.stringify({ version: 2, parentPageId: 'root-page', notes: { 'a.md': { status: 'done', pageId: 42 } }, files: {} }),
      JSON.stringify({ version: 2, parentPageId: 'root-page', notes: [], files: {} }),
      '{"version": 2,',
    ]) {
      await atomicWriteVaultStateFile(vault, 'state.json', raw);
      await expect(loadStateForVerify(vault)).rejects.toBeInstanceOf(StateIntegrityError);
    }
  });

  it('state.json が無いときは ENOENT のまま', async () => {
    await expect(loadStateForVerify(vault)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
