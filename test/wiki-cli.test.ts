import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WIKI_SESSION_BLOCKED_ERROR,
  executeWikiCommand,
  parseWikiCommandArgs,
  runWikiCommand,
} from '../src/cli/wiki-command.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-wiki-cli-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureRun(
  args: readonly string[],
  opts?: { isBlockedInSession?: boolean; now?: () => Date },
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return runWikiCommand(args, {
    ...opts,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  }).then(code => ({ code, stdout, stderr }));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseWikiCommandArgs', () => {
  it('parses help forms cleanly', () => {
    expect(parseWikiCommandArgs([])).toEqual({ action: 'help' });
    expect(parseWikiCommandArgs(['help'])).toEqual({ action: 'help' });
    expect(parseWikiCommandArgs(['--help'])).toEqual({ action: 'help' });
    expect(parseWikiCommandArgs(['-h'])).toEqual({ action: 'help' });
    expect(parseWikiCommandArgs(['init', '--help'])).toEqual({ action: 'help' });
    expect(parseWikiCommandArgs(['lint', '/tmp/w', '-h'])).toEqual({ action: 'help' });
  });

  it('parses valid init, inbox, lint, and index arguments', () => {
    expect(parseWikiCommandArgs(['init', '/tmp/my-wiki'])).toEqual({
      action: 'init',
      wikiDir: '/tmp/my-wiki',
      overwrite: false,
      json: false,
    });

    expect(
      parseWikiCommandArgs(['init', '/tmp/team-wiki', '--template', 'team', '--overwrite', '--json']),
    ).toEqual({
      action: 'init',
      wikiDir: '/tmp/team-wiki',
      template: 'team',
      overwrite: true,
      json: true,
    });

    expect(parseWikiCommandArgs(['init', '--template=research', '/tmp/r-wiki'])).toEqual({
      action: 'init',
      wikiDir: '/tmp/r-wiki',
      template: 'research',
      overwrite: false,
      json: false,
    });

    expect(
      parseWikiCommandArgs([
        'inbox',
        '/tmp/team-wiki',
        '--source',
        'feishu-chat',
        '--entity',
        'service:billing',
        '--title',
        'Adopt idempotent retries',
        '--body',
        'Line 1\n- Bullet 2',
        '--kind',
        'decision',
        '--ref',
        'pr:101',
        '--ref',
        'doc:arch-2',
        '--confidence',
        'high',
        '--json',
      ]),
    ).toEqual({
      action: 'inbox',
      wikiDir: '/tmp/team-wiki',
      source: 'feishu-chat',
      entity: 'service:billing',
      title: 'Adopt idempotent retries',
      body: 'Line 1\n- Bullet 2',
      kind: 'decision',
      refs: ['pr:101', 'doc:arch-2'],
      confidence: 'high',
      json: true,
    });

    expect(parseWikiCommandArgs(['lint', '/tmp/team-wiki'])).toEqual({
      action: 'lint',
      wikiDir: '/tmp/team-wiki',
      strictPrivacy: true,
      json: false,
    });

    expect(parseWikiCommandArgs(['lint', '/tmp/team-wiki', '--no-strict-privacy', '--json'])).toEqual({
      action: 'lint',
      wikiDir: '/tmp/team-wiki',
      strictPrivacy: false,
      json: true,
    });

    expect(
      parseWikiCommandArgs([
        'index',
        '/tmp/team-wiki',
        '--entity',
        'service:billing',
        '--entity',
        'project:atlas',
        '--max-lines',
        '200',
        '--max-bytes',
        '16384',
        '--json',
      ]),
    ).toEqual({
      action: 'index',
      wikiDir: '/tmp/team-wiki',
      relevantEntities: ['service:billing', 'project:atlas'],
      maxLines: 200,
      maxBytes: 16384,
      json: true,
    });

    // Free-text content flags accept values starting with `--` (e.g. Markdown horizontal rules)
    expect(
      parseWikiCommandArgs([
        'inbox',
        '/tmp/team-wiki',
        '--source',
        'notes',
        '--entity',
        'topic:markdown',
        '--title',
        '--draft heading',
        '--body',
        '---\nsection',
        '--ref',
        '--ref-id',
      ]),
    ).toEqual({
      action: 'inbox',
      wikiDir: '/tmp/team-wiki',
      source: 'notes',
      entity: 'topic:markdown',
      title: '--draft heading',
      body: '---\nsection',
      refs: ['--ref-id'],
      json: false,
    });
  });

  it('rejects unknown subcommands, missing required args, invalid values, and cross-subcommand flags', () => {
    expect(() => parseWikiCommandArgs(['unknown', '/tmp/w'])).toThrow(/unknown wiki subcommand/);
    expect(() => parseWikiCommandArgs(['init'])).toThrow(/requires <dir>/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/a', '/tmp/b'])).toThrow(/unexpected positional/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--template', 'invalid'])).toThrow(/--template/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--no-strict-privacy'])).toThrow(/only valid for lint/);
    expect(() => parseWikiCommandArgs(['lint', '/tmp/w', '--overwrite'])).toThrow(/only valid for init/);
    expect(() => parseWikiCommandArgs(['lint', '/tmp/w', '--entity', 'x'])).toThrow(/only valid for inbox or index/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--template', 'team'])).toThrow(/only valid for init/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-lines', '0'])).toThrow(/--max-lines/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-lines', '201'])).toThrow(/--max-lines/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-lines', 'abc'])).toThrow(/--max-lines/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-bytes', '0'])).toThrow(/--max-bytes/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-bytes', '16'])).toThrow(/--max-bytes/);
    expect(() => parseWikiCommandArgs(['index', '/tmp/w', '--max-bytes', '16385'])).toThrow(/--max-bytes/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--bogus'])).toThrow(/unknown wiki argument/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '-z'])).toThrow(/unknown wiki argument/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--template'])).toThrow(/requires a value/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--template', '--json'])).toThrow(/requires a value/);
    expect(() => parseWikiCommandArgs(['init', '/tmp/w', '--template='])).toThrow(/requires a value/);
    expect(() =>
      parseWikiCommandArgs(['inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body']),
    ).toThrow(/--body requires a value/);

    // Missing required inbox fields
    expect(() =>
      parseWikiCommandArgs(['inbox', '/tmp/w', '--entity', 'e', '--title', 't', '--body', 'b']),
    ).toThrow(/--source/);
    expect(() =>
      parseWikiCommandArgs(['inbox', '/tmp/w', '--source', 's', '--title', 't', '--body', 'b']),
    ).toThrow(/--entity/);
    expect(() =>
      parseWikiCommandArgs(['inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--body', 'b']),
    ).toThrow(/--title/);
    expect(() =>
      parseWikiCommandArgs(['inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't']),
    ).toThrow(/--body/);

    // Invalid enum / bounded text checks
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body', 'b', '--kind', 'bogus',
      ]),
    ).toThrow(/--kind/);
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body', 'b', '--confidence', 'ultra',
      ]),
    ).toThrow(/--confidence/);
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's\ninjected', '--entity', 'e', '--title', 't', '--body', 'b',
      ]),
    ).toThrow(/single-line/);
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body', '   ',
      ]),
    ).toThrow(/--body/);
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body', `a\0b`,
      ]),
    ).toThrow(/--body/);
    expect(() =>
      parseWikiCommandArgs([
        'inbox', '/tmp/w', '--source', 's', '--entity', 'e', '--title', 't', '--body', 'x'.repeat(20_000),
      ]),
    ).toThrow(/--body/);
  });
});

describe('runWikiCommand end-to-end', () => {
  it('prints usage and exits 0 for --help / help even inside a blocked session', async () => {
    const res1 = await captureRun(['--help']);
    expect(res1.code).toBe(0);
    expect(res1.stdout.join('\n')).toContain('botmux wiki init');
    expect(res1.stderr).toEqual([]);

    const res2 = await captureRun(['help'], { isBlockedInSession: true });
    expect(res2.code).toBe(0);
    expect(res2.stdout.join('\n')).toContain('botmux wiki lint');
  });

  it('runs init -> inbox -> lint (pass & fail) -> index (ranking + --json)', async () => {
    const base = makeTempDir();
    const wikiDir = join(base, 'team-wiki');
    const fixedNow = () => new Date('2026-12-16T08:30:00.000Z');

    // 1. init --template team --json
    const initRes = await captureRun(['init', wikiDir, '--template', 'team', '--json'], { now: fixedNow });
    expect(initRes.code).toBe(0);
    expect(initRes.stderr).toEqual([]);
    const initJson = JSON.parse(initRes.stdout.join('\n')) as {
      ok: boolean;
      root: string;
      template: string;
      createdFiles: string[];
      lint: { ok: boolean; errors: string[] };
    };
    expect(initJson.ok).toBe(true);
    expect(initJson.template).toBe('team');
    expect(initJson.lint.ok).toBe(true);
    expect(existsSync(join(wikiDir, 'SCHEMA.md'))).toBe(true);
    expect(existsSync(join(wikiDir, 'index.md'))).toBe(true);

    // 2. inbox with repeatable --ref and --confidence
    const inboxRes = await captureRun(
      [
        'inbox',
        wikiDir,
        '--source',
        'meeting-notes',
        '--entity',
        'service:gateway',
        '--title',
        'Prefer idempotent webhook delivery',
        '--body',
        'Confirmed retry policy with exponential backoff and dedup key.',
        '--kind',
        'decision',
        '--ref',
        'meeting:2026-12-16',
        '--ref',
        'pr:420',
        '--confidence',
        'high',
        '--json',
      ],
      { now: fixedNow },
    );
    expect(inboxRes.code).toBe(0);
    const inboxJson = JSON.parse(inboxRes.stdout.join('\n')) as {
      ok: boolean;
      path: string;
      filename: string;
      lineCount: number;
    };
    expect(inboxJson.ok).toBe(true);
    expect(existsSync(inboxJson.path)).toBe(true);
    const noteText = readFileSync(inboxJson.path, 'utf8');
    expect(noteText).toContain('Prefer idempotent webhook delivery');
    expect(noteText).toContain('meeting:2026-12-16');
    expect(noteText).toContain('pr:420');

    // 3. lint passes with exit code 0
    const lintPass = await captureRun(['lint', wikiDir, '--json']);
    expect(lintPass.code).toBe(0);
    const lintPassJson = JSON.parse(lintPass.stdout.join('\n')) as {
      ok: boolean;
      errors: string[];
      stats: { inboxNotes: number };
    };
    expect(lintPassJson.ok).toBe(true);
    expect(lintPassJson.errors).toEqual([]);
    expect(lintPassJson.stats.inboxNotes).toBeGreaterThanOrEqual(1);

    // 4. Add two valid formal pages + index entries and verify index ranking with --entity
    writeFileSync(
      join(wikiDir, 'entities', 'alpha.md'),
      [
        '---',
        'title: Alpha Service',
        'type: entity',
        'updated: 2026-12-16',
        'summary: Core ingress routing component',
        '---',
        '',
        '# Alpha Service',
        '',
        'Handles ingress requests.',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(wikiDir, 'entities', 'zebra.md'),
      [
        '---',
        'title: Zebra Billing',
        'type: entity',
        'updated: 2026-12-16',
        'summary: Usage metering and settlement pipeline',
        '---',
        '',
        '# Zebra Billing',
        '',
        'Handles usage metering.',
        '',
      ].join('\n'),
      'utf8',
    );
    const currentIndex = readFileSync(join(wikiDir, 'index.md'), 'utf8');
    writeFileSync(
      join(wikiDir, 'index.md'),
      `${currentIndex.trimEnd()}\n`
        + `- [Alpha Service](entities/alpha.md) — Core ingress routing component\n`
        + `- [Zebra Billing](entities/zebra.md) — Usage metering and settlement pipeline\n`,
      'utf8',
    );

    const lintAfterPages = await captureRun(['lint', wikiDir]);
    expect(lintAfterPages.code).toBe(0);
    expect(lintAfterPages.stdout.join('\n')).toContain('PASS');

    const indexJsonRes = await captureRun([
      'index',
      wikiDir,
      '--entity',
      'zebra',
      '--max-lines',
      '20',
      '--max-bytes',
      '4096',
      '--json',
    ]);
    expect(indexJsonRes.code).toBe(0);
    const indexPayload = JSON.parse(indexJsonRes.stdout.join('\n')) as {
      ok: boolean;
      lines: string[];
      lineCount: number;
    };
    expect(indexPayload.ok).toBe(true);
    expect(indexPayload.lineCount).toBe(indexPayload.lines.length);
    const zebraPos = indexPayload.lines.findIndex(line => line.includes('zebra.md'));
    const alphaPos = indexPayload.lines.findIndex(line => line.includes('alpha.md'));
    expect(zebraPos).toBeGreaterThanOrEqual(0);
    expect(alphaPos).toBeGreaterThanOrEqual(0);
    expect(zebraPos).toBeLessThan(alphaPos);

    const indexPlainRes = await captureRun(['index', wikiDir, '--max-lines', '5']);
    expect(indexPlainRes.code).toBe(0);
    expect(indexPlainRes.stdout.join('\n').split('\n').length).toBeLessThanOrEqual(5);

    // 5. Privacy lint toggle: private IM id fails default strict lint (exit 1) and passes with --no-strict-privacy (exit 0)
    writeFileSync(
      join(wikiDir, 'entities', 'alpha.md'),
      [
        '---',
        'title: Alpha Service',
        'type: entity',
        'updated: 2026-12-16',
        'summary: Core ingress routing component',
        '---',
        '',
        '# Alpha Service',
        '',
        'Owner ref: ou_test1234567890ab',
        '',
      ].join('\n'),
      'utf8',
    );
    const strictFail = await captureRun(['lint', wikiDir, '--json']);
    expect(strictFail.code).toBe(1);
    const strictFailJson = JSON.parse(strictFail.stdout.join('\n')) as { ok: boolean; errors: string[] };
    expect(strictFailJson.ok).toBe(false);
    expect(strictFailJson.errors.length).toBeGreaterThan(0);

    const relaxedPass = await captureRun(['lint', wikiDir, '--no-strict-privacy', '--json']);
    expect(relaxedPass.code).toBe(0);
    expect((JSON.parse(relaxedPass.stdout.join('\n')) as { ok: boolean }).ok).toBe(true);

    // 6. Structural lint error (orphan page without frontmatter) fails even with --no-strict-privacy
    writeFileSync(join(wikiDir, 'entities', 'orphan.md'), '# Missing frontmatter and unindexed\n', 'utf8');
    const lintFail = await captureRun(['lint', wikiDir, '--no-strict-privacy']);
    expect(lintFail.code).toBe(1);
    expect(lintFail.stdout.join('\n')).toContain('FAIL');
  });

  it('blocks mutating init/inbox when isBlockedInSession is true while permitting read-only lint/index', async () => {
    const base = makeTempDir();
    const freshDir = join(base, 'should-not-create');
    const existingDir = join(base, 'existing-wiki');

    // Prepare a valid wiki from trusted host shell first
    const hostInit = await captureRun(['init', existingDir, '--template', 'personal']);
    expect(hostInit.code).toBe(0);
    const inboxBefore = readdirSync(join(existingDir, 'inbox'));

    // Blocked: init (plain text & --json)
    const blockedInit = await captureRun(['init', freshDir], { isBlockedInSession: true });
    expect(blockedInit.code).toBe(2);
    expect(blockedInit.stderr.join('\n')).toContain(WIKI_SESSION_BLOCKED_ERROR);
    expect(existsSync(freshDir)).toBe(false);

    const blockedInitJson = await captureRun(['init', freshDir, '--json'], { isBlockedInSession: true });
    expect(blockedInitJson.code).toBe(2);
    expect(JSON.parse(blockedInitJson.stdout.join('\n'))).toEqual({
      ok: false,
      error: WIKI_SESSION_BLOCKED_ERROR,
    });
    expect(existsSync(freshDir)).toBe(false);

    // Blocked: inbox
    const blockedInbox = await captureRun(
      [
        'inbox',
        existingDir,
        '--source',
        'agent',
        '--entity',
        'topic:security',
        '--title',
        'Attempt write from sandbox',
        '--body',
        'Should be rejected.',
      ],
      { isBlockedInSession: true },
    );
    expect(blockedInbox.code).toBe(2);
    expect(blockedInbox.stderr.join('\n')).toContain(WIKI_SESSION_BLOCKED_ERROR);
    expect(readdirSync(join(existingDir, 'inbox'))).toEqual(inboxBefore);

    // Direct executeWikiCommand also enforces session block
    const directBlocked = executeWikiCommand(parseWikiCommandArgs(['init', freshDir]), {
      isBlockedInSession: true,
    });
    expect(directBlocked.exitCode).toBe(2);
    expect(existsSync(freshDir)).toBe(false);

    // Allowed: read-only lint and index
    const allowedLint = await captureRun(['lint', existingDir, '--json'], { isBlockedInSession: true });
    expect(allowedLint.code).toBe(0);
    expect((JSON.parse(allowedLint.stdout.join('\n')) as { ok: boolean }).ok).toBe(true);

    const allowedIndex = await captureRun(['index', existingDir, '--json'], { isBlockedInSession: true });
    expect(allowedIndex.code).toBe(0);
    const idxJson = JSON.parse(allowedIndex.stdout.join('\n')) as { ok: boolean; lines: string[] };
    expect(idxJson.ok).toBe(true);
    expect(idxJson.lines.length).toBeGreaterThan(0);
  });

  it('accepts --body starting with --- in inbox and rejects out-of-range --max-lines / --max-bytes with exit code 2', async () => {
    const base = makeTempDir();
    const wikiDir = join(base, 'edge-wiki');
    const fixedNow = () => new Date('2026-12-16T09:00:00.000Z');

    expect((await captureRun(['init', wikiDir, '--template', 'personal'], { now: fixedNow })).code).toBe(0);

    const mdRuleInbox = await captureRun(
      [
        'inbox',
        wikiDir,
        '--source',
        'cli-test',
        '--entity',
        'topic:markdown',
        '--title',
        '--leading-dash-title',
        '--body',
        '---\nsection',
        '--ref',
        '--ref-token',
        '--json',
      ],
      { now: fixedNow },
    );
    expect(mdRuleInbox.code).toBe(0);
    const noteJson = JSON.parse(mdRuleInbox.stdout.join('\n')) as { ok: boolean; path: string };
    expect(noteJson.ok).toBe(true);
    const written = readFileSync(noteJson.path, 'utf8');
    expect(written).toContain('---\nsection');
    expect(written).toContain('--ref-token');

    const overLines = await captureRun(['index', wikiDir, '--max-lines', '201']);
    expect(overLines.code).toBe(2);
    expect(overLines.stderr.join('\n')).toContain('--max-lines');

    const overBytes = await captureRun(['index', wikiDir, '--max-bytes', '16385', '--json']);
    expect(overBytes.code).toBe(2);
    const overBytesJson = JSON.parse(overBytes.stdout.join('\n')) as { ok: boolean; error: string };
    expect(overBytesJson.ok).toBe(false);
    expect(overBytesJson.error).toContain('--max-bytes');
  });

  it('returns exit code 2 on invalid CLI arguments in runWikiCommand', async () => {
    const plainErr = await captureRun(['bogus-subcmd']);
    expect(plainErr.code).toBe(2);
    expect(plainErr.stderr.join('\n')).toContain('unknown wiki subcommand');

    const jsonErr = await captureRun(['init', '--json']);
    expect(jsonErr.code).toBe(2);
    const parsed = JSON.parse(jsonErr.stdout.join('\n')) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('requires <dir>');
  });

  it('supports build-index dry-run, --write, --json, and blocks --write inside a session while allowing read-only preview', async () => {
    const base = makeTempDir();
    const wikiDir = join(base, 'build-idx-wiki');
    expect((await captureRun(['init', wikiDir, '--template', 'team'])).code).toBe(0);

    writeFileSync(
      join(wikiDir, 'decisions', 'rule-1.md'),
      [
        '---',
        'title: "Primary Lease Rule"',
        'type: decision',
        'updated: 2026-12-21',
        'summary: "定时任务跨副本租约防重"',
        'aliases:',
        '  - "lease-rule"',
        'status: active',
        '---',
        '',
        '# Primary Lease Rule',
        '',
      ].join('\n'),
      'utf8',
    );

    expect(parseWikiCommandArgs(['build-index', wikiDir, '--write', '--max-lines', '150', '--json'])).toEqual({
      action: 'build-index',
      wikiDir,
      write: true,
      maxLines: 150,
      json: true,
    });
    expect(() => parseWikiCommandArgs(['lint', wikiDir, '--write'])).toThrow(/only valid for build-index/);

    // Read-only preview is allowed even inside a blocked session and does not mutate index.md.
    const indexBefore = readFileSync(join(wikiDir, 'index.md'), 'utf8');
    const previewRes = await captureRun(['build-index', wikiDir, '--json'], { isBlockedInSession: true });
    expect(previewRes.code).toBe(0);
    const previewJson = JSON.parse(previewRes.stdout.join('\n')) as {
      ok: boolean;
      written: boolean;
      aliasEntries: number;
      content: string;
    };
    expect(previewJson.ok).toBe(true);
    expect(previewJson.written).toBe(false);
    // 2 team starter pages with v2 aliases + 1 added rule-1 page
    expect(previewJson.aliasEntries).toBe(3);
    expect(previewJson.content).toContain('`lease-rule` → `decisions/rule-1.md`');
    expect(readFileSync(join(wikiDir, 'index.md'), 'utf8')).toBe(indexBefore);

    // Mutating --write is strictly blocked inside a session.
    const blockedWrite = await captureRun(['build-index', wikiDir, '--write', '--json'], {
      isBlockedInSession: true,
    });
    expect(blockedWrite.code).toBe(2);
    expect(JSON.parse(blockedWrite.stdout.join('\n'))).toEqual({
      ok: false,
      error: WIKI_SESSION_BLOCKED_ERROR,
    });

    // Host-side --write compiles index.md atomically and passes lint.
    const writeRes = await captureRun(['build-index', wikiDir, '--write', '--json']);
    expect(writeRes.code).toBe(0);
    const writeJson = JSON.parse(writeRes.stdout.join('\n')) as {
      ok: boolean;
      written: boolean;
      lint: { ok: boolean };
    };
    expect(writeJson.ok).toBe(true);
    expect(writeJson.written).toBe(true);
    expect(writeJson.lint.ok).toBe(true);
    expect(readFileSync(join(wikiDir, 'index.md'), 'utf8')).toContain('## Private Lexicon & Aliases');
  });

  it('supports read-only audit subcommand (human + --json + threshold flags + allowed inside session)', async () => {
    const base = makeTempDir();
    const wikiDir = join(base, 'audit-cli-wiki');
    const fixedNow = () => new Date('2026-12-21T00:00:00Z');
    expect((await captureRun(['init', wikiDir, '--template', 'team'], { now: fixedNow })).code).toBe(0);

    expect(
      parseWikiCommandArgs(['audit', wikiDir, '--max-page-lines', '120', '--max-inbox', '5', '--no-strict-privacy', '--json']),
    ).toEqual({
      action: 'audit',
      wikiDir,
      strictPrivacy: false,
      maxPageLines: 120,
      maxInboxBacklog: 5,
      json: true,
    });
    expect(() => parseWikiCommandArgs(['lint', wikiDir, '--max-page-lines', '120'])).toThrow(/only valid for audit/);
    expect(() => parseWikiCommandArgs(['audit', wikiDir, '--max-page-lines', '5'])).toThrow(/between 10 and 10000/);

    // Allowed inside blocked session because audit is strictly read-only.
    const passText = await captureRun(['audit', wikiDir], { isBlockedInSession: true, now: fixedNow });
    expect(passText.code).toBe(0);
    expect(passText.stdout.join('\n')).toContain('Wiki audit: PASS');
    expect(passText.stdout.join('\n')).toContain('active=2');

    // Add an ungrounded + overdue page and verify JSON findings.
    writeFileSync(
      join(wikiDir, 'decisions', 'stale.md'),
      [
        '---',
        'title: "Stale Decision"',
        'type: decision',
        'updated: 2026-12-01',
        'summary: "Needs review"',
        'review_after: 2026-12-10',
        '---',
        '',
        '# Stale Decision',
        '',
      ].join('\n'),
      'utf8',
    );
    expect((await captureRun(['build-index', wikiDir, '--write'])).code).toBe(0);

    const jsonRes = await captureRun(['audit', wikiDir, '--json'], { isBlockedInSession: true, now: fixedNow });
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout.join('\n')) as {
      ok: boolean;
      summary: { overdueReviews: number; ungroundedActivePages: number };
      findings: Array<{ code: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.overdueReviews).toBe(1);
    expect(parsed.summary.ungroundedActivePages).toBe(1);
    expect(parsed.findings.map((f) => f.code)).toContain('overdue_review');
    expect(parsed.findings.map((f) => f.code)).toContain('missing_grounding');

    // Broken wiki fails lint -> audit exits with code 1.
    writeFileSync(join(wikiDir, 'index.md'), '# broken\n', 'utf8');
    const failRes = await captureRun(['audit', wikiDir], { now: fixedNow });
    expect(failRes.code).toBe(1);
    expect(failRes.stdout.join('\n')).toContain('Wiki audit: FAIL');
  });
});
