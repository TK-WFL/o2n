#!/usr/bin/env node
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  scanVault,
  runMigration,
  NotionClient,
  NotionApi,
  StateStore,
  StateIntegrityError,
  loadStateForVerify,
  writeReport,
  reportFileName,
  buildReport,
  readVaultStateFile,
  isEntryReplacedError,
  assertObsidianVault,
  NotAnObsidianVaultError,
  VaultNotAllowedError,
  parseStateFile,
  planHash,
  type StateFile,
  blockLimitWarning,
  estimateBlockCount,
  wasAborted,
  rateLimitFromEnv,
  deepVerifyNotes,
  summarizeState,
  noteConcurrencyFromEnv,
  McpSettingsError,
  resolveMcpAccess,
  type McpAccess,
} from '@tk_wfl/o2n-core';
import { loadOrCreatePlan, savePlan } from './plan-store.js';
import { MISSING_TOKEN_MESSAGE, notionTokenFor } from './token.js';
import { cancelJob, getJob, loadJob, MAX_CONCURRENT_JOBS, registerController, releaseController, releaseStart, reserveStart, runningJobCount, setJob } from './jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf-8')) as { version: string };
const server = new McpServer({ name: 'o2n-mcp-server', version: pkg.version });

function text(content: string) {
  return { content: [{ type: 'text' as const, text: content }] };
}

/** 失敗・拒否の応答。isError を付けてエージェントが成功と区別できるようにする（#117） */
function errorText(content: string) {
  return { content: [{ type: 'text' as const, text: content }], isError: true as const };
}

interface PreparedMigration {
  requestId: string;
  vaultPath: string;
  parentPageId: string;
  planHash: string;
  noteCount: number;
  attachmentCount: number;
  dryRun: boolean;
  createdAt: number;
}

const PREPARE_TTL_MS = 10 * 60 * 1000;
const preparedMigrations = new Map<string, PreparedMigration>();

const CLI = 'npx @tk_wfl/o2n-cli';
const WRITE_DISABLED_HINT =
  `設定するには次のどれかを使ってください。\n` +
  `- Claude のプラグイン（Claude Code）: 設定「Allow writing to Notion」をオンにし、「Confirmation phrase」を設定\n` +
  `- Cowork やその他: ターミナルで \`${CLI} mcp write on\` を実行\n` +
  `- MCP 設定の環境変数: O2N_ENABLE_MCP_WRITE=1 と O2N_MCP_WRITE_TOKEN`;

/** 許可 vault・書き込み許可・確認フレーズ。環境変数か ~/.o2n/mcp-settings.json から毎回読む（#170） */
async function access(): Promise<McpAccess> {
  return resolveMcpAccess();
}

function writeTokenMatches(current: McpAccess, token: string | undefined): boolean {
  return current.writeToken !== null && token !== undefined && token === current.writeToken;
}

/** vaultPathが実際にObsidian vaultらしいディレクトリでなければエラーを返す（任意パスアクセス対策） */
async function guardVaultPath(vaultPath: string): Promise<{ error: ReturnType<typeof errorText> } | { error: null; vaultPath: string }> {
  try {
    const roots = (await access()).allowedVaults;
    if (!roots) {
      return {
        error: errorText(
          '許可された vault が無いため、MCP からの vault アクセスを拒否しました。次のどれかで vault を許可してください。\n' +
            '- Claude のプラグイン（Claude Code）: 設定「Allowed vault paths」に vault の絶対パスを入れる\n' +
            `- Cowork やその他: ターミナルで \`${CLI} mcp allow <vaultのパス>\` を実行\n` +
            '- MCP 設定の環境変数: O2N_ALLOWED_VAULTS に実パスをカンマ区切りで設定',
        ),
      };
    }
    const resolved = await assertObsidianVault(vaultPath, { allowedVaultRoots: roots });
    return { error: null, vaultPath: resolved };
  } catch (err) {
    if (err instanceof NotAnObsidianVaultError || err instanceof VaultNotAllowedError || err instanceof McpSettingsError) {
      return { error: errorText(err.message) };
    }
    throw err;
  }
}

server.tool(
  'scan_vault',
  'Obsidian vaultを走査してインベントリ要約を返す。副作用なし（読み取りのみ）。',
  { vaultPath: z.string().describe('Obsidian vaultの絶対パス') },
  async ({ vaultPath }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    const inventory = await scanVault(guard.vaultPath);
    const summary = {
      vaultPath: inventory.vaultPath,
      noteCount: inventory.notes.length,
      attachmentCount: inventory.attachments.length,
      wikiLinkCount: inventory.wikiLinks.length,
      skippedCount: inventory.skipped.length,
      warningCount: inventory.warnings.length,
      estimatedBlocks: estimateBlockCount(inventory),
      blockLimitWarning: blockLimitWarning(estimateBlockCount(inventory)),
      folders: Object.fromEntries(Object.entries(inventory.folderTree).map(([k, v]) => [k || '(root)', v.length])),
      frontmatterKeyStats: inventory.frontmatterKeyStats,
    };
    return text(JSON.stringify(summary, null, 2));
  },
);

server.tool(
  'get_plan',
  '現在の移行計画を返す。存在しなければ自動提案から新規生成する。副作用: 計画ファイルが未作成の場合は作成する。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    parentPageId: z.string().optional().describe('移行先のNotion親ページID（未指定なら既存計画の値を使う）'),
  },
  async ({ vaultPath, parentPageId }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    const plan = await loadOrCreatePlan(guard.vaultPath, parentPageId);
    return text(JSON.stringify(plan, null, 2));
  },
);

const folderPlanSchema = z.object({
  folderPath: z.string(),
  mode: z.enum(['page_tree', 'database']),
  suggestionReason: z.string().optional(),
});

server.tool(
  'update_plan',
  '移行計画を部分更新する（folders・parentPageId・skipListなど）。書き込み許可（O2N_ENABLE_MCP_WRITE か `o2n mcp write on`）と確認フレーズが必要。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    patch: z
      .object({
        parentPageId: z.string().optional(),
        folders: z.array(folderPlanSchema).optional(),
        skipList: z.array(z.string()).optional(),
        embedMode: z.enum(['link', 'inline']).optional().describe('ノート埋め込み ![[Note]] の扱い。link=リンクに降格（既定）、inline=本文をその場に展開'),
        linkStyle: z.enum(['mention', 'link']).optional().describe('ノート間リンクの形式。mention=ページメンション（既定、バックリンクに現れる）、link=URL リンク'),
        inlineFields: z.boolean().optional().describe('データベースモードで Dataview のインラインフィールド（key:: value）をプロパティにするか（既定 true）'),
        confirmationToken: z.string().optional(),
      })
      .describe('計画への部分更新'),
  },
  async ({ vaultPath, patch }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    const current = await access();
    if (!current.writeEnabled) return errorText(`MCPからの計画更新は無効です。${WRITE_DISABLED_HINT}`);
    if (!writeTokenMatches(current, patch.confirmationToken)) return errorText('confirmationToken が一致しないため、計画更新を拒否しました。');
    const plan = await loadOrCreatePlan(guard.vaultPath);
    if (patch.parentPageId) plan.parentPageId = patch.parentPageId;
    if (patch.folders) plan.folders = patch.folders;
    if (patch.skipList) plan.skipList = patch.skipList;
    if (patch.embedMode) plan.embedMode = patch.embedMode;
    if (patch.linkStyle) plan.linkStyle = patch.linkStyle;
    if (patch.inlineFields !== undefined) plan.inlineFields = patch.inlineFields;
    await savePlan(guard.vaultPath, plan);
    return text(JSON.stringify(plan, null, 2));
  },
);

server.tool(
  'prepare_migration',
  '移行内容を固定し、commit_migrationで使用するrequestIdを返す。ここではNotionへの書き込みを開始しない。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    parentPageId: z.string().describe('移行先のNotion親ページID'),
    dryRun: z.boolean().default(true).describe('trueの場合、書き込みAPIを呼ばずシミュレーションのみ行う'),
  },
  async ({ vaultPath, parentPageId, dryRun }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    const resolved = guard.vaultPath;
    if (!dryRun && !(await access()).writeEnabled) {
      return errorText(`MCPからの本実行は無効です。${WRITE_DISABLED_HINT}`);
    }

    const inventory = await scanVault(resolved);
    const plan = await loadOrCreatePlan(resolved, parentPageId);
    const request: PreparedMigration = {
      requestId: crypto.randomUUID(),
      vaultPath: resolved,
      parentPageId: plan.parentPageId,
      planHash: planHash(plan),
      noteCount: inventory.notes.length,
      attachmentCount: inventory.attachments.length,
      dryRun,
      createdAt: Date.now(),
    };
    preparedMigrations.set(request.requestId, request);

    return text(
      JSON.stringify(
        {
          requestId: request.requestId,
          vaultPath: request.vaultPath,
          parentPageId: request.parentPageId,
          dryRun: request.dryRun,
          noteCount: request.noteCount,
          attachmentCount: request.attachmentCount,
          estimatedBlocks: estimateBlockCount(inventory),
          blockLimitWarning: blockLimitWarning(estimateBlockCount(inventory)),
          planHash: request.planHash,
          commitInstructions: dryRun
            ? 'commit_migration に requestId を渡すとdry-runを開始します。'
            : '本実行には書き込み許可と、設定した確認フレーズに一致する confirmationToken が必要です。',
        },
        null,
        2,
      ),
    );
  },
);

async function startMigrationJob(resolved: string, parentPageId: string, dryRun: boolean): Promise<string> {
  const existing = getJob(resolved);
  if (existing?.status === 'running') {
    return `既に移行が実行中です（進捗 ${existing.done}/${existing.total}）。migration_status で確認してください。`;
  }
  if (runningJobCount() >= MAX_CONCURRENT_JOBS) {
    return `同時に実行できる移行は ${MAX_CONCURRENT_JOBS} 件までです。他の vault の移行が終わるまで待ってください。`;
  }
  // 走査と計画の読み込みを待つ間に同じ vault への開始要求が届いても二重に始めないよう、await の前に押さえる
  if (!reserveStart(resolved)) {
    return '既に移行の開始処理中です。migration_status で確認してください。';
  }
  let inventory: Awaited<ReturnType<typeof scanVault>>;
  let plan: Awaited<ReturnType<typeof loadOrCreatePlan>>;
  try {
    inventory = await scanVault(resolved);
    plan = await loadOrCreatePlan(resolved, parentPageId);
    // 本実行の state.json はこの parentPageId に結び付く。plan.json が別の値のままだと、parentPageId を
    // 受け取らない resume_migration / `o2n resume` が state と食い違って再開できないので書き戻す（dry-run は上書きしない）
    if (!dryRun && (await loadOrCreatePlan(resolved)).parentPageId !== plan.parentPageId) {
      await savePlan(resolved, plan);
    }
  } catch (err) {
    releaseStart(resolved);
    throw err;
  }
  const estimateSeconds = Math.ceil((inventory.notes.length + inventory.attachments.length) * 3 * 0.4);
  const controller = registerController(resolved);

    setJob(resolved, { status: 'running', done: 0, total: inventory.notes.length, currentPath: '', startedAt: Date.now() });
    releaseStart(resolved);

    void (async () => {
      try {
        const token = await notionTokenFor(dryRun);
        if (!token) throw new Error(MISSING_TOKEN_MESSAGE);
        const client = new NotionClient({ token, dryRun, rateLimit: rateLimitFromEnv() });
        const api = new NotionApi(client);
        const me = dryRun ? undefined : await api.getMe();
        const state = await StateStore.load(resolved, plan.parentPageId, {
          readOnly: dryRun,
          planHash: planHash(plan),
          notionWorkspaceId: dryRun ? undefined : (me?.bot?.workspace_name ?? 'unknown-workspace'),
          notionBotId: dryRun ? undefined : (me?.id ?? 'unknown-bot'),
          allowUnsignedState: false,
        });
        const startedAt = Date.now();
        const before = Object.fromEntries(Object.entries(state.snapshot.notes).map(([p, n]) => [p, { status: n.status, contentHash: n.contentHash }]));
        const entries = await runMigration({
          vaultPath: resolved,
          plan,
          inventory,
          api,
          state,
          dryRun,
          concurrency: noteConcurrencyFromEnv(),
          onProgress: (done, total, currentPath) => {
            setJob(resolved, { status: 'running', done, total, currentPath, startedAt: getJob(resolved)?.startedAt ?? Date.now() });
          },
          signal: controller.signal,
        });
        const report = buildReport(state.snapshot, entries, { startedAt, finishedAt: Date.now(), apiCalls: api.callCount, dryRun, before });
        await writeReport(resolved, report, state.snapshot, dryRun);
        if (wasAborted(entries)) {
          setJob(resolved, {
            status: controller.signal.aborted ? 'cancelled' : 'error',
            done: getJob(resolved)?.done ?? 0,
            total: inventory.notes.length,
            currentPath: '',
            error: entries.find((e) => e.category === 'aborted')?.message ?? '移行を中断しました',
            startedAt: getJob(resolved)?.startedAt ?? Date.now(),
            finishedAt: Date.now(),
          });
          return;
        }
        // 中断されなくても、ページ作成に失敗したノート（failed）や、リンク解決に失敗して created のまま残った
        // ノート・フォルダを作れず未着手のまま残ったノート（未完了）があり得る。done だけでは全件成功と
        // 区別できないので件数と再開方法を添える。dry-run は実際には何も作らないので付けない
        const failedCount = Object.values(state.snapshot.notes).filter((n) => n.status === 'failed').length;
        const summary = summarizeState(state.snapshot, inventory);
        const incompleteCount = dryRun ? 0 : summary.incomplete.length + summary.untracked.length;
        const leftover =
          !dryRun && failedCount + incompleteCount > 0
            ? {
                failed: failedCount,
                incomplete: incompleteCount,
                warning: `移行は最後まで進みましたが、失敗 ${failedCount}件・未完了（リンクの解決などが終わっていない、または未着手）${incompleteCount}件が残っています。get_report で内容を確認し、resume_migration で続きから再開してください。`,
              }
            : {};
        setJob(resolved, {
          status: 'done',
          ...leftover,
          done: inventory.notes.length,
          total: inventory.notes.length,
          currentPath: '',
          startedAt: getJob(resolved)?.startedAt ?? Date.now(),
          finishedAt: Date.now(),
        });
      } catch (err) {
        setJob(resolved, {
          status: 'error',
          done: getJob(resolved)?.done ?? 0,
          total: inventory.notes.length,
          currentPath: '',
          error: String(err),
          startedAt: getJob(resolved)?.startedAt ?? Date.now(),
          finishedAt: Date.now(),
        });
      } finally {
        releaseController(resolved, controller);
      }
    })();

  return (
    `移行を開始しました（${dryRun ? 'dry-run' : '本実行'}）。対象: ${inventory.notes.length}ノート・${inventory.attachments.length}添付。` +
    `推定所要時間: 約${Math.ceil(estimateSeconds / 60)}分。migration_status で進捗を確認してください。`
  );
}

server.tool(
  'commit_migration',
  'prepare_migrationで固定した内容を実行する。dry-run以外は設定した確認フレーズと一致するconfirmationTokenが必須。',
  {
    requestId: z.string().describe('prepare_migrationが返したrequestId'),
    confirmationToken: z.string().optional().describe('本実行時に、設定した確認フレーズ（O2N_MCP_WRITE_TOKEN か `o2n mcp write on`）と一致している必要がある確認トークン'),
  },
  async ({ requestId, confirmationToken }) => {
    const prepared = preparedMigrations.get(requestId);
    if (!prepared) return errorText('requestId が見つかりません。prepare_migration をやり直してください。');
    // requestId は1回限り。同じ requestId が同時に届いても二重に実行しないよう、最初の await より前に消す
    preparedMigrations.delete(requestId);
    if (Date.now() - prepared.createdAt > PREPARE_TTL_MS) {
      return errorText('requestId の有効期限が切れました。prepare_migration をやり直してください。');
    }
    if (!prepared.dryRun) {
      const current = await access();
      // 許可や確認フレーズの不備で断った場合は、直してから同じ requestId でやり直せるよう戻す
      if (!current.writeEnabled) {
        preparedMigrations.set(requestId, prepared);
        return errorText(`MCPからの本実行は無効です。${WRITE_DISABLED_HINT}`);
      }
      if (!writeTokenMatches(current, confirmationToken)) {
        preparedMigrations.set(requestId, prepared);
        return errorText('confirmationToken が一致しないため、本実行を拒否しました。');
      }
    }
    const inventory = await scanVault(prepared.vaultPath);
    const plan = await loadOrCreatePlan(prepared.vaultPath, prepared.parentPageId);
    if (planHash(plan) !== prepared.planHash || inventory.notes.length !== prepared.noteCount || inventory.attachments.length !== prepared.attachmentCount) {
      return errorText('prepare_migration後に計画またはvault内容が変わったため、実行を拒否しました。prepare_migrationをやり直してください。');
    }
    return text(await startMigrationJob(prepared.vaultPath, prepared.parentPageId, prepared.dryRun));
  },
);

server.tool(
  'start_migration',
  '廃止済み。安全な2段階フローの prepare_migration → commit_migration を使用してください。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    parentPageId: z.string().describe('移行先のNotion親ページID'),
    dryRun: z.boolean().default(true).describe('互換性のための引数。実行はされません。'),
  },
  async () => {
    return errorText('start_migration は安全上の理由で無効化されました。prepare_migration で内容を固定し、commit_migration で実行してください。');
  },
);

server.tool(
  'resume_migration',
  '中断・失敗した移行を、vault 内の既存の計画（.o2n/plan.json）と state から続きから再開する。dry-run 以外は commit_migration と同じく書き込み許可と confirmationToken が必須。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    dryRun: z.boolean().default(false).describe('trueの場合、書き込みAPIを呼ばずシミュレーションのみ行う'),
    confirmationToken: z.string().optional().describe('本実行時に、設定した確認フレーズ（O2N_MCP_WRITE_TOKEN か `o2n mcp write on`）と一致している必要がある確認トークン'),
  },
  async ({ vaultPath, dryRun, confirmationToken }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    if (!dryRun) {
      const current = await access();
      if (!current.writeEnabled) return errorText(`MCPからの本実行は無効です。${WRITE_DISABLED_HINT}`);
      if (!writeTokenMatches(current, confirmationToken)) return errorText('confirmationToken が一致しないため、再開を拒否しました。');
    }
    let plan;
    try {
      plan = await loadOrCreatePlan(guard.vaultPath);
    } catch (err) {
      return errorText(`計画（.o2n/plan.json）が読めません。先に get_plan / prepare_migration を実行してください: ${String(err)}`);
    }
    return text(await startMigrationJob(guard.vaultPath, plan.parentPageId, dryRun));
  },
);

server.tool(
  'cancel_migration',
  '実行中の移行をノート境界で中断する。処理済みのページはそのまま残り、resume_migration で続きから再開できる。',
  { vaultPath: z.string().describe('Obsidian vaultの絶対パス') },
  async ({ vaultPath }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    if (!cancelJob(guard.vaultPath)) return errorText('実行中の移行がありません。');
    return text('中断を要求しました。現在のノートの処理が終わり次第止まります。migration_status で確認してください。');
  },
);

/** migration_status が、実行中ジョブの書き換えと重なった state.json を読み直す回数 */
const STATUS_READ_RETRIES = 2;

server.tool(
  'migration_status',
  '進行中/完了した移行の進捗（done / failed / pending件数、現在のパス）を返す。job.status が done でも job.warning があれば、失敗または未完了のノートが残っている。',
  { vaultPath: z.string().describe('Obsidian vaultの絶対パス') },
  async ({ vaultPath }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    const resolved = guard.vaultPath;
    const job = await loadJob(resolved);
    let stateSummary: Record<string, number> | undefined = {};
    // 実行中のジョブは state.json を rename で置き換え続ける。読み取りがそれと重なると「読み取り中に置き換えられた」
    // として拒否されるが、書き手はこのサーバー自身なので、実行中に限って少し待って読み直す。
    // それでも読めなければ件数を省き、進捗だけ返す（実行中でなければ今までどおりエラーにする）
    for (let attempt = 0; ; attempt += 1) {
      try {
        const raw = await readVaultStateFile(resolved, 'state.json');
        const state: StateFile = parseStateFile(JSON.parse(raw));
        stateSummary = Object.values(state.notes).reduce<Record<string, number>>((acc, n) => {
          acc[n.status] = (acc[n.status] ?? 0) + 1;
          return acc;
        }, {});
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        if (job?.status !== 'running' || !isEntryReplacedError(error)) throw error;
        if (attempt >= STATUS_READ_RETRIES) {
          stateSummary = undefined;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    return text(JSON.stringify({ job: job ?? { status: 'not_started' }, ...(stateSummary ? { noteStatusCounts: stateSummary } : {}) }, null, 2));
  },
);

server.tool(
  'verify_migration',
  '移行後検証。state.json と vault を突き合わせ、deep=true なら Notion の実ページも取得して照合する（読み取りのみ。Notion 側は変更しない）。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    deep: z.boolean().optional().describe('true なら done ノートの実ページを1ノート1リクエストで取得し、存在・プレースホルダー残り・添付数を照合する'),
  },
  async ({ vaultPath, deep }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    // state.json は vault の中にあるので、スキーマと（署名鍵があれば）署名を確かめてから使う（#251）
    let state: StateFile;
    let signatureChecked: boolean;
    try {
      ({ state, signatureChecked } = await loadStateForVerify(guard.vaultPath));
    } catch (error) {
      if (error instanceof StateIntegrityError) return errorText(error.message);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return errorText('state.json がありません。先に移行を実行してください。');
    }
    const inventory = await scanVault(guard.vaultPath);
    const summary = { ...summarizeState(state, inventory), stateSignatureChecked: signatureChecked };
    if (!deep) return text(JSON.stringify(summary, null, 2));

    const token = await notionTokenFor(false);
    if (!token) return errorText(MISSING_TOKEN_MESSAGE);
    const api = new NotionApi(new NotionClient({ token, dryRun: false, rateLimit: rateLimitFromEnv() }));
    const result = await deepVerifyNotes(api, state, { orphaned: summary.orphaned });
    return text(JSON.stringify({ ...summary, deep: result }, null, 2));
  },
);

server.tool(
  'get_report',
  'レポート（.o2n/report.md）の内容を返す。dryRun が true なら dry-run のレポート（.o2n/report.dry-run.md）を返す。',
  {
    vaultPath: z.string().describe('Obsidian vaultの絶対パス'),
    dryRun: z.boolean().default(false).describe('trueの場合、dry-run のレポートを返す'),
  },
  async ({ vaultPath, dryRun }) => {
    const guard = await guardVaultPath(vaultPath);
    if (guard.error) return guard.error;
    try {
      const content = await readVaultStateFile(guard.vaultPath, reportFileName(dryRun));
      return text(content);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return errorText('レポートがまだ生成されていません。commit_migration の完了後（migration_status が done）に再度お試しください。');
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
