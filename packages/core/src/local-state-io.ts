import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';

export type VaultStateFileName = 'plan.json' | 'report.md' | 'report.dry-run.md' | 'state.json' | 'job.json';
export type HomeStateFileName = 'credentials.json' | 'state-signing-key' | 'mcp-settings.json';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;

/**
 * Windows対応: fs.Stats.mode はWindows上ではPOSIXのowner/group/otherを区別せず
 * 常に同一ビットを複製して返す（Node.js公式ドキュメント）ため、group/other書込み
 * ビットのチェックや0600/0700への厳密一致要求はWindows上では常に失敗し、
 * ツール自体が一切使用不能になる。Windowsではこれらのビット単位チェックには
 * 検証上の意味がないため、win32上ではPOSIX権限ビットの一致要求のみをスキップする
 * （symlink/所有者/ancestryの検証は影響を受けず、win32でも引き続き有効）。
 */
function enforcePosixMode(): boolean {
  return process.platform !== 'win32';
}

function modeMatches(stat: Stats, mode: number): boolean {
  if (!enforcePosixMode()) return true;
  return (stat.mode & 0o777) === mode;
}

export class LocalStateSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalStateSecurityError';
  }
}

interface OpenDirectory {
  path: string;
  canonicalPath: string;
  handle: FileHandle;
  dev: number | bigint;
  ino: number | bigint;
  ownerUid?: number;
  forbidGroupOtherWrite?: boolean;
  trustUid?: number;
  requireCurrentOwner?: boolean;
  afterStickyRoot?: boolean;
  noFollowFlag?: number;
  finalMode?: number;
  finalRequireCurrentOwner?: boolean;
}

export interface NoFollowReadOptions {
  noFollowFlag?: number;
  testHooks?: {
    afterParentOpen?: (parentPath: string) => Promise<void>;
    beforeDirectoryModeTighten?: (directoryPath: string) => Promise<void>;
  };
}

export interface HomeStateReadOptions extends NoFollowReadOptions {
  expectedUid?: number;
  expectedFileUid?: number;
}

export interface AtomicWriteTestContext {
  temporaryPath: string;
  destinationPath: string;
  parentPath: string;
}

export interface AtomicWriteOptions {
  testHooks?: {
    afterTemporaryOpen?: (context: AtomicWriteTestContext) => Promise<void>;
    beforeTemporaryValidation?: (context: AtomicWriteTestContext) => Promise<void>;
    afterRename?: (context: AtomicWriteTestContext) => Promise<void>;
    beforeDirectoryModeTighten?: (directoryPath: string) => Promise<void>;
  };
}

/**
 * 開く前後で entry（dev/ino/種類）が変わっていたときの理由。atomic rename による正常な書き換えと読み取りが
 * 重なったときにも出るので、書き手が自分だと分かっている呼び出し側が読み直せるよう判別できるようにしておく
 */
const ENTRY_REPLACED_REASON = 'I/O中にファイルシステムentryが置き換えられました';

export function isEntryReplacedError(error: unknown): boolean {
  return error instanceof LocalStateSecurityError && error.message.endsWith(`: ${ENTRY_REPLACED_REASON}`);
}

function securityError(targetPath: string, reason: string): LocalStateSecurityError {
  return new LocalStateSecurityError(`${targetPath}: ${reason}`);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function fileType(stat: Stats): number {
  return stat.mode & constants.S_IFMT;
}

function currentUserId(expectedUid?: number): number {
  if (expectedUid !== undefined) return expectedUid;
  const processWithUid = process as NodeJS.Process & {
    geteuid?: () => number;
    getuid?: () => number;
  };
  const uid = processWithUid.geteuid?.() ?? processWithUid.getuid?.();
  if (uid === undefined) {
    // Windowsには geteuid/getuid が存在しない。Node.jsのfs.stat()もWindows上では
    // uid/gidを常に0として返すため、所有者IDを0固定として扱えばこの後の
    // assertSecureOwner等の比較は自然に整合する（Windowsでは所有者検証という
    // 概念自体がPOSIXほど意味を持たないため、fail-closedで全機能を止めるのではなく
    // Node標準のuid=0規約に合わせてフォールバックする）。
    if (process.platform === 'win32') return 0;
    throw new LocalStateSecurityError('現在ユーザーの所有者IDを検証できない環境です');
  }
  return uid;
}

function assertSecureOwner(targetPath: string, stat: Stats, expectedUid: number): void {
  if (stat.uid !== expectedUid) {
    throw securityError(targetPath, '現在ユーザーが所有していません');
  }
}

function assertNoGroupOtherWrite(targetPath: string, stat: Stats): void {
  if (!enforcePosixMode()) return;
  if ((stat.mode & 0o022) !== 0) {
    throw securityError(targetPath, 'group/other書込み権限が設定されています');
  }
}

function assertTrustedDirectory(
  targetPath: string,
  stat: Stats,
  effectiveUid: number,
  requireCurrentOwner: boolean,
): boolean {
  if (!stat.isDirectory()) throw securityError(targetPath, '通常のディレクトリではありません');
  const ownedByCurrentUser = stat.uid === effectiveUid;
  const ownedByRoot = stat.uid === 0;
  if (!ownedByCurrentUser && !ownedByRoot) {
    throw securityError(targetPath, '信頼できないユーザーが所有するancestorです');
  }
  if (requireCurrentOwner && !ownedByCurrentUser) {
    throw securityError(targetPath, 'sticky root配下は現在ユーザー所有である必要があります');
  }

  const groupOrOtherWritable = enforcePosixMode() && (stat.mode & 0o022) !== 0;
  const rootOwnedSticky = ownedByRoot && (stat.mode & 0o1000) !== 0;
  if (groupOrOtherWritable && !rootOwnedSticky) {
    throw securityError(targetPath, '信頼できないwritable ancestorです');
  }
  return requireCurrentOwner || rootOwnedSticky;
}

function assertSecretFile(targetPath: string, stat: Stats, expectedUid: number): void {
  if (!stat.isFile() || stat.nlink !== 1) {
    throw securityError(targetPath, '単一リンクの通常ファイルではありません');
  }
  assertSecureOwner(targetPath, stat, expectedUid);
  if (enforcePosixMode() && (stat.mode & 0o077) !== 0) {
    throw securityError(targetPath, '秘密ファイルの権限が0600相当ではありません');
  }
}

function assertSameEntry(
  targetPath: string,
  before: Stats,
  opened: Stats,
  after: Stats,
): void {
  const expectedType = fileType(before);
  if (
    before.dev !== opened.dev
    || before.ino !== opened.ino
    || opened.dev !== after.dev
    || opened.ino !== after.ino
    || fileType(opened) !== expectedType
    || fileType(after) !== expectedType
  ) {
    throw securityError(targetPath, ENTRY_REPLACED_REASON);
  }
}

async function openDirectory(
  directoryPath: string,
  options: {
    create: boolean;
    mode?: number;
    canonicalParent?: string;
    noFollowFlag?: number;
    ownerUid?: number;
    forbidGroupOtherWrite?: boolean;
    trustUid?: number;
    requireCurrentOwner?: boolean;
    tightenMode?: {
      targetMode: number;
      effectiveUid: number;
      beforeTighten?: (directoryPath: string) => Promise<void>;
    };
  },
): Promise<OpenDirectory> {
  if (options.create) {
    try {
      await fs.mkdir(directoryPath, { mode: options.mode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  const before = await fs.lstat(directoryPath);
  if (before.isSymbolicLink()) throw securityError(directoryPath, 'シンボリックリンクは使用できません');
  if (!before.isDirectory()) throw securityError(directoryPath, '通常のディレクトリではありません');

  const canonicalPath = await fs.realpath(directoryPath);
  if (options.canonicalParent && path.dirname(canonicalPath) !== options.canonicalParent) {
    throw securityError(directoryPath, '許可されたディレクトリの外部を参照しています');
  }

  const noFollowFlag = options.noFollowFlag ?? NOFOLLOW;
  const handle = await fs.open(directoryPath, constants.O_RDONLY | DIRECTORY | noFollowFlag);
  try {
    const opened = await handle.stat();
    const after = await fs.lstat(directoryPath);
    if (after.isSymbolicLink() || !opened.isDirectory() || !after.isDirectory()) {
      throw securityError(directoryPath, '通常のディレクトリではありません');
    }
    assertSameEntry(directoryPath, before, opened, after);
    if (await fs.realpath(directoryPath) !== canonicalPath) {
      throw securityError(directoryPath, 'I/O中にディレクトリの参照先が変化しました');
    }
    let afterStickyRoot: boolean | undefined;
    if (options.trustUid !== undefined) {
      const openedAfterSticky = assertTrustedDirectory(
        directoryPath,
        opened,
        options.trustUid,
        options.requireCurrentOwner ?? false,
      );
      const pathAfterSticky = assertTrustedDirectory(
        directoryPath,
        after,
        options.trustUid,
        options.requireCurrentOwner ?? false,
      );
      afterStickyRoot = openedAfterSticky || pathAfterSticky;
    }
    if (options.ownerUid !== undefined) {
      assertSecureOwner(directoryPath, opened, options.ownerUid);
    }
    if (options.forbidGroupOtherWrite) {
      assertNoGroupOtherWrite(directoryPath, opened);
    }
    if (
      options.tightenMode
      && !modeMatches(opened, options.tightenMode.targetMode)
    ) {
      assertSecureOwner(directoryPath, opened, options.tightenMode.effectiveUid);
      assertNoGroupOtherWrite(directoryPath, opened);
      assertSecureOwner(directoryPath, after, options.tightenMode.effectiveUid);
      assertNoGroupOtherWrite(directoryPath, after);
      await options.tightenMode.beforeTighten?.(directoryPath);

      const beforeTighten = await handle.stat();
      const beforeTightenPath = await fs.lstat(directoryPath);
      assertSameEntry(directoryPath, opened, beforeTighten, beforeTightenPath);
      if (
        opened.nlink !== beforeTighten.nlink
        || beforeTighten.nlink !== beforeTightenPath.nlink
      ) {
        throw securityError(directoryPath, 'mode移行前にdirectory link数が変化しました');
      }
      assertSecureOwner(directoryPath, beforeTighten, options.tightenMode.effectiveUid);
      assertNoGroupOtherWrite(directoryPath, beforeTighten);
      await handle.chmod(options.tightenMode.targetMode);

      const tightened = await handle.stat();
      const tightenedPath = await fs.lstat(directoryPath);
      assertSameEntry(directoryPath, opened, tightened, tightenedPath);
      if (opened.nlink !== tightened.nlink || tightened.nlink !== tightenedPath.nlink) {
        throw securityError(directoryPath, 'mode移行中にdirectory link数が変化しました');
      }
      assertSecureOwner(directoryPath, tightened, options.tightenMode.effectiveUid);
      assertSecureOwner(directoryPath, tightenedPath, options.tightenMode.effectiveUid);
      if (
        !modeMatches(tightened, options.tightenMode.targetMode)
        || !modeMatches(tightenedPath, options.tightenMode.targetMode)
      ) {
        throw securityError(directoryPath, 'legacy directory modeを安全に縮小できませんでした');
      }
      if (options.trustUid !== undefined) {
        assertTrustedDirectory(
          directoryPath,
          tightenedPath,
          options.trustUid,
          options.requireCurrentOwner ?? false,
        );
      }
    }

    const secured = await handle.stat();
    if (options.trustUid !== undefined) {
      afterStickyRoot = afterStickyRoot || assertTrustedDirectory(
        directoryPath,
        secured,
        options.trustUid,
        options.requireCurrentOwner ?? false,
      );
    }
    if (options.ownerUid !== undefined) {
      assertSecureOwner(directoryPath, secured, options.ownerUid);
    }
    if (options.forbidGroupOtherWrite) {
      assertNoGroupOtherWrite(directoryPath, secured);
    }
    if (options.mode !== undefined && !modeMatches(secured, options.mode)) {
      throw securityError(directoryPath, '要求されたdirectory権限を設定できません');
    }
    return {
      path: directoryPath,
      canonicalPath,
      handle,
      dev: opened.dev,
      ino: opened.ino,
      ownerUid: options.ownerUid,
      forbidGroupOtherWrite: options.forbidGroupOtherWrite,
      trustUid: options.trustUid,
      requireCurrentOwner: options.requireCurrentOwner,
      afterStickyRoot,
      noFollowFlag,
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function openDirectoryTree(
  directoryPath: string,
  options: {
    createMissing: boolean;
    noFollowFlag?: number;
    effectiveUid: number;
    finalMode?: number;
    finalRequireCurrentOwner?: boolean;
    beforeDirectoryModeTighten?: (directoryPath: string) => Promise<void>;
  },
): Promise<OpenDirectory> {
  const noFollowFlag = options.noFollowFlag ?? NOFOLLOW;
  const resolvedDirectory = path.resolve(directoryPath);
  const filesystemRoot = path.parse(resolvedDirectory).root;
  const relativePath = path.relative(filesystemRoot, resolvedDirectory);
  if (path.isAbsolute(relativePath) || relativePath.startsWith(`..${path.sep}`)) {
    throw securityError(directoryPath, 'filesystem root外のパスは使用できません');
  }
  const segments = relativePath.split(path.sep).filter(Boolean);

  let directory = await openDirectory(filesystemRoot, {
    create: false,
    noFollowFlag,
    trustUid: options.effectiveUid,
  });
  try {
    for (const [index, segment] of segments.entries()) {
      await assertDirectoryUnchanged(directory);
      const childPath = path.join(directory.canonicalPath, segment);
      let created = false;
      if (options.createMissing) {
        try {
          await fs.mkdir(childPath, { mode: 0o700 });
          created = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }

      const isFinal = index === segments.length - 1;
      const requireCurrentOwner = Boolean(
        directory.afterStickyRoot
        || created
        || (isFinal && options.finalRequireCurrentOwner),
      );
      const child = await openDirectory(childPath, {
        create: false,
        canonicalParent: directory.canonicalPath,
        noFollowFlag,
        mode: created ? 0o700 : undefined,
        trustUid: options.effectiveUid,
        requireCurrentOwner,
        tightenMode: isFinal && !created && options.finalMode !== undefined
          ? {
              targetMode: options.finalMode,
              effectiveUid: options.effectiveUid,
              beforeTighten: options.beforeDirectoryModeTighten,
            }
          : undefined,
      });
      try {
        await assertDirectoryUnchanged(directory);
        await directory.handle.close();
        directory = child;
      } catch (error) {
        await child.handle.close();
        throw error;
      }
    }
    directory.finalMode = options.finalMode;
    directory.finalRequireCurrentOwner = options.finalRequireCurrentOwner;
    return directory;
  } catch (error) {
    await directory.handle.close();
    throw error;
  }
}

async function assertDirectoryUnchanged(directory: OpenDirectory): Promise<void> {
  const current = await fs.lstat(directory.path);
  if (
    current.isSymbolicLink()
    || !current.isDirectory()
    || current.dev !== directory.dev
    || current.ino !== directory.ino
  ) {
    throw securityError(directory.path, 'I/O中にディレクトリが置き換えられました');
  }
  if (directory.ownerUid !== undefined) {
    assertSecureOwner(directory.path, current, directory.ownerUid);
  }
  if (directory.forbidGroupOtherWrite) {
    assertNoGroupOtherWrite(directory.path, current);
  }
  if (directory.trustUid !== undefined) {
    assertTrustedDirectory(
      directory.path,
      current,
      directory.trustUid,
      directory.requireCurrentOwner ?? false,
    );
  }
}

async function assertTrustedAncestryUnchanged(directory: OpenDirectory): Promise<void> {
  await assertDirectoryUnchanged(directory);
  if (directory.trustUid === undefined) return;

  const reopened = await openDirectoryTree(directory.path, {
    createMissing: false,
    noFollowFlag: directory.noFollowFlag,
    effectiveUid: directory.trustUid,
    finalMode: directory.finalMode,
    finalRequireCurrentOwner: directory.finalRequireCurrentOwner,
  });
  try {
    if (reopened.dev !== directory.dev || reopened.ino !== directory.ino) {
      throw securityError(directory.path, 'ancestor再検証中に最終directoryが置き換えられました');
    }
  } finally {
    await reopened.handle.close();
  }
}

async function openVaultStateDirectory(
  vaultPath: string,
  create: boolean,
  noFollowFlag?: number,
  beforeDirectoryModeTighten?: (directoryPath: string) => Promise<void>,
): Promise<OpenDirectory> {
  const effectiveUid = currentUserId();
  const vaultDirectory = await openDirectoryTree(path.resolve(vaultPath), {
    createMissing: false,
    noFollowFlag,
    effectiveUid,
  });
  try {
    const stateDirectory = await openDirectoryTree(path.join(vaultDirectory.canonicalPath, '.o2n'), {
      createMissing: create,
      noFollowFlag,
      effectiveUid,
      finalMode: 0o700,
      beforeDirectoryModeTighten,
    });
    try {
      await assertDirectoryUnchanged(vaultDirectory);
      await assertTrustedAncestryUnchanged(stateDirectory);
      return stateDirectory;
    } catch (error) {
      await stateDirectory.handle.close();
      throw error;
    }
  } finally {
    await vaultDirectory.handle.close();
  }
}

async function openHomeStateDirectory(
  create: boolean,
  noFollowFlag?: number,
  expectedUid?: number,
  beforeDirectoryModeTighten?: (directoryPath: string) => Promise<void>,
): Promise<OpenDirectory> {
  const ownerUid = currentUserId(expectedUid);
  const homeDirectory = await openDirectoryTree(path.resolve(os.homedir()), {
    createMissing: false,
    noFollowFlag,
    effectiveUid: ownerUid,
    finalRequireCurrentOwner: true,
  });
  try {
    const directory = await openDirectoryTree(path.join(homeDirectory.canonicalPath, '.o2n'), {
      createMissing: create,
      noFollowFlag,
      effectiveUid: ownerUid,
      finalMode: 0o700,
      finalRequireCurrentOwner: true,
      beforeDirectoryModeTighten,
    });
    try {
      await assertDirectoryUnchanged(homeDirectory);
      directory.ownerUid = ownerUid;
      directory.forbidGroupOtherWrite = true;
      await assertTrustedAncestryUnchanged(directory);
      return directory;
    } catch (error) {
      await directory.handle.close();
      throw error;
    }
  } finally {
    await homeDirectory.handle.close();
  }
}

async function assertRegularDestination(filePath: string): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw securityError(filePath, 'シンボリックリンクは使用できません');
    if (!stat.isFile()) throw securityError(filePath, '通常ファイルではありません');
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
}

async function tightenLegacyVaultFileMode(
  filePath: string,
  handle: FileHandle,
  opened: Stats,
  atPath: Stats,
  effectiveUid: number,
): Promise<void> {
  if (modeMatches(opened, 0o600) && modeMatches(atPath, 0o600)) return;
  if (!opened.isFile() || opened.nlink !== 1 || !atPath.isFile() || atPath.nlink !== 1) {
    throw securityError(filePath, 'legacy vault fileが単一リンクの通常ファイルではありません');
  }
  assertSecureOwner(filePath, opened, effectiveUid);
  assertSecureOwner(filePath, atPath, effectiveUid);
  assertNoGroupOtherWrite(filePath, opened);
  assertNoGroupOtherWrite(filePath, atPath);
  await handle.chmod(0o600);

  const tightened = await handle.stat();
  const tightenedPath = await fs.lstat(filePath);
  assertSameEntry(filePath, opened, tightened, tightenedPath);
  assertSecureOwner(filePath, tightened, effectiveUid);
  assertSecureOwner(filePath, tightenedPath, effectiveUid);
  if (!modeMatches(tightened, 0o600) || !modeMatches(tightenedPath, 0o600)) {
    throw securityError(filePath, 'legacy vault file modeを安全に縮小できませんでした');
  }
}

async function readFromDirectory(
  directory: OpenDirectory,
  fileName: string,
  noFollowFlag = NOFOLLOW,
  secretOwnerUid?: number,
  legacyModeOwnerUid?: number,
): Promise<string> {
  const filePath = path.join(directory.path, fileName);
  await assertTrustedAncestryUnchanged(directory);
  const before = await fs.lstat(filePath);
  if (before.isSymbolicLink()) throw securityError(filePath, 'シンボリックリンクは使用できません');
  if (!before.isFile()) throw securityError(filePath, '通常ファイルではありません');

  const handle = await fs.open(filePath, constants.O_RDONLY | noFollowFlag);
  try {
    const opened = await handle.stat();
    const afterOpen = await fs.lstat(filePath);
    if (afterOpen.isSymbolicLink() || !opened.isFile() || !afterOpen.isFile()) {
      throw securityError(filePath, '通常ファイルではありません');
    }
    assertSameEntry(filePath, before, opened, afterOpen);
    if (legacyModeOwnerUid !== undefined) {
      await tightenLegacyVaultFileMode(
        filePath,
        handle,
        opened,
        afterOpen,
        legacyModeOwnerUid,
      );
    }
    if (secretOwnerUid !== undefined) {
      assertSecretFile(filePath, opened, secretOwnerUid);
      assertSecretFile(filePath, afterOpen, secretOwnerUid);
    }
    await assertTrustedAncestryUnchanged(directory);
    const content = await handle.readFile('utf-8');
    const afterRead = await fs.lstat(filePath);
    if (afterRead.isSymbolicLink() || !afterRead.isFile()) {
      throw securityError(filePath, 'I/O中にファイルが置き換えられました');
    }
    assertSameEntry(filePath, before, opened, afterRead);
    if (secretOwnerUid !== undefined) {
      assertSecretFile(filePath, afterRead, secretOwnerUid);
    }
    await assertTrustedAncestryUnchanged(directory);
    return content;
  } finally {
    await handle.close();
  }
}

function assertSingleLinkIdentity(
  targetPath: string,
  expected: Stats,
  actual: Stats,
): void {
  if (
    !expected.isFile()
    || !actual.isFile()
    || expected.nlink !== 1
    || actual.nlink !== 1
    || expected.dev !== actual.dev
    || expected.ino !== actual.ino
    || fileType(expected) !== fileType(actual)
  ) {
    throw securityError(targetPath, '単一リンクの検証済み通常ファイルと一致しません');
  }
}

function assertAtomicFilePolicy(
  directory: OpenDirectory,
  targetPath: string,
  stat: Stats,
  mode: number,
): void {
  if (!stat.isFile() || stat.nlink !== 1) {
    throw securityError(targetPath, '単一リンクの通常ファイルではありません');
  }
  if (directory.ownerUid !== undefined) {
    assertSecureOwner(targetPath, stat, directory.ownerUid);
  }
  if (!modeMatches(stat, mode)) {
    throw securityError(targetPath, 'atomicファイルの権限が要求値と一致しません');
  }
}

async function verifyRenamedDestination(
  directory: OpenDirectory,
  destination: string,
  expected: Stats,
  mode: number,
): Promise<void> {
  await assertTrustedAncestryUnchanged(directory);
  const before = await fs.lstat(destination);
  if (before.isSymbolicLink()) throw securityError(destination, 'シンボリックリンクは使用できません');
  assertSingleLinkIdentity(destination, expected, before);
  assertAtomicFilePolicy(directory, destination, before, mode);

  const handle = await fs.open(destination, constants.O_RDONLY | NOFOLLOW);
  try {
    const opened = await handle.stat();
    const after = await fs.lstat(destination);
    assertSingleLinkIdentity(destination, expected, opened);
    assertSingleLinkIdentity(destination, expected, after);
    assertAtomicFilePolicy(directory, destination, opened, mode);
    assertAtomicFilePolicy(directory, destination, after, mode);
    assertSameEntry(destination, before, opened, after);
    await assertTrustedAncestryUnchanged(directory);
  } finally {
    await handle.close();
  }
}

/**
 * rename した結果を確実に残すため、親ディレクトリを fsync する。
 *
 * Windows対応: Windowsではディレクトリのhandleをfsyncできない（読み取り用に開いたhandleへの
 * FlushFileBuffersはEPERMになり、ディレクトリを書き込み用に開くこともできない）。
 * renameの永続化をディレクトリのfsyncで保証する仕組み自体がWindowsには無いので、win32では省く
 * （一時ファイルの中身は、rename前にファイル自身のfsyncで書き出してある）。
 */
async function syncDirectory(directory: OpenDirectory): Promise<void> {
  if (process.platform === 'win32') return;
  await directory.handle.sync();
}

/**
 * Windows対応: Windowsは、置き換え先のファイルを誰かが開いている間のrenameを拒否する（EPERM / EACCES / EBUSY）。
 * 開いているのは、移行中にstate.jsonを読むmigration_statusや、ウイルス対策・同期のソフトで、どれも短い間で閉じる。
 * 一度の重なりで保存（ひいては移行）を止めないよう、間を空けてやり直す。合計で約2秒待っても空かなければ、元のエラーを返す
 */
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 150, 250, 400, 500, 500];
const WINDOWS_DESTINATION_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isWindowsDestinationBusyError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  return WINDOWS_DESTINATION_BUSY_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

async function atomicWriteToDirectory(
  directory: OpenDirectory,
  fileName: string,
  content: string,
  mode: number,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const destination = path.join(directory.path, fileName);
  await assertTrustedAncestryUnchanged(directory);
  await assertRegularDestination(destination);

  const temporary = path.join(
    directory.path,
    `.${fileName}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const hookContext: AtomicWriteTestContext = {
    temporaryPath: temporary,
    destinationPath: destination,
    parentPath: directory.path,
  };
  let temporaryIdentity: Stats | undefined;
  const handle = await fs.open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
    mode,
  );
  try {
    await options.testHooks?.afterTemporaryOpen?.(hookContext);
    await handle.chmod(mode);
    await options.testHooks?.beforeTemporaryValidation?.(hookContext);
    const opened = await handle.stat();
    temporaryIdentity = opened;
    const atPath = await fs.lstat(temporary);
    assertSingleLinkIdentity(temporary, opened, atPath);
    assertAtomicFilePolicy(directory, temporary, opened, mode);
    assertAtomicFilePolicy(directory, temporary, atPath, mode);
    await assertTrustedAncestryUnchanged(directory);
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
    const afterWrite = await handle.stat();
    const afterWritePath = await fs.lstat(temporary);
    assertSingleLinkIdentity(temporary, opened, afterWrite);
    assertSingleLinkIdentity(temporary, opened, afterWritePath);
    assertAtomicFilePolicy(directory, temporary, afterWrite, mode);
    assertAtomicFilePolicy(directory, temporary, afterWritePath, mode);
    await assertTrustedAncestryUnchanged(directory);
  } finally {
    await handle.close();
  }

  if (!temporaryIdentity) {
    throw securityError(temporary, '一時ファイルのidentityを取得できませんでした');
  }
  for (let attempt = 0; ; attempt += 1) {
    await assertTrustedAncestryUnchanged(directory);
    await assertRegularDestination(destination);
    const beforeRename = await fs.lstat(temporary);
    assertSingleLinkIdentity(temporary, temporaryIdentity, beforeRename);
    try {
      await fs.rename(temporary, destination);
      break;
    } catch (error) {
      if (attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length || !isWindowsDestinationBusyError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
  await options.testHooks?.afterRename?.(hookContext);
  await verifyRenamedDestination(directory, destination, temporaryIdentity, mode);
  await syncDirectory(directory);
}

export async function readVaultStateFile(
  vaultPath: string,
  fileName: VaultStateFileName,
  options: NoFollowReadOptions = {},
): Promise<string> {
  const noFollowFlag = options.noFollowFlag ?? NOFOLLOW;
  const directory = await openVaultStateDirectory(
    vaultPath,
    false,
    noFollowFlag,
    options.testHooks?.beforeDirectoryModeTighten,
  );
  try {
    return await readFromDirectory(
      directory,
      fileName,
      noFollowFlag,
      undefined,
      directory.trustUid,
    );
  } finally {
    await directory.handle.close();
  }
}

export async function atomicWriteVaultStateFile(
  vaultPath: string,
  fileName: VaultStateFileName,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const directory = await openVaultStateDirectory(
    vaultPath,
    true,
    undefined,
    options.testHooks?.beforeDirectoryModeTighten,
  );
  try {
    await atomicWriteToDirectory(directory, fileName, content, 0o600, options);
  } finally {
    await directory.handle.close();
  }
}

export async function readHomeStateFile(
  fileName: HomeStateFileName,
  options: HomeStateReadOptions = {},
): Promise<string> {
  const noFollowFlag = options.noFollowFlag ?? NOFOLLOW;
  const ownerUid = currentUserId(options.expectedUid);
  const fileOwnerUid = currentUserId(options.expectedFileUid);
  const directory = await openHomeStateDirectory(
    false,
    noFollowFlag,
    ownerUid,
    options.testHooks?.beforeDirectoryModeTighten,
  );
  try {
    return await readFromDirectory(directory, fileName, noFollowFlag, fileOwnerUid);
  } finally {
    await directory.handle.close();
  }
}

export async function atomicWriteHomeStateFile(
  fileName: HomeStateFileName,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const directory = await openHomeStateDirectory(
    true,
    undefined,
    undefined,
    options.testHooks?.beforeDirectoryModeTighten,
  );
  try {
    await atomicWriteToDirectory(directory, fileName, content, 0o600, options);
  } finally {
    await directory.handle.close();
  }
}

export async function removeHomeStateFile(fileName: HomeStateFileName): Promise<void> {
  const directory = await openHomeStateDirectory(false);
  try {
    const filePath = path.join(directory.path, fileName);
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw securityError(filePath, 'シンボリックリンクは使用できません');
    if (!stat.isFile()) throw securityError(filePath, '通常ファイルではありません');
    await assertTrustedAncestryUnchanged(directory);
    await fs.unlink(filePath);
  } finally {
    await directory.handle.close();
  }
}

export async function readRegularFileNoFollow(
  filePath: string,
  options: NoFollowReadOptions = {},
): Promise<string> {
  const resolvedPath = path.resolve(filePath);
  const noFollowFlag = options.noFollowFlag ?? NOFOLLOW;
  const directory = await openDirectoryTree(path.dirname(resolvedPath), {
    createMissing: false,
    noFollowFlag,
    effectiveUid: currentUserId(),
  });
  try {
    await options.testHooks?.afterParentOpen?.(directory.path);
    return await readFromDirectory(directory, path.basename(resolvedPath), noFollowFlag);
  } finally {
    await directory.handle.close();
  }
}

export async function validateTrustedDirectoryAncestry(
  directoryPath: string,
  expectedUid?: number,
): Promise<void> {
  const directory = await openDirectoryTree(directoryPath, {
    createMissing: false,
    effectiveUid: currentUserId(expectedUid),
  });
  await directory.handle.close();
}

export async function atomicWriteRegularFileNoFollow(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const directory = await openDirectoryTree(path.dirname(resolvedPath), {
    createMissing: true,
    effectiveUid: currentUserId(),
  });
  try {
    await atomicWriteToDirectory(directory, path.basename(resolvedPath), content, 0o600, options);
  } finally {
    await directory.handle.close();
  }
}
