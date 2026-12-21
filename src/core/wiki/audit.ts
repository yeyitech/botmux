import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { extractWikiFrontmatterV2Fields, lintCompiledWiki, parseWikiFrontmatter } from './linter.js';
import {
  countWikiLines,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_PAGE_DIRS,
  type WikiLintReport,
  type WikiPageStatus,
  type WikiPageType,
} from './types.js';

export const WIKI_AUDIT_DEFAULT_MAX_PAGE_LINES = 200;
export const WIKI_AUDIT_DEFAULT_MAX_INBOX_BACKLOG = 20;
const WIKI_AUDIT_DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

export type WikiAuditFindingCode =
  | 'overdue_review'
  | 'missing_decision_assumptions'
  | 'missing_grounding'
  | 'oversized_page'
  | 'inbox_backlog';

export interface WikiAuditFinding {
  readonly code: WikiAuditFindingCode;
  readonly severity: 'warn' | 'info';
  readonly file?: string;
  readonly message: string;
}

export interface WikiAuditSummary {
  readonly totalFormalPages: number;
  readonly byStatus: Readonly<Record<WikiPageStatus, number>>;
  readonly withAliases: number;
  readonly withOwners: number;
  readonly withScope: number;
  readonly withAssumptions: number;
  readonly overdueReviews: number;
  readonly ungroundedActivePages: number;
  readonly oversizedFormalPages: number;
  readonly inboxBacklog: number;
}

export interface WikiAuditOptions {
  readonly strictPrivacy?: boolean;
  readonly maxFileBytes?: number;
  readonly maxPageLines?: number;
  readonly maxInboxBacklog?: number;
  readonly now?: Date;
}

export interface WikiAuditReport {
  readonly ok: boolean;
  readonly lint: WikiLintReport;
  readonly summary: WikiAuditSummary;
  readonly findings: readonly WikiAuditFinding[];
}

function formatUtcIsoDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function collectFormalFilesSafe(
  canonicalRoot: string,
  relDir: string,
  out: Array<{ relPath: string; absPath: string; pageType: WikiPageType }>,
  pageType: WikiPageType,
): void {
  const absDir = join(canonicalRoot, ...relDir.split('/'));
  let entries;
  try {
    const dirStat = lstatSync(absDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = `${relDir}/${entry.name}`;
    const childAbs = join(absDir, entry.name);
    let childStat;
    try {
      childStat = lstatSync(childAbs);
    } catch {
      continue;
    }
    if (childStat.isSymbolicLink()) continue;
    if (childStat.isDirectory()) {
      collectFormalFilesSafe(canonicalRoot, childRel, out, pageType);
    } else if (childStat.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push({ relPath: childRel, absPath: childAbs, pageType });
    }
  }
}

export function auditCompiledWiki(
  wikiDir: string,
  opts?: WikiAuditOptions,
): WikiAuditReport {
  const nowDate =
    opts?.now instanceof Date && !Number.isNaN(opts.now.getTime())
      ? opts.now
      : new Date();
  const todayIso = formatUtcIsoDate(nowDate);

  const maxPageLines =
    typeof opts?.maxPageLines === 'number' && Number.isFinite(opts.maxPageLines) && opts.maxPageLines > 0
      ? Math.floor(opts.maxPageLines)
      : WIKI_AUDIT_DEFAULT_MAX_PAGE_LINES;
  const maxInboxBacklog =
    typeof opts?.maxInboxBacklog === 'number' && Number.isFinite(opts.maxInboxBacklog) && opts.maxInboxBacklog >= 0
      ? Math.floor(opts.maxInboxBacklog)
      : WIKI_AUDIT_DEFAULT_MAX_INBOX_BACKLOG;
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : WIKI_AUDIT_DEFAULT_MAX_FILE_BYTES;

  const lint = lintCompiledWiki(wikiDir, {
    ...(opts?.strictPrivacy !== undefined ? { strictPrivacy: opts.strictPrivacy } : {}),
    ...(opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
    now: nowDate,
  });

  const byStatus: Record<WikiPageStatus, number> = {
    active: 0,
    deprecated: 0,
    superseded: 0,
  };
  let totalFormalPages = 0;
  let withAliases = 0;
  let withOwners = 0;
  let withScope = 0;
  let withAssumptions = 0;
  let overdueReviews = 0;
  let ungroundedActivePages = 0;
  let oversizedFormalPages = 0;
  const findings: WikiAuditFinding[] = [];

  let canonicalRoot: string | null = null;
  if (existsSync(wikiDir)) {
    try {
      const resolved = realpathSync(wikiDir);
      if (statSync(resolved).isDirectory()) {
        canonicalRoot = resolved;
      }
    } catch {
      canonicalRoot = null;
    }
  }

  if (canonicalRoot) {
    const files: Array<{ relPath: string; absPath: string; pageType: WikiPageType }> = [];
    for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
      const pageType = WIKI_DIR_TO_PAGE_TYPE[dirName];
      if (!pageType) continue;
      collectFormalFilesSafe(canonicalRoot, dirName, files, pageType);
    }

    for (const file of files) {
      let raw: string;
      try {
        const st = lstatSync(file.absPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > maxFileBytes) continue;
        raw = readFileSync(file.absPath, 'utf8');
      } catch {
        continue;
      }

      totalFormalPages += 1;
      const parsed = parseWikiFrontmatter(raw);
      const v2 = extractWikiFrontmatterV2Fields(parsed.ok ? parsed.data : undefined);
      const status: WikiPageStatus = v2.status ?? 'active';
      byStatus[status] += 1;

      const hasAliases = Boolean(v2.aliases && v2.aliases.length > 0);
      const hasOwners = Boolean(v2.owners && v2.owners.length > 0);
      const hasScope = Boolean(v2.scope);
      const hasAssumptions = Boolean(v2.assumptions && v2.assumptions.length > 0);
      const hasReviewAfter = Boolean(v2.review_after);

      if (hasAliases) withAliases += 1;
      if (hasOwners) withOwners += 1;
      if (hasScope) withScope += 1;
      if (hasAssumptions) withAssumptions += 1;

      if (status !== 'active') continue;

      if (v2.review_after && v2.review_after < todayIso) {
        overdueReviews += 1;
        findings.push({
          code: 'overdue_review',
          severity: 'warn',
          file: file.relPath,
          message: `${file.relPath}: review_after (${v2.review_after}) is overdue relative to ${todayIso}`,
        });
      }

      if (file.pageType === 'decision' && !hasAssumptions && !hasReviewAfter) {
        findings.push({
          code: 'missing_decision_assumptions',
          severity: 'info',
          file: file.relPath,
          message: `${file.relPath}: active decision lacks both "assumptions" and "review_after" falsification triggers`,
        });
      }

      if (!hasAliases && !hasOwners && !hasScope && !hasAssumptions) {
        ungroundedActivePages += 1;
        findings.push({
          code: 'missing_grounding',
          severity: 'info',
          file: file.relPath,
          message: `${file.relPath}: active page has no private grounding metadata (aliases/owners/scope/assumptions)`,
        });
      }

      const lineCount = countWikiLines(raw);
      if (lineCount > maxPageLines) {
        oversizedFormalPages += 1;
        findings.push({
          code: 'oversized_page',
          severity: 'warn',
          file: file.relPath,
          message: `${file.relPath}: active page has ${lineCount} lines (exceeds ${maxPageLines}-line conciseness budget)`,
        });
      }
    }
  }

  const inboxBacklog = lint.stats.inboxNotes;
  if (inboxBacklog > maxInboxBacklog) {
    findings.push({
      code: 'inbox_backlog',
      severity: 'warn',
      message: `inbox/ has ${inboxBacklog} pending notes (exceeds ${maxInboxBacklog}-note curation backlog threshold)`,
    });
  }

  return {
    ok: lint.ok,
    lint,
    summary: {
      totalFormalPages,
      byStatus,
      withAliases,
      withOwners,
      withScope,
      withAssumptions,
      overdueReviews,
      ungroundedActivePages,
      oversizedFormalPages,
      inboxBacklog,
    },
    findings,
  };
}
