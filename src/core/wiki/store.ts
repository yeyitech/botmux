import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { formatWikiInboxMarkdown, sanitizeWikiSingleLine } from './inbox-format.js';
import { lintCompiledWiki, parseWikiFrontmatter } from './linter.js';
import { buildWikiTemplateBundle } from './templates.js';
import {
  countWikiLines,
  formatWikiStatusPrefix,
  truncateUtf8Bytes,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_L1_DEFAULT_MAX_LINES,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_STATUSES,
  WIKI_PAGE_TYPES,
  WIKI_TEMPLATES,
  type RenderedWikiInboxNote,
  type WikiBuildIndexResult,
  type WikiInboxNoteInput,
  type WikiInboxNoteResult,
  type WikiInitResult,
  type WikiLintReport,
  type WikiPageStatus,
  type WikiPageType,
  type WikiTemplateId,
  type WriteWikiInboxNoteOptions,
} from './types.js';

const RENDER_L1_DEFAULT_MAX_BYTES = 1600;
const MAX_SLUG_LENGTH = 32;
const MAX_COLLISION_ATTEMPTS = 32;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f]/g;
const sanitizeSingleLine = sanitizeWikiSingleLine;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(pathStr: string): string {
  return pathStr.split(sep).join('/');
}

/** Resolve canonical on-disk casing (using `realpathSync.native` on macOS/Windows). */
export function canonicalWikiRealpath(targetPath: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

/** Compare two canonical wiki paths, accounting for case-insensitive Darwin/Windows volumes. */
export function sameCanonicalWikiPath(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

function taggedWikiError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function isPathInsideRoot(candidateAbs: string, rootAbs: string): boolean {
  const rel = process.platform === 'darwin' || process.platform === 'win32'
    ? relative(rootAbs.toLowerCase(), candidateAbs.toLowerCase())
    : relative(rootAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !isAbsolute(rel);
}

function validateWikiDirArg(wikiDir: string): string {
  if (typeof wikiDir !== 'string' || SINGLE_LINE_CONTROL_RE.test(wikiDir)) {
    throw new Error('Invalid wikiDir: must be a non-empty path without control characters');
  }
  const trimmed = wikiDir.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid wikiDir: path must not be empty');
  }
  return resolve(trimmed);
}

function tryLstat(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/**
 * Validates that `wikiDir` itself is not a symlink (and if present, is a real
 * directory), optionally creates it, and returns its canonical path.
 */
function ensureSafeWikiRootDir(wikiDir: string, createIfMissing: boolean): string | undefined {
  const absRoot = validateWikiDirArg(wikiDir);
  const existing = tryLstat(absRoot);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked wiki root: ${absRoot}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`Wiki root path exists and is not a directory: ${absRoot}`);
    }
    return realpathSync(absRoot);
  }

  if (!createIfMissing) {
    return undefined;
  }

  mkdirSync(absRoot, { recursive: true });
  const created = lstatSync(absRoot);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Wiki root path is not a safe directory: ${absRoot}`);
  }
  return realpathSync(absRoot);
}

/**
 * Verifies every directory segment under `canonicalRoot` is a real directory
 * (never a symlink) whose realpath stays strictly inside `canonicalRoot`.
 * Optionally creates missing segments.
 */
function ensureSafeSubdir(
  canonicalRoot: string,
  relPosixDir: string,
  createIfMissing: boolean,
  onCreated?: (relDir: string, absDir: string) => void,
): string {
  const segments = relPosixDir.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  let current = canonicalRoot;
  let relCursor = '';
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`Refusing parent traversal inside wiki: ${relPosixDir}`);
    }
    current = join(current, segment);
    relCursor = relCursor ? `${relCursor}/${segment}` : segment;
    const st = tryLstat(current);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlinked directory inside wiki: ${relPosixDir}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected directory inside wiki, found non-directory: ${relPosixDir}`);
      }
    } else if (createIfMissing) {
      mkdirSync(current);
      onCreated?.(relCursor, current);
    } else {
      continue;
    }
    const realCurrent = realpathSync(current);
    if (!isPathInsideRoot(realCurrent, canonicalRoot)) {
      throw new Error(`Wiki subdirectory resolves outside wiki root: ${relPosixDir}`);
    }
  }
  return current;
}

function assertSafeTargetFile(
  canonicalRoot: string,
  relPosixPath: string,
  allowExistingRegularFile: boolean,
): string {
  const parentRel = toPosix(dirname(relPosixPath));
  if (parentRel !== '.' && parentRel !== '') {
    ensureSafeSubdir(canonicalRoot, parentRel, false);
  }
  const targetPath = join(canonicalRoot, ...relPosixPath.split('/'));
  const parentAbs = dirname(targetPath);
  if (existsSync(parentAbs)) {
    const realParent = realpathSync(parentAbs);
    if (!isPathInsideRoot(realParent, canonicalRoot)) {
      throw new Error(`Parent directory resolves outside wiki root: ${relPosixPath}`);
    }
  }

  const st = tryLstat(targetPath);
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink inside wiki: ${relPosixPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file inside wiki: ${relPosixPath}`);
    }
    if (!allowExistingRegularFile) {
      throw new Error(
        `Refusing to overwrite existing wiki file ${relPosixPath} in ${canonicalRoot}; pass overwrite: true to overwrite`,
      );
    }
  }
  return targetPath;
}

function writeFileAtomicallyNoFollow(
  canonicalRoot: string,
  relPosixPath: string,
  content: string,
  overwrite: boolean,
): void {
  const parentRel = toPosix(dirname(relPosixPath));
  const parentAbs =
    parentRel !== '.' && parentRel !== ''
      ? ensureSafeSubdir(canonicalRoot, parentRel, true)
      : canonicalRoot;
  const targetPath = assertSafeTargetFile(canonicalRoot, relPosixPath, overwrite);
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;

  if (!overwrite) {
    const fd = openSync(
      targetPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag,
      0o644,
    );
    try {
      writeFileSync(fd, content, 'utf8');
    } catch (err) {
      try {
        unlinkSync(targetPath);
      } catch {
        // Best-effort cleanup of partially written file.
      }
      throw err;
    } finally {
      closeSync(fd);
    }
    return;
  }

  // Overwrite path: stage to exclusive temp file inside verified parent dir, then rename atomically.
  const tmpName = `.tmp-wiki-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = join(parentAbs, tmpName);
  const fd = openSync(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag,
    0o644,
  );
  try {
    writeFileSync(fd, content, 'utf8');
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
  closeSync(fd);

  try {
    assertSafeTargetFile(canonicalRoot, relPosixPath, true);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function toSlug(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
  if (ascii.length > 0) return ascii;
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  return `u-${hash}`;
}

/**
 * Initializes a new Compiled Wiki directory from pure TypeScript starter templates,
 * creates all canonical directories, rejects symlinked roots/subdirectories/targets
 * even when `overwrite: true`, refuses to overwrite existing files unless `overwrite: true`,
 * and verifies the result with `lintCompiledWiki`.
 */
export function initCompiledWiki(
  wikiDir: string,
  opts?: {
    template?: WikiTemplateId;
    overwrite?: boolean;
    now?: Date;
    maxFileBytes?: number;
    onRootReady?: (canonicalRoot: string, createdRootDir: boolean) => void;
    onSubdirCreated?: (relDir: string, absDir: string) => void;
    onFileWritten?: (relPath: string, absPath: string) => void;
  },
): WikiInitResult {
  const template: WikiTemplateId = opts?.template ?? 'personal';
  const overwrite = opts?.overwrite === true;

  if (!(WIKI_TEMPLATES as readonly string[]).includes(template)) {
    throw new Error(
      `Unsupported wiki template "${String(template)}"; expected one of: ${WIKI_TEMPLATES.join(', ')}`,
    );
  }

  const bundle = buildWikiTemplateBundle(template, opts?.now ?? new Date());
  const relPaths = Object.keys(bundle.files).sort(compareAscii);
  const requiredDirs = ['inbox', ...Object.values(WIKI_PAGE_DIRS)];

  // Pre-check existing wiki root, directories, and target files BEFORE mutating disk.
  const existingCanonicalRoot = ensureSafeWikiRootDir(wikiDir, false);
  if (existingCanonicalRoot) {
    for (const dirName of requiredDirs) {
      ensureSafeSubdir(existingCanonicalRoot, dirName, false);
    }
    if (!overwrite) {
      const indexSt = tryLstat(join(existingCanonicalRoot, 'index.md'));
      if (indexSt) {
        if (indexSt.isSymbolicLink()) {
          throw new Error('Refusing to write through symlink inside wiki: index.md');
        }
        throw new Error(
          `Compiled wiki already exists at ${existingCanonicalRoot} (index.md already exists); pass overwrite: true to overwrite`,
        );
      }
    }
    for (const relPath of relPaths) {
      assertSafeTargetFile(existingCanonicalRoot, relPath, overwrite);
    }
  }

  const canonicalRoot = ensureSafeWikiRootDir(wikiDir, true)!;
  opts?.onRootReady?.(canonicalRoot, !existingCanonicalRoot);
  for (const dirName of requiredDirs) {
    ensureSafeSubdir(canonicalRoot, dirName, true, opts?.onSubdirCreated);
  }

  for (const relPath of relPaths) {
    writeFileAtomicallyNoFollow(
      canonicalRoot,
      relPath,
      bundle.files[relPath] ?? '',
      overwrite,
    );
    opts?.onFileWritten?.(relPath, join(canonicalRoot, ...relPath.split('/')));
  }

  const lint = lintCompiledWiki(
    canonicalRoot,
    opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : undefined,
  );
  return {
    root: canonicalRoot,
    template,
    createdFiles: relPaths,
    lint,
  };
}

/**
 * Deterministically serialize an inbox note and compute its full UTF-8 SHA-256
 * digest and filename stem without touching the filesystem.
 */
export function renderWikiInboxNote(input: WikiInboxNoteInput): RenderedWikiInboxNote {
  const formatted = formatWikiInboxMarkdown(input);
  const sourceSlug = toSlug(formatted.source);
  const entitySlug = toSlug(formatted.entity);
  const baseStem = `${formatted.datePrefix}-${sourceSlug}-${entitySlug}`;
  const digest = createHash('sha256').update(formatted.content, 'utf8').digest('hex');
  return {
    content: formatted.content,
    markdown: formatted.markdown,
    sha256: digest,
    lineCount: formatted.lineCount,
    headerLineCount: formatted.headerLineCount,
    maxLines: formatted.maxLines,
    truncated: formatted.truncated,
    datePrefix: formatted.datePrefix,
    baseStem,
  };
}

/**
 * Atomically writes a zero-conflict inbox staging note via an exclusive temp file
 * (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, mode `0o600`) linked atomically to a
 * collision-free filename inside a dirfd-pinned `inbox/` directory, enforcing the
 * hard `<= 50`-line budget and sanitizing control characters.
 *
 * Security / TOCTOU: opens `wikiDir` and `inbox/` with `O_NOFOLLOW | O_DIRECTORY`,
 * records `(dev, ino)` via `fstatSync`, verifies `realpathSync.native` against the
 * pinned root (and optional `expectedRoot` / `validateRoot`), anchors file ops
 * through `/proc/self/fd/<fd>` on Linux, and re-verifies directory identity before
 * staging, publication, and temp-file cleanup (skipping unlink if mismatched).
 */
export function writeWikiInboxNote(
  wikiDir: string,
  input: WikiInboxNoteInput,
  opts?: WriteWikiInboxNoteOptions,
): WikiInboxNoteResult {
  const rendered = renderWikiInboxNote(input);
  const absRoot = validateWikiDirArg(wikiDir);
  const createRoot = opts?.createRoot !== false;
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const dirFlag = constants.O_DIRECTORY ?? 0;
  if (
    opts?.expectedRoot &&
    (constants.O_NOFOLLOW === undefined || constants.O_DIRECTORY === undefined)
  ) {
    throw taggedWikiError(
      'wiki_inbox_write_failed',
      'Platform lacks O_NOFOLLOW/O_DIRECTORY support required for pinned wiki inbox writes',
    );
  }
  const dirOpenFlags = constants.O_RDONLY | dirFlag | noFollowFlag;

  const existingRoot = tryLstat(absRoot);
  if (!existingRoot) {
    if (!createRoot) {
      throw taggedWikiError('wiki_root_missing', `Wiki root directory does not exist: ${absRoot}`);
    }
    mkdirSync(absRoot, { recursive: true });
  } else if (existingRoot.isSymbolicLink()) {
    throw taggedWikiError('wiki_root_denied', `Refusing to operate on symlinked wiki root: ${absRoot}`);
  } else if (!existingRoot.isDirectory()) {
    throw taggedWikiError('wiki_root_invalid', `Wiki root path exists and is not a directory: ${absRoot}`);
  }

  let rootFd: number;
  try {
    rootFd = openSync(absRoot, dirOpenFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw taggedWikiError('wiki_root_missing', `Wiki root directory does not exist: ${absRoot}`);
    }
    if (code === 'ELOOP' || tryLstat(absRoot)?.isSymbolicLink()) {
      throw taggedWikiError('wiki_root_denied', `Refusing to operate on symlinked wiki root: ${absRoot}`);
    }
    if (code === 'ENOTDIR') {
      throw taggedWikiError('wiki_root_invalid', `Wiki root path exists and is not a directory: ${absRoot}`);
    }
    throw err;
  }

  let inboxFd: number | undefined;
  try {
    const rootStat = fstatSync(rootFd);
    if (!rootStat.isDirectory()) {
      throw taggedWikiError('wiki_root_invalid', `Wiki root path is not a directory: ${absRoot}`);
    }
    const canonicalRoot = canonicalWikiRealpath(absRoot);
    const verifyRoot = (): void => {
      const liveRootFdStat = fstatSync(rootFd);
      if (!liveRootFdStat.isDirectory() || liveRootFdStat.dev !== rootStat.dev || liveRootFdStat.ino !== rootStat.ino) {
        throw taggedWikiError('wiki_root_changed', `Wiki root descriptor changed during write: ${canonicalRoot}`);
      }
      if (process.platform === 'linux') {
        const fdPath = canonicalWikiRealpath(`/proc/self/fd/${rootFd}`);
        if (!sameCanonicalWikiPath(fdPath, canonicalRoot)) {
          throw taggedWikiError('wiki_root_changed', `Wiki root moved or was replaced during write: ${canonicalRoot}`);
        }
      }
      const absLstat = lstatSync(absRoot);
      if (absLstat.isSymbolicLink() || !absLstat.isDirectory() || absLstat.dev !== rootStat.dev || absLstat.ino !== rootStat.ino) {
        throw taggedWikiError('wiki_root_changed', `Wiki root path was replaced during write: ${absRoot}`);
      }
      if (!sameCanonicalWikiPath(canonicalWikiRealpath(absRoot), canonicalRoot)) {
        throw taggedWikiError('wiki_root_changed', `Wiki root canonical path changed during write: ${absRoot}`);
      }
    };
    verifyRoot();

    if (opts?.expectedRoot) {
      if (
        rootStat.dev !== opts.expectedRoot.dev ||
        rootStat.ino !== opts.expectedRoot.ino ||
        !sameCanonicalWikiPath(canonicalRoot, opts.expectedRoot.canonicalPath)
      ) {
        throw taggedWikiError('wiki_root_changed', `Wiki root identity no longer matches pinned root: ${canonicalRoot}`);
      }
    }
    if (opts?.validateRoot && !opts.validateRoot(canonicalRoot)) {
      throw taggedWikiError('wiki_root_denied', `Wiki root denied by host policy: ${canonicalRoot}`);
    }

    const rootAnchor = process.platform === 'linux' ? `/proc/self/fd/${rootFd}` : canonicalRoot;
    const inboxPath = join(canonicalRoot, 'inbox');
    const inboxAnchorInput = join(rootAnchor, 'inbox');
    const openInbox = (): number => {
      try {
        return openSync(inboxAnchorInput, dirOpenFlags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          verifyRoot();
          try {
            mkdirSync(inboxAnchorInput);
          } catch (mkErr) {
            if ((mkErr as NodeJS.ErrnoException)?.code !== 'EEXIST') throw mkErr;
          }
          return openSync(inboxAnchorInput, dirOpenFlags);
        }
        throw err;
      }
    };

    try {
      inboxFd = openInbox();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP' || tryLstat(inboxPath)?.isSymbolicLink()) {
        throw taggedWikiError('wiki_inbox_write_failed', 'Refusing to traverse symlinked directory inside wiki: inbox');
      }
      if (code === 'ENOTDIR') {
        throw taggedWikiError('wiki_inbox_write_failed', 'Expected directory inside wiki, found non-directory: inbox');
      }
      throw err;
    }

    const inboxStat = fstatSync(inboxFd);
    if (!inboxStat.isDirectory()) {
      throw taggedWikiError('wiki_inbox_write_failed', 'Expected directory inside wiki, found non-directory: inbox');
    }
    const verifyPinnedDirs = (): void => {
      verifyRoot();
      const liveInboxFdStat = fstatSync(inboxFd!);
      if (!liveInboxFdStat.isDirectory() || liveInboxFdStat.dev !== inboxStat.dev || liveInboxFdStat.ino !== inboxStat.ino) {
        throw taggedWikiError('wiki_root_changed', 'Wiki inbox descriptor changed during write');
      }
      if (process.platform === 'linux') {
        const fdPath = canonicalWikiRealpath(`/proc/self/fd/${inboxFd!}`);
        if (!sameCanonicalWikiPath(fdPath, inboxPath)) {
          throw taggedWikiError('wiki_root_changed', 'Wiki inbox moved or was replaced during write');
        }
      }
      const inboxLstat = lstatSync(inboxPath);
      if (inboxLstat.isSymbolicLink() || !inboxLstat.isDirectory() || inboxLstat.dev !== inboxStat.dev || inboxLstat.ino !== inboxStat.ino) {
        throw taggedWikiError('wiki_root_changed', 'Refusing to write into replaced or symlinked inbox directory');
      }
      const realInbox = canonicalWikiRealpath(inboxPath);
      if (!sameCanonicalWikiPath(realInbox, inboxPath) || !isPathInsideRoot(realInbox, canonicalRoot)) {
        throw taggedWikiError('wiki_root_changed', 'Wiki inbox resolves outside pinned wiki root');
      }
    };
    verifyPinnedDirs();

    // Residual Darwin TOCTOU boundary: Node/Bun lacks native openat/linkat (avoiding fragile FFI);
    // Linux anchors via /proc/self/fd/<fd>, while Darwin relies on O_NOFOLLOW plus pre/post fstat dev+ino checks.
    // Cross-process recovery intentionally avoids persisting dev/ino because they change across remounts/reboots.
    const inboxAnchor = process.platform === 'linux' ? `/proc/self/fd/${inboxFd}` : inboxPath;
    const openFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag;

    // Stage full note content to an exclusive 0o600 temp file inside verified inboxDir,
    // then publish atomically via hard link + unlink so readers never see partial writes
    // and concurrent writers never overwrite each other.
    const tmpName = `.tmp-inbox-${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    const tmpAnchoredPath = join(inboxAnchor, tmpName);
    const tmpLogicalPath = join(inboxPath, tmpName);
    let tmpStat: Stats | undefined;
    const safeCleanupTmp = (): void => {
      try {
        verifyPinnedDirs();
        const st = lstatSync(tmpAnchoredPath);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          (!tmpStat || (st.dev === tmpStat.dev && st.ino === tmpStat.ino))
        ) {
          unlinkSync(tmpAnchoredPath);
        }
      } catch {
        // Directory identity changed or temp file already removed/replaced:
        // skip cleanup rather than unlinking inside an unverified directory.
      }
    };

    const tmpFd = openSync(tmpAnchoredPath, openFlags, 0o600);
    try {
      tmpStat = fstatSync(tmpFd);
      writeFileSync(tmpFd, rendered.content, 'utf8');
      fsyncSync(tmpFd);
    } catch (writeErr) {
      closeSync(tmpFd);
      safeCleanupTmp();
      throw writeErr;
    }
    closeSync(tmpFd);

    const publishLink = opts?.publishLink ?? linkSync;
    const useLogicalPublishPaths = typeof opts?.publishLink === 'function' && !opts.expectedRoot;
    let lastError: unknown;
    try {
      verifyPinnedDirs();
      opts?.beforePublish?.({ inboxDir: inboxPath, tmpPath: tmpLogicalPath });
      for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt += 1) {
        const filename =
          attempt === 0
            ? `${rendered.baseStem}.md`
            : `${rendered.baseStem}-${randomBytes(3).toString('hex')}.md`;
        const candidateAnchoredPath = join(inboxAnchor, filename);
        const candidateLogicalPath = join(inboxPath, filename);

        verifyPinnedDirs();
        const liveTmp = lstatSync(tmpAnchoredPath);
        if (
          liveTmp.isSymbolicLink() ||
          !liveTmp.isFile() ||
          (tmpStat && (liveTmp.dev !== tmpStat.dev || liveTmp.ino !== tmpStat.ino))
        ) {
          throw taggedWikiError('wiki_root_changed', 'Staged wiki inbox temp file changed before publish');
        }

        try {
          publishLink(
            useLogicalPublishPaths ? tmpLogicalPath : tmpAnchoredPath,
            useLogicalPublishPaths ? candidateLogicalPath : candidateAnchoredPath,
          );
          return {
            path: candidateLogicalPath,
            filename,
            lineCount: rendered.lineCount,
            truncated: rendered.truncated,
            contentSha256: rendered.sha256,
          };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') {
            lastError = err;
            continue;
          }
          if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
            throw new Error(
              `Unable to atomically publish inbox note via hard link (${code}); `
              + 'the wiki inbox filesystem must support hard links for safe zero-conflict writes',
            );
          }
          throw err;
        }
      }
    } finally {
      safeCleanupTmp();
    }

    throw taggedWikiError(
      'slug_exhausted',
      `Unable to allocate unique inbox note filename for "${rendered.baseStem}" after ${MAX_COLLISION_ATTEMPTS} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  } finally {
    if (inboxFd !== undefined) closeSync(inboxFd);
    closeSync(rootFd);
  }
}

interface L1Candidate {
  readonly isFormal: boolean;
  readonly tag: string;
  readonly relPath: string;
  readonly summary: string;
  readonly status: WikiPageStatus;
  readonly supersededBy: string;
  readonly aliasesLower: readonly string[];
  readonly stemLower: string;
  readonly entityLower: string;
  readonly titleLower: string;
  readonly pathLower: string;
  readonly summaryLower: string;
}

const STATUS_RANK: Readonly<Record<WikiPageStatus, number>> = {
  active: 0,
  deprecated: 1,
  superseded: 2,
};

function parseOptionalStatus(raw: unknown): WikiPageStatus {
  if (typeof raw === 'string' && (WIKI_PAGE_STATUSES as readonly string[]).includes(raw)) {
    return raw as WikiPageStatus;
  }
  return 'active';
}

function parseOptionalAliasesLower(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const normalized = sanitizeSingleLine(entry).toLowerCase();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    aliases.push(normalized);
  }
  return aliases;
}

function collectSafeMarkdownUnder(
  dirAbs: string,
  canonicalRoot: string,
): Array<{ absPath: string; relPath: string }> {
  const dirStat = tryLstat(dirAbs);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

  const results: Array<{ absPath: string; relPath: string }> = [];
  const visitedDirs = new Set<string>([canonicalRoot]);
  try {
    const realStart = realpathSync(dirAbs);
    if (!isPathInsideRoot(realStart, canonicalRoot)) return [];
    visitedDirs.add(realStart);
  } catch {
    return [];
  }

  const visit = (currentDir: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      compareAscii(a.name, b.name),
    );
    for (const entry of entries) {
      // Skip ALL symlinks inside the wiki (consistent with lintCompiledWiki & pointer.ts).
      if (entry.isSymbolicLink()) continue;
      const absPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        try {
          const realChild = realpathSync(absPath);
          if (isPathInsideRoot(realChild, canonicalRoot) && !visitedDirs.has(realChild)) {
            visitedDirs.add(realChild);
            visit(absPath);
          }
        } catch {
          continue;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push({ absPath, relPath: toPosix(relative(canonicalRoot, absPath)) });
      }
    }
  };

  visit(dirAbs);
  results.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return results;
}

function extractFirstHeading(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const match = /^#\s+(.+)$/.exec(line.trim());
    if (match && match[1]) {
      return sanitizeSingleLine(match[1]);
    }
  }
  return '';
}

function tokenizeForMatch(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/u)
      .filter((token) => token.length > 0),
  );
}

function scoreCandidate(candidate: L1Candidate, entities: readonly string[]): number {
  if (entities.length === 0) return 0;
  const tokens = tokenizeForMatch(
    `${candidate.stemLower} ${candidate.titleLower} ${candidate.entityLower} ${candidate.aliasesLower.join(' ')}`,
  );
  let score = 0;
  for (const entity of entities) {
    if (
      candidate.stemLower === entity ||
      (candidate.entityLower.length > 0 && candidate.entityLower === entity) ||
      candidate.titleLower === entity ||
      candidate.aliasesLower.includes(entity)
    ) {
      score += 100;
    } else if (tokens.has(entity)) {
      score += 80;
    } else if (
      candidate.pathLower.includes(entity) ||
      candidate.titleLower.includes(entity) ||
      (candidate.entityLower.length > 0 && candidate.entityLower.includes(entity)) ||
      candidate.aliasesLower.some((alias) => alias.includes(entity))
    ) {
      score += 50;
    } else if (candidate.summaryLower.includes(entity)) {
      score += 20;
    }
  }
  return score;
}

function resolveFiniteLimit(
  rawValue: number | undefined,
  defaultValue: number,
  hardMax: number,
): number {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return defaultValue;
  }
  return Math.min(hardMax, Math.max(0, Math.floor(rawValue)));
}

/**
 * Renders compact L1 pointer lines (`[type] relative/path.md — summary`) from
 * formal pages' frontmatter and pending `inbox/*.md` titles, ranking entries
 * matching `relevantEntities` first while strictly respecting `maxLines` (default 200)
 * and UTF-8 `maxBytes` (default 1600).
 */
function readStoreFileWithOptionalLimit(absPath: string, maxFileBytes: number | undefined): string | undefined {
  if (maxFileBytes === undefined) {
    return readFileSync(absPath, 'utf8');
  }
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxFileBytes) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxFileBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const remaining = maxFileBytes + 1 - total;
      const n = readSync(fd, scratch, 0, Math.min(chunkSize, remaining), null);
      if (n <= 0) break;
      total += n;
      if (total > maxFileBytes) return undefined;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function renderWikiL1Index(
  wikiDir: string,
  opts?: { maxLines?: number; maxBytes?: number; relevantEntities?: readonly string[]; maxFileBytes?: number },
): string[] {
  const maxLines = resolveFiniteLimit(
    opts?.maxLines,
    WIKI_L1_DEFAULT_MAX_LINES,
    WIKI_L1_HARD_MAX_LINES,
  );
  const maxBytes = resolveFiniteLimit(
    opts?.maxBytes,
    RENDER_L1_DEFAULT_MAX_BYTES,
    WIKI_L1_HARD_MAX_BYTES,
  );
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : undefined;
  if (maxLines === 0 || maxBytes === 0) {
    return [];
  }

  const root = validateWikiDirArg(wikiDir);
  if (!existsSync(root)) return [];

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
    if (!statSync(canonicalRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  const candidates: L1Candidate[] = [];

  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    const expectedType = WIKI_DIR_TO_PAGE_TYPE[dirName]!;
    const dirAbs = join(canonicalRoot, dirName);
    for (const file of collectSafeMarkdownUnder(dirAbs, canonicalRoot)) {
      const content = readStoreFileWithOptionalLimit(file.absPath, maxFileBytes);
      if (content === undefined) continue;
      const parsed = parseWikiFrontmatter(content);
      const fm = parsed.ok ? parsed.data : undefined;
      const stem = basename(file.relPath, '.md');
      const rawType = fm?.type;
      const pageType: WikiPageType =
        typeof rawType === 'string' && (WIKI_PAGE_TYPES as readonly string[]).includes(rawType)
          ? (rawType as WikiPageType)
          : expectedType;
      const title =
        sanitizeSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
      const summary = sanitizeSingleLine(fm?.summary) || title;
      const status = parseOptionalStatus(fm?.status);
      const supersededBy =
        status === 'superseded' ? sanitizeSingleLine(fm?.superseded_by) : '';
      const aliasesLower = parseOptionalAliasesLower(fm?.aliases);

      candidates.push({
        isFormal: true,
        tag: pageType,
        relPath: file.relPath,
        summary,
        status,
        supersededBy,
        aliasesLower,
        stemLower: stem.toLowerCase(),
        entityLower: '',
        titleLower: title.toLowerCase(),
        pathLower: file.relPath.toLowerCase(),
        summaryLower: summary.toLowerCase(),
      });
    }
  }

  const inboxDir = join(canonicalRoot, 'inbox');
  for (const file of collectSafeMarkdownUnder(inboxDir, canonicalRoot)) {
    if (file.relPath.toLowerCase() === 'inbox/readme.md') continue;
    const content = readStoreFileWithOptionalLimit(file.absPath, maxFileBytes);
    if (content === undefined) continue;
    const parsed = parseWikiFrontmatter(content);
    const fm = parsed.ok ? parsed.data : undefined;
    const stem = basename(file.relPath, '.md');
    const title =
      sanitizeSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
    const entity = sanitizeSingleLine(fm?.entity);

    candidates.push({
      isFormal: false,
      tag: 'inbox',
      relPath: file.relPath,
      summary: title,
      status: 'active',
      supersededBy: '',
      aliasesLower: [],
      stemLower: stem.toLowerCase(),
      entityLower: entity.toLowerCase(),
      titleLower: title.toLowerCase(),
      pathLower: file.relPath.toLowerCase(),
      summaryLower: title.toLowerCase(),
    });
  }

  const normalizedEntities = (opts?.relevantEntities ?? [])
    .map((entry) => sanitizeSingleLine(entry).toLowerCase())
    .filter((entry) => entry.length > 0);

  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: scoreCandidate(candidate, normalizedEntities),
    }))
    .sort((a, b) => {
      const aMatched = a.score > 0;
      const bMatched = b.score > 0;
      if (aMatched !== bMatched) return aMatched ? -1 : 1;
      if (a.candidate.isFormal !== b.candidate.isFormal) {
        return a.candidate.isFormal ? -1 : 1;
      }
      if (b.score !== a.score) return b.score - a.score;
      const statusDiff = STATUS_RANK[a.candidate.status] - STATUS_RANK[b.candidate.status];
      if (statusDiff !== 0) return statusDiff;
      return compareAscii(a.candidate.relPath, b.candidate.relPath);
    });

  const lines: string[] = [];
  let usedBytes = 0;

  for (const { candidate } of ranked) {
    if (lines.length >= maxLines) break;
    const separatorBytes = lines.length > 0 ? 1 : 0; // '\n'
    const remainingBytes = maxBytes - usedBytes - separatorBytes;
    if (remainingBytes <= 0) break;

    const statusTag = formatWikiStatusPrefix(candidate.status, candidate.supersededBy);
    const displaySummary = `${statusTag}${candidate.summary}`;
    const prefix = `[${candidate.tag}] ${candidate.relPath} — `;
    const fullLine = `${prefix}${displaySummary}`;
    const fullBytes = Buffer.byteLength(fullLine, 'utf8');

    if (fullBytes <= remainingBytes) {
      lines.push(fullLine);
      usedBytes += separatorBytes + fullBytes;
      continue;
    }

    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    const ellipsis = '…';
    const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
    if (prefixBytes + ellipsisBytes <= remainingBytes) {
      const budgetForSummary = remainingBytes - prefixBytes - ellipsisBytes;
      const { text: clippedSummary } = truncateUtf8Bytes(displaySummary, budgetForSummary);
      const clippedLine = `${prefix}${clippedSummary}${ellipsis}`;
      const clippedBytes = Buffer.byteLength(clippedLine, 'utf8');
      if (clippedBytes <= remainingBytes) {
        lines.push(clippedLine);
        usedBytes += separatorBytes + clippedBytes;
      }
    }
    break;
  }

  return lines;
}

interface CompiledIndexPage {
  readonly relPath: string;
  readonly type: WikiPageType;
  readonly title: string;
  readonly summary: string;
  readonly status: WikiPageStatus;
  readonly supersededBy: string;
  readonly aliases: readonly string[];
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, '\\$1');
}

function escapeInlineCodeToken(text: string): string {
  return text.replace(/`/g, "'");
}

function parseOptionalAliasesDisplay(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = sanitizeSingleLine(entry);
    if (cleaned.length === 0) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push(cleaned);
  }
  return aliases;
}

function formatFormalIndexLine(page: CompiledIndexPage, summaryOverride?: string): string {
  const escapedTitle = escapeMarkdownLinkText(page.title);
  const statusTag =
    page.status === 'superseded'
      ? page.supersededBy
        ? `[superseded -> ${page.supersededBy}] `
        : '[superseded] '
      : page.status === 'deprecated'
        ? '[deprecated] '
        : '';
  const summaryText = summaryOverride !== undefined ? summaryOverride : `${statusTag}${page.summary}`;
  if (summaryText.length === 0) {
    return `- [${escapedTitle}](${page.relPath})`;
  }
  return `- [${escapedTitle}](${page.relPath}) — ${summaryText}`;
}

function renderStructuredIndexDoc(opts: {
  heading: string;
  lexiconLines: readonly string[];
  commitmentLines: readonly string[];
  domainLines: readonly string[];
  retiredLines: readonly string[];
  includeLexicon: boolean;
  compact: boolean;
}): string {
  const out: string[] = [opts.heading];
  if (opts.compact) {
    out.push(...opts.commitmentLines, ...opts.domainLines, ...opts.retiredLines);
    return `${out.join('\n')}\n`;
  }

  if (opts.includeLexicon && opts.lexiconLines.length > 0) {
    out.push('', '## Private Lexicon & Aliases', '', ...opts.lexiconLines);
  }
  if (opts.commitmentLines.length > 0) {
    out.push('', '## Active Commitments & Constraints', '', ...opts.commitmentLines);
  }
  if (opts.domainLines.length > 0) {
    out.push('', '## Domain Knowledge Pointers', '', ...opts.domainLines);
  }
  if (opts.retiredLines.length > 0) {
    out.push('', '## Retired & Superseded', '', ...opts.retiredLines);
  }
  return `${out.join('\n')}\n`;
}

/**
 * Compiles a deterministic, Gate-2-bijection-compliant three-section L1 `index.md`
 * from formal pages' frontmatter:
 * 1. Private Lexicon & Aliases (plain-text backtick routing table; zero duplicate Markdown links)
 * 2. Active Commitments & Constraints (`decision` / `preference` active pages)
 * 3. Domain Knowledge Pointers (`entity` / `topic` / `pattern` active pages + retired subsection)
 *
 * Strictly enforces `maxLines` (<= 200) and UTF-8 `maxBytes` (<= 16 KiB). Gracefully
 * sheds the optional lexicon and section spacing before clipping summaries; fails closed
 * with `index_capacity_exceeded` if bare formal links cannot fit within the hard budget.
 */
export function compileWikiIndexMarkdown(
  wikiDir: string,
  opts?: {
    write?: boolean;
    maxLines?: number;
    maxBytes?: number;
    heading?: string;
    maxFileBytes?: number;
  },
): WikiBuildIndexResult {
  const maxLines = resolveFiniteLimit(
    opts?.maxLines,
    WIKI_L1_DEFAULT_MAX_LINES,
    WIKI_L1_HARD_MAX_LINES,
  );
  const maxBytes = resolveFiniteLimit(
    opts?.maxBytes,
    WIKI_L1_HARD_MAX_BYTES,
    WIKI_L1_HARD_MAX_BYTES,
  );
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : undefined;

  const canonicalRoot = ensureSafeWikiRootDir(wikiDir, false);
  if (!canonicalRoot) {
    throw new Error(`Wiki directory does not exist: ${resolve(wikiDir)}`);
  }

  const rawHeading = sanitizeSingleLine(opts?.heading);
  const heading = rawHeading.length > 0
    ? (rawHeading.startsWith('#') ? rawHeading : `# ${rawHeading}`)
    : '# Compiled Wiki Index';

  const pages: CompiledIndexPage[] = [];
  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    const expectedType = WIKI_DIR_TO_PAGE_TYPE[dirName]!;
    const dirAbs = join(canonicalRoot, dirName);
    for (const file of collectSafeMarkdownUnder(dirAbs, canonicalRoot)) {
      const content = readStoreFileWithOptionalLimit(file.absPath, maxFileBytes);
      if (content === undefined) continue;
      const parsed = parseWikiFrontmatter(content);
      const fm = parsed.ok ? parsed.data : undefined;
      const stem = basename(file.relPath, '.md');
      const rawType = fm?.type;
      const pageType: WikiPageType =
        typeof rawType === 'string' && (WIKI_PAGE_TYPES as readonly string[]).includes(rawType)
          ? (rawType as WikiPageType)
          : expectedType;
      const title =
        sanitizeSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
      const summary = sanitizeSingleLine(fm?.summary) || title;
      const status = parseOptionalStatus(fm?.status);
      const supersededBy =
        status === 'superseded' ? sanitizeSingleLine(fm?.superseded_by) : '';
      const aliases = parseOptionalAliasesDisplay(fm?.aliases);
      pages.push({
        relPath: file.relPath,
        type: pageType,
        title,
        summary,
        status,
        supersededBy,
        aliases,
      });
    }
  }

  pages.sort((a, b) => compareAscii(a.relPath, b.relPath));

  const activeCommitments = pages.filter(
    (p) => p.status === 'active' && (p.type === 'decision' || p.type === 'preference'),
  );
  const activeDomain = pages.filter(
    (p) => p.status === 'active' && p.type !== 'decision' && p.type !== 'preference',
  );
  const retired = pages
    .filter((p) => p.status !== 'active')
    .sort((a, b) => {
      const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      return rankDiff !== 0 ? rankDiff : compareAscii(a.relPath, b.relPath);
    });

  const lexiconLines: string[] = [];
  for (const page of pages) {
    if (page.status !== 'active' || page.aliases.length === 0) continue;
    const aliasTokens = page.aliases.map((a) => `\`${escapeInlineCodeToken(a)}\``).join(', ');
    lexiconLines.push(`- ${aliasTokens} → \`${escapeInlineCodeToken(page.relPath)}\``);
  }

  const commitmentLines = activeCommitments.map((p) => formatFormalIndexLine(p));
  const domainLines = activeDomain.map((p) => formatFormalIndexLine(p));
  const retiredLines = retired.map((p) => formatFormalIndexLine(p));

  const fitsBudget = (doc: string): boolean =>
    countWikiLines(doc) <= maxLines && Buffer.byteLength(doc, 'utf8') <= maxBytes;

  let lexiconOmitted = false;
  let content = renderStructuredIndexDoc({
    heading,
    lexiconLines,
    commitmentLines,
    domainLines,
    retiredLines,
    includeLexicon: true,
    compact: false,
  });

  if (!fitsBudget(content) && lexiconLines.length > 0) {
    lexiconOmitted = true;
    content = renderStructuredIndexDoc({
      heading,
      lexiconLines,
      commitmentLines,
      domainLines,
      retiredLines,
      includeLexicon: false,
      compact: false,
    });
  }

  if (!fitsBudget(content)) {
    lexiconOmitted = lexiconLines.length > 0;
    content = renderStructuredIndexDoc({
      heading,
      lexiconLines,
      commitmentLines,
      domainLines,
      retiredLines,
      includeLexicon: false,
      compact: true,
    });
  }

  // If compact mode still exceeds byte budget (but fits line budget), deterministically
  // clip summaries while keeping every formal page Markdown link intact for Gate 2 bijection.
  if (countWikiLines(content) <= maxLines && Buffer.byteLength(content, 'utf8') > maxBytes) {
    const orderedPages = [...activeCommitments, ...activeDomain, ...retired];
    const bareLines = orderedPages.map((p) => formatFormalIndexLine(p, ''));
    const bareDoc = `${[heading, ...bareLines].join('\n')}\n`;
    const bareBytes = Buffer.byteLength(bareDoc, 'utf8');
    if (bareBytes <= maxBytes && orderedPages.length > 0) {
      const sepBytes = Buffer.byteLength(' — …', 'utf8');
      const perPageExtra = Math.floor((maxBytes - bareBytes) / orderedPages.length);
      const clippedLines = orderedPages.map((p) => {
        if (perPageExtra <= sepBytes) return formatFormalIndexLine(p, '');
        const fullLine = formatFormalIndexLine(p);
        const bareLine = formatFormalIndexLine(p, '');
        if (Buffer.byteLength(fullLine, 'utf8') - Buffer.byteLength(bareLine, 'utf8') <= perPageExtra) {
          return fullLine;
        }
        const statusTag =
          p.status === 'superseded'
            ? p.supersededBy
              ? `[superseded -> ${p.supersededBy}] `
              : '[superseded] '
            : p.status === 'deprecated'
              ? '[deprecated] '
              : '';
        const { text: clipped } = truncateUtf8Bytes(`${statusTag}${p.summary}`, perPageExtra - sepBytes);
        return clipped.length > 0 ? formatFormalIndexLine(p, `${clipped}…`) : bareLine;
      });
      content = `${[heading, ...clippedLines].join('\n')}\n`;
    }
  }

  const lineCount = countWikiLines(content);
  const byteCount = Buffer.byteLength(content, 'utf8');
  if (lineCount > maxLines || byteCount > maxBytes) {
    throw taggedWikiError(
      'index_capacity_exceeded',
      `Compiled index exceeds budget (${lineCount}/${maxLines} lines, ${byteCount}/${maxBytes} bytes for ${pages.length} formal pages)`,
    );
  }

  let lint: WikiLintReport | undefined;
  const written = opts?.write === true;
  if (written) {
    writeFileAtomicallyNoFollow(canonicalRoot, 'index.md', content, true);
    lint = lintCompiledWiki(canonicalRoot);
  }

  return {
    root: canonicalRoot,
    content,
    written,
    lineCount,
    byteCount,
    formalPages: pages.length,
    aliasEntries: lexiconOmitted ? 0 : lexiconLines.length,
    commitmentsCount: activeCommitments.length,
    retiredCount: retired.length,
    lexiconOmitted,
    ...(lint ? { lint } : {}),
  };
}
