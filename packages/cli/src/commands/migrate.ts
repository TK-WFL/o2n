import path from 'node:path';
import {
  atomicWriteVaultStateFile,
  scanVault,
  runMigration,
  wasAborted,
  summarizeState,
  NotionClient,
  NotionApi,
  StateStore,
  writeReport,
  buildReport,
  parseMigrationPlan,
  planHash,
  readRegularFileNoFollow,
  readVaultStateFile,
  type MigrationPlan,
  type ReportEntry,
  rateLimitFromEnv,
  reportPath,
  noteConcurrencyFromEnv,
} from '@tk_wfl/o2n-core';
import { getToken } from '../token.js';
import { safeLine, safeText } from '../terminal.js';

export interface MigrateCommandOptions {
  /** 省略時は <vaultPath>/.o2n/plan.json */
  plan?: string;
  quiet?: boolean;
  parent?: string;
  dryRun?: boolean;
  verbose?: boolean;
}

/**
 * 進捗表示（#116）: TTY なら同じ行を \\r で上書き、パイプ/ログなら 10% ごとに1行出す。
 * --quiet では何も出さない
 */
export function progressPrinter(quiet: boolean): (done: number, total: number, notePath: string) => void {
  if (quiet) return () => undefined;
  if (process.stdout.isTTY) {
    return (done, total, notePath) => process.stdout.write(`\r進捗: ${done}/${total} (${safeLine(notePath)})${' '.repeat(20)}`);
  }
  let lastBucket = -1;
  return (done, total) => {
    const bucket = total === 0 ? 10 : Math.floor((done * 10) / total);
    if (bucket !== lastBucket || done === total) {
      lastBucket = bucket;
      console.log(`進捗: ${done}/${total}`);
    }
  };
}

/** exit code: 0=全件成功, 1=一部failedまたは未完了, 2=致命的エラー */
export async function migrateCommand(vaultPath: string, opts: MigrateCommandOptions): Promise<number> {
  const dryRun = opts.dryRun ?? false;
  const planOption = opts.plan ?? path.join(vaultPath, '.o2n', 'plan.json');
  let plan: MigrationPlan;
  try {
    const vaultPlanPath = path.resolve(vaultPath, '.o2n', 'plan.json');
    const raw = path.resolve(planOption) === vaultPlanPath
      ? await readVaultStateFile(vaultPath, 'plan.json')
      : await readRegularFileNoFollow(planOption);
    plan = parseMigrationPlan(JSON.parse(raw));
  } catch (err) {
    const hint = opts.plan ? '' : '\n先に `o2n plan <vaultPath> --parent <NotionページID>` で計画を作成してください。';
    console.error(`計画ファイルの読み込みに失敗しました: ${safeLine(planOption)}\n${safeText(String(err))}${hint}`);
    return 2;
  }
  if (opts.parent) plan.parentPageId = opts.parent;

  // resumeで使えるよう vault内にも計画を保存する（dry-run は前回の本番計画を上書きしない、#110）
  if (!dryRun) {
    await atomicWriteVaultStateFile(vaultPath, 'plan.json', JSON.stringify(plan, null, 2));
  }

  const token = await getToken(dryRun);
  const inventory = await scanVault(vaultPath);
  const client = new NotionClient({ token, dryRun, rateLimit: rateLimitFromEnv() });
  const api = new NotionApi(client);
  const me = dryRun ? undefined : await api.getMe();
  const state = await StateStore.load(vaultPath, plan.parentPageId, {
    readOnly: dryRun,
    planHash: planHash(plan),
    notionWorkspaceId: dryRun ? undefined : (me?.bot?.workspace_name ?? 'unknown-workspace'),
    notionBotId: dryRun ? undefined : (me?.id ?? 'unknown-bot'),
    allowUnsignedState: false,
  });

  console.log(dryRun ? '[dry-run] 移行を開始します（書き込みAPIは呼ばれません）' : '移行を開始します');
  const total = inventory.notes.length;

  const startedAt = Date.now();
  const before = Object.fromEntries(Object.entries(state.snapshot.notes).map(([p, n]) => [p, { status: n.status, contentHash: n.contentHash }]));
  const entries: ReportEntry[] = await runMigration({
    vaultPath,
    plan,
    inventory,
    api,
    state,
    dryRun,
    concurrency: noteConcurrencyFromEnv(),
    onProgress: progressPrinter(opts.quiet ?? false),
  });
  if (!opts.quiet && process.stdout.isTTY) process.stdout.write('\n');
  void total;

  const report = buildReport(state.snapshot, entries, { startedAt, finishedAt: Date.now(), apiCalls: api.callCount, dryRun, before });
  await writeReport(vaultPath, report, state.snapshot, dryRun);

  const failedCount = Object.values(state.snapshot.notes).filter((n) => n.status === 'failed').length;
  // リンク解決に失敗したノートは failed にならず created のまま残り、フォルダを作れなかったノートは
  // state に記録されないまま残るので、失敗とは別に「未完了」として数える。
  // dry-run は実際には何も作らないので数えない
  const leftover = summarizeState(state.snapshot, inventory);
  const incompleteCount = dryRun ? 0 : leftover.incomplete.length + leftover.untracked.length;
  console.log(`\n成功: ${report.successCount}件 / 失敗: ${failedCount}件${incompleteCount > 0 ? ` / 未完了: ${incompleteCount}件` : ''}`);
  console.log(`レポート: ${safeLine(reportPath(vaultPath, dryRun))}`);
  if (incompleteCount > 0) {
    console.error(`\n⚠ 移行が終わっていないノートが${incompleteCount}件あります（リンクの解決などが未完了、または未着手）。\`o2n resume <vaultPath>\` で続きから再開できます。`);
  }
  if (wasAborted(entries)) {
    const aborted = entries.find((e) => e.category === 'aborted');
    console.error(`\n⚠ ${safeText(aborted?.message ?? '移行を中断しました')}`);
  }

  if (opts.verbose) {
    for (const e of entries) console.log(`  [${e.category}] ${safeLine(e.path)}: ${safeText(e.message)}`);
  }

  return failedCount > 0 || incompleteCount > 0 || wasAborted(entries) ? 1 : 0;
}
