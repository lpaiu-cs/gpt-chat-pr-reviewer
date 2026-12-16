#!/usr/bin/env node

/**
 * pr-review-by-gpt-chat CLI
 *
 * Commands
 *   setup             ChatGPT 최초 로그인 (브라우저 프로필 생성)
 *   init              설정 파일 + 맞춤 지침 파일 생성
 *   instructions      맞춤 지침 파일 열기/생성
 *   review <pr>       특정 PR 리뷰 라운드 실행
 *   serve             리뷰 데몬 실행: 감시 범위 폴링 → 동기화 → 자동 리뷰
 *                     (--ui 로 localhost 관측 대시보드 동반 실행)
 *   queue             리뷰 대기열 조회 (--json)
 *   status [pr]       추적 중인 PR 상태 조회 (--json)
 *   graph [pr]        상태 머신 mermaid 다이어그램 출력
 *   rounds <pr>       특정 PR 의 리뷰 라운드 이력 조회
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import { VERSION } from './version.js';

import { loadConfig, initConfig, ensureDataDir, patchConfigFile, requireProjectUrl } from './config.js';
import { ChatGPTDriver } from './chatgpt.js';
import { isInstant, levelName } from './reasoning.js';
import { AccountSwitch } from './account-switch.js';
import { parsePRInput, getPRInfo, fetchRepoProbe, takeGraphQLUsage, pollDelay } from './github.js';
import {
  absorbReviewedMerge,
  syncPR,
  syncPRFromProbe,
  canStartRound,
  runRound,
  type RoundOutcome,
} from './reviewer.js';
import { fire, canFire, toMermaid, STATE_LABELS, NEXT_ACTION_HINTS } from './state/machine.js';
import { createContext, loadContext, saveContext, listContexts } from './state/store.js';
import { ensureInstructionsFile, readInstructionsRaw, saveInstructions } from './instructions.js';
import { acquireLock, probeLock, LockHeldError, LockPortBusyError } from './lock.js';
import { publishDaemonFile, readDaemonFile, clearDaemonFile, instanceId } from './daemon-file.js';
import {
  admitsNewPR,
  createRepoSource,
  describeScope,
  invalidPRRefs,
  isRefFilterReason,
  parsePRRef,
  passesRefFilters,
  unsupportedPatterns,
  matchesScope,
  passesFilters,
  resolveWatchScope,
} from './watch-scope.js';
import {
  buildQueue,
  formatWaiting,
  quotaGateUntil,
  reviewBatchSize,
  QUEUE_REASON_LABELS,
  type QueueEntry,
} from './queue.js';
import { createRoundPool } from './pool.js';
import { progress, type ContextCard, type QueueItem } from './progress.js';
import { intents, type Intent } from './intents.js';
import { startUIServer, type UIServerHandle } from './ui/server.js';
import type { AppConfig, PRContext, PREvent, PRState } from './types.js';

// ── 배너 ────────────────────────────────────────────────────

function banner() {
  console.log(
    chalk.bold.cyan(`
  ┌─────────────────────────────────────────┐
  │  PR Review by GPT Chat                  │
  │  상태 머신 기반 ChatGPT PR 자동 리뷰    │
  └─────────────────────────────────────────┘
`),
  );
}

// ── 공용 헬퍼 ───────────────────────────────────────────────

/** 컨텍스트 로드 or 생성 (생성 시 저장까지). */
async function loadOrCreateContext(cfg: AppConfig, prInput: string): Promise<PRContext> {
  const { owner, repo, number } = await parsePRInput(prInput);
  const existing = loadContext(cfg, owner, repo, number);
  if (existing) return existing;
  const info = await getPRInfo(owner, repo, number);
  const ctx = createContext(info);
  saveContext(cfg, ctx);
  return ctx;
}

/** 드라이버 launch → 로그인 확인 → fn 실행 → close. */
async function withDriver(
  cfg: AppConfig,
  fn: (driver: ChatGPTDriver) => Promise<void>,
): Promise<void> {
  requireProjectUrl(cfg.chatgptProjectUrl);
  const driver = new ChatGPTDriver(cfg);
  try {
    await driver.launch();
    await driver.navigateToChatGPT();
    const user = await driver.getSessionUser();
    if (!user) {
      console.log(chalk.red('  ✗ ChatGPT 로그인이 필요합니다. 먼저 setup 을 실행하세요.'));
      return;
    }
    console.log(chalk.dim(`  계정: ${user.email ?? user.name}`));
    await driver.startNewChat();
    await driver.discoverReasoning();
    await fn(driver);
  } finally {
    await driver.close();
  }
}

/** REVIEW_DUE 가 아닌 상태를 --force 로 강제 해제하기 위한 이벤트 매핑. */
const FORCE_EVENTS: Partial<Record<PRState, PREvent>> = {
  AWAITING_AUTHOR: 'AUTHOR_RESPONDED',
  CONVERGED: 'NEW_COMMITS',
  QUOTA_BLOCKED: 'COOLDOWN_ELAPSED',
  ERROR: 'RETRY',
};

function stateBadge(state: PRState): string {
  const label = `${STATE_LABELS[state]} (${state})`;
  switch (state) {
    case 'REVIEW_DUE':
      return chalk.cyan(label);
    case 'REVIEWING':
      return chalk.blue(label);
    case 'AWAITING_AUTHOR':
      return chalk.yellow(label);
    case 'CONVERGED':
      return chalk.green(label);
    case 'QUOTA_BLOCKED':
      return chalk.magenta(label);
    case 'ERROR':
      return chalk.red(label);
    case 'CLOSED':
      return chalk.dim(label);
  }
}

/** 변화가 없어도 이 간격마다 한 줄 찍어 살아있음을 알린다. */
const HEARTBEAT_MS = 10 * 60_000;

/** 남은 GraphQL 한도 중 감시에 쓸 최대 비율 (나머지는 리뷰 게시·수동 조회 몫). */

/** 폴링 주기 하한 — 이보다 짧으면 secondary rate limit 위험. */
const MIN_INTERVAL_MS = 5_000;

/** ms 를 사람이 읽을 수 있는 간격 표기로 (초 단위 폴링도 표시 가능하게). */
function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}초`;
  const min = ms / 60_000;
  return Number.isInteger(min) ? `${min}분` : `${min.toFixed(1)}분`;
}

/** `watch --ui` 대시보드 기본 포트. 쓰이고 있으면 서버가 다음 포트로 물러선다. */
const DEFAULT_UI_PORT = 4478;

/** PR 컨텍스트의 표시용 키. 카드·큐 항목·스캔 로그가 모두 같은 값을 써야 한다. */
function ctxKey(c: Pick<PRContext, 'owner' | 'repo' | 'prNumber'>): string {
  return `${c.owner}/${c.repo}#${c.prNumber}`;
}

/**
 * "이 PR 에 대해 이미 보고한 것과 같은 상황인가" 를 판정하는 서명.
 *
 * 계산하는 쪽(reportIfChanged)과 저장하는 쪽(리뷰 직후 캐시 갱신)이 **반드시 이
 * 함수를 함께** 써야 한다. 한쪽만 고치면 서명이 영원히 어긋나서, 아무것도 바뀌지
 * 않았는데 매 스캔마다 같은 PR 을 '변경됨' 으로 다시 찍는다 — 10초 폴링에서는
 * 그게 곧 로그 도배이고, 그 캐시가 존재하는 이유 자체가 사라진다.
 * (실제로 excludedReason 을 여기에만 더했다가 그 회귀를 냈다.)
 */
function ctxSignature(c: PRContext): string {
  return `${c.state}:${c.round}:${c.excludedReason ?? ''}`;
}

/**
 * PRContext · QueueEntry → 대시보드가 쓰는 납작한 뷰 모델.
 *
 * 여기서 변환하는 이유는 progress.ts 를 리프로 두기 위해서다 — 버스가
 * 상태 머신 라벨을 알기 시작하면 reviewer 와 machine 이 UI 를 거쳐 얽힌다.
 */
function toCard(c: PRContext): ContextCard {
  return {
    key: ctxKey(c),
    title: c.title,
    url: c.prUrl,
    state: c.state,
    stateLabel: STATE_LABELS[c.state],
    nextAction: NEXT_ACTION_HINTS[c.state],
    round: c.round,
    requestedCount: c.requestedCount,
    threadsTotal: c.threads.length,
    threadsResolved: c.threads.filter((t) => t.isResolved).length,
    excludedReason: c.excludedReason,
    quotaRetryAt: c.quotaRetryAt,
    // reviewer 가 이미 280자로 자른다 — 여기서 더 자르면 ACCESS_FAILED 이유가 잘린다.
    // 오류 상태일 때만 싣는다. lastError 는 게시해야 지워져서(복구 판정에도 쓴다) 재시도 대기·
    // 리뷰 중인 카드에 고친 뒤의 옛 오류가 그대로 떠 "아직도 실패한다" 로 읽혔다 (2026-10-12).
    lastError: c.state === 'ERROR' ? c.lastError?.slice(0, 300) : undefined,
    conversationUrl: c.conversationUrl,
    conversationTurns: c.conversationUrl ? c.conversationTurns : undefined,
    updatedAt: c.updatedAt,
    seq: c.history?.length ?? 0,
  };
}

function toItem(e: QueueEntry): QueueItem {
  return {
    key: ctxKey(e.ctx),
    title: e.ctx.title,
    url: e.ctx.prUrl,
    round: e.ctx.round,
    tier: e.tier,
    reasonLabel: QUEUE_REASON_LABELS[e.reason],
    waitingSince: e.waitingSince,
  };
}

/**
 * 단일 인스턴스 잠금을 잡는다. 이미 돌고 있으면 안내하고 null 을 돌려준다.
 *
 * store.ts 에 잠금이 없어 두 프로세스가 같은 상태 파일을 다투면 라운드 결과가
 * 사라지거나 같은 PR 에 중복 리뷰가 올라간다. 문서로만 막던 걸 실제로 막는다.
 */
async function lockOrExplain(cfg: AppConfig, command: string): Promise<(() => void) | null> {
  try {
    const release = await acquireLock(cfg.dataDir, command);
    // 반환 경로마다 해제를 부르면 하나 빠뜨렸을 때 다음 실행이 막힌다.
    // 종료 훅에 한 번 걸어두면 어떤 경로로 끝나도 정리된다 (release 는 멱등이다).
    process.once('exit', release);
    return release;
  } catch (e) {
    if (e instanceof LockHeldError) {
      console.log(chalk.red(`  ✗ ${e.message}`));
      console.log(chalk.dim('    상태 파일에 잠금이 없어 두 프로세스가 같이 돌면 서로의 결과를 덮어씁니다.'));
      console.log(chalk.dim('    그 프로세스를 먼저 끝내세요. 죽으면 커널이 잠금을 즉시 회수합니다.'));
      return null;
    }
    if (e instanceof LockPortBusyError) {
      console.log(chalk.red(`  ✗ ${e.message}`));
      console.log(chalk.dim('    잠금은 루프백 포트로 잡습니다 (프로세스가 죽으면 커널이 회수).'));
      console.log(chalk.dim('    그 구간을 쓰는 프로그램을 끄거나, dataDir 을 바꾸면 다른 구간을 씁니다.'));
      return null;
    }
    throw e;
  }
}

/** OS 기본 앱으로 파일 또는 대시보드 열기 (실패해도 경로는 남긴다). */
function openWithDefaultApp(file: string): void {
  try {
    const [cmd, args] =
      process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', file]]
        : process.platform === 'darwin'
          ? ['open', [file]]
          : ['xdg-open', [file]];
    // windowsHide: 'cmd /c start' 도 콘솔 창을 띄운다 (github.ts 의 gh 게이트웨이 참고).
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => console.error(`자동으로 열지 못했습니다: ${file} (${e.message})`));
    child.unref();
  } catch {
    /* 편집기 실행 실패 — 경로만 안내 */
  }
}

// ── CLI ─────────────────────────────────────────────────────

const program = new Command()
  .name('pr-review')
  .description('상태 머신 기반 ChatGPT PR 자동 리뷰')
  .version(VERSION);

// ── setup ──

program
  .command('setup')
  .description('ChatGPT 로그인 후 열린 리뷰 프로젝트를 등록하고 자동 진입 검증')
  .option('--project-url <url>', '리뷰 전용 ChatGPT 프로젝트 URL (터미널 입력 없이 등록)')
  .option('--project-name <name>', '사이드바의 프로젝트 이름 (--project-url과 함께 사용)')
  .action(async (opts: { projectUrl?: string; projectName?: string }) => {
    banner();
    const cfg = loadConfig();
    if (opts.projectUrl !== undefined) cfg.chatgptProjectUrl = requireProjectUrl(opts.projectUrl.trim());
    if (opts.projectName !== undefined) cfg.chatgptProjectName = opts.projectName.trim();
    if ((opts.projectUrl !== undefined || opts.projectName !== undefined) && (!opts.projectUrl || !opts.projectName?.trim())) {
      throw new Error('--project-url과 --project-name을 함께 지정하세요. 또는 터미널에서 setup으로 프로젝트를 직접 열어 등록하세요.');
    }
    if (!process.stdin.isTTY && (!cfg.chatgptProjectUrl || !cfg.chatgptProjectName)) {
      throw new Error('터미널에서 setup으로 프로젝트를 열어 등록하세요. 비대화형 실행은 --project-url <url> --project-name <name>이 필요합니다.');
    }
    const release = await lockOrExplain(cfg, 'setup');
    if (!release) return;
    const driver = new ChatGPTDriver({ ...cfg, headless: false });
    try {
      console.log(chalk.dim('  브라우저 프로필 경로:'), cfg.browserProfileDir);
      await driver.launch();
      await driver.navigateToChatGPT();

      const existing = await driver.getSessionUser();
      if (existing) {
        console.log(chalk.green(`  ✓ 이미 로그인되어 있습니다 — ${existing.email ?? existing.name}`));
      } else {
        await driver.waitForManualLogin();
      }

      console.log(chalk.cyan('\n  리뷰 전용 프로젝트 설정'));
      if (process.stdin.isTTY && opts.projectUrl === undefined) {
        console.log('  1. 열린 ChatGPT의 사이드바에서 새 프로젝트를 만들거나 기존 리뷰 전용 프로젝트를 여세요.');
        console.log('  2. 프로젝트를 사이드바에 고정하고, 새 채팅 입력창이 보이는 프로젝트 홈을 여세요.');
        console.log('  3. Enter를 누르면 이름과 URL을 자동으로 읽고, 다시 찾아 들어갈 수 있는지 검증합니다.');
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          for (;;) {
            await rl.question('  브라우저에서 리뷰 프로젝트를 연 뒤 Enter: ');
            try { await driver.registerProject(); break; }
            catch (e) { console.log(chalk.yellow(`  ${e instanceof Error ? e.message : String(e)}`)); }
          }
        } finally { rl.close(); }
      } else {
        // 입력을 받지 않는 실행이다 — 손으로 할 일을 안내하면 기다리는 줄 알고 멈춰 있게 된다.
        console.log(chalk.dim(`  등록된 프로젝트로 자동 진입을 확인합니다: ${cfg.chatgptProjectName ?? cfg.chatgptProjectUrl}`));
      }
      // 접근 확인이 끝나야 설정 완료다. 로그인만 됐거나 잘못된 URL이면 저장하지 않는다.
      await driver.startNewChat();
      const selected = await driver.projectEntry();
      await driver.discoverReasoning();
      patchConfigFile({ chatgptProjectUrl: selected.url, chatgptProjectName: selected.name });
      console.log(chalk.dim(`  프로젝트: ${selected.name}\n  ${selected.url}`));
      console.log(chalk.green('\n  ✓ 설정 완료 — 로그인 프로필과 리뷰 전용 프로젝트 URL을 저장했습니다.'));
      console.log(chalk.dim('    이후 review / serve 명령에서 자동으로 이 세션을 재사용합니다.\n'));
    } finally {
      await driver.close();
      release();
    }
  });

program.command('project-check')
  .description('리뷰를 보내지 않고 등록된 프로젝트의 자동 진입을 반복 검증')
  .option('--repeat <n>', '반복 횟수 (1~10)', '3')
  .option('--headless', 'Chrome 창 없이 검증')
  .action(async (opts: { repeat: string; headless?: boolean }) => {
    const repeats = Number(opts.repeat);
    if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('--repeat은 1~10 정수여야 합니다.');
    const cfg = loadConfig();
    requireProjectUrl(cfg.chatgptProjectUrl);
    if (opts.headless) cfg.headless = true;
    const release = await lockOrExplain(cfg, 'project-check');
    if (!release) throw new Error('데몬 종료 후 project-check를 실행하세요.');
    const driver = new ChatGPTDriver(cfg);
    try {
      await driver.launch();
      await driver.navigateToChatGPT();
      const account = await driver.getSessionUser();
      if (!account) throw new Error('ChatGPT 로그인을 확인하지 못했습니다. setup으로 로그인 상태를 확인하세요.');
      console.log(JSON.stringify({ account }));
      for (let i = 0; i < repeats; i++) {
        const at = Date.now();
        const worker = await driver.fork();
        try {
          await worker.startNewChat();
          console.log(JSON.stringify({ check: i + 1, startedAt: new Date(at).toISOString(), elapsedMs: Date.now() - at, ...await worker.projectEntry() }));
        } finally { await worker.close(); }
      }
    } finally { await driver.close(); release(); }
  });

// ── whoami ──

program
  .command('whoami')
  .description('현재 브라우저 프로필의 ChatGPT 로그인 상태 확인')
  .option('--headless', '헤드리스 모드로 확인', false)
  .action(async (opts: { headless: boolean }) => {
    banner();
    const cfg = loadConfig();
    if (opts.headless) cfg.headless = true;

    const driver = new ChatGPTDriver(cfg);
    try {
      await driver.launch();
      await driver.navigateToChatGPT();
      const user = await driver.getSessionUser();

      if (user) {
        console.log(chalk.green(`  ✓ 로그인됨 — ${user.email ?? user.name}`));
        console.log(chalk.dim(cfg.chatgptProjectUrl
          ? `    리뷰 프로젝트: ${cfg.chatgptProjectUrl}\n`
          : '    프로젝트 설정이 필요합니다. npm run dev -- setup 을 실행하세요.\n'));
      } else {
        console.log(chalk.red('  ✗ 로그아웃 상태입니다 (익명 세션).'));
        console.log(chalk.dim('    이 상태로는 비공개 레포를 읽을 수 없습니다.'));
        console.log(chalk.dim('    `npm run dev -- setup` 으로 로그인하세요.\n'));
      }
    } finally {
      await driver.close();
    }
  });

// ── init ──

program
  .command('init')
  .description('설정 파일 + 맞춤 지침 파일 초기 생성')
  .action(() => {
    banner();
    const configPath = initConfig();
    const cfg = loadConfig();
    const instrPath = ensureInstructionsFile(cfg);
    console.log(chalk.green(`  ✓ ${configPath} 생성 완료`));
    console.log(chalk.green(`  ✓ ${instrPath} 생성 완료 (맞춤 리뷰 지침)`));
    console.log(chalk.dim('    setup으로 로그인·프로젝트 URL 등록 후 watch.include 에 감시 범위를 추가하세요.'));
    console.log(chalk.dim('      예: "include": ["myorg/*"]  또는  ["owner/repo"]\n'));
  });

// ── instructions ──

program
  .command('instructions')
  .description('맞춤 리뷰 지침 파일 열기 (없으면 생성)')
  .action(() => {
    banner();
    const cfg = loadConfig();
    const f = ensureInstructionsFile(cfg);
    console.log(chalk.green(`  ✓ 지침 파일: ${f}`));
    console.log(chalk.dim('    이 파일의 내용이 매 리뷰 프롬프트에 주입됩니다.\n'));
    openWithDefaultApp(f);
  });

// ── review ──

program
  .command('review <pr>')
  .description('특정 PR 리뷰 라운드 실행 (URL · owner/repo#N · PR번호)')
  .option('--dry-run', '게시·상태 전이 없이 결과만 출력', false)
  .option('--force', 'REVIEW_DUE 가 아니어도 강제로 라운드 실행', false)
  .option('--headless', '헤드리스 모드로 실행', false)
  .option('--instructions <file>', '이번 실행에만 사용할 지침 파일')
  .option('--timeout <minutes>', '응답 대기 시간 (분)')
  .option('--from-cache', 'ChatGPT 재호출 없이 마지막 저장 응답으로 게시만 재시도', false)
  .action(
    async (
      pr: string,
      opts: {
        dryRun: boolean;
        force: boolean;
        headless: boolean;
        fromCache: boolean;
        instructions?: string;
        timeout?: string;
      },
    ) => {
      banner();
      const cfg = loadConfig();
      if (opts.headless) cfg.headless = true;
      if (opts.timeout) {
        const min = Number(opts.timeout);
        if (!Number.isFinite(min) || min <= 0) {
          console.log(chalk.red(`  ✗ --timeout 값이 올바르지 않습니다: ${opts.timeout}\n`));
          return;
        }
        cfg.responseTimeoutMs = min * 60_000;
      }
      ensureDataDir(cfg);

      // watch 와 같은 상태 파일을 쓴다. 동시에 돌면 서로의 결과를 덮어쓴다.
      const releaseLock = await lockOrExplain(cfg, 'review');
      if (!releaseLock) return;

      const ctx = await loadOrCreateContext(cfg, pr);
      await syncPR(cfg, ctx);

      if (ctx.state === 'CLOSED') {
        console.log(`  ${stateBadge(ctx.state)} — 닫힌 PR 은 리뷰할 수 없습니다.\n`);
        return;
      }

      // dry-run 은 상태와 무관하게 실행 가능
      if (ctx.state !== 'REVIEW_DUE' && !opts.dryRun) {
        const forceEvent = FORCE_EVENTS[ctx.state];
        if (opts.force && forceEvent && canFire(ctx.state, forceEvent)) {
          fire(ctx, forceEvent, { note: '--force 수동 강제' });
          saveContext(cfg, ctx);
        } else {
          console.log(`  현재 상태: ${stateBadge(ctx.state)}`);
          console.log(chalk.dim(`  다음 액션: ${NEXT_ACTION_HINTS[ctx.state]}`));
          console.log(chalk.dim('  지금 바로 리뷰하려면 --force 를 사용하세요.\n'));
          return;
        }
      }

      const roundOpts = {
        dryRun: opts.dryRun,
        instructionsFile: opts.instructions,
        fromCache: opts.fromCache,
      };
      const reportState = (outcome: string) => {
        if (outcome !== 'dry') {
          console.log(`\n  현재 상태: ${stateBadge(ctx.state)}`);
          console.log(chalk.dim(`  다음 액션: ${NEXT_ACTION_HINTS[ctx.state]}`));
        }
      };

      if (opts.fromCache) {
        // 캐시 재시도는 ChatGPT 를 쓰지 않으므로 브라우저를 띄우지 않는다.
        reportState(await runRound(cfg, null, ctx, roundOpts));
      } else {
        await withDriver(cfg, async (driver) => {
          reportState(await runRound(cfg, driver, ctx, roundOpts));
        });
      }
      console.log();
    },
  );

// ── serve ──

program
  .command('serve')
  .alias('watch')
  .description('리뷰 데몬 실행 — 감시·동기화·자동 리뷰 (watch는 이전 이름)')
  .addOption(new Option('-b, --background', '기존 데몬에 연결하거나 백그라운드로 시작한다')
    .conflicts(['once', 'observe', 'dryRun', 'headless', 'uiPort']))
  .option('--headless', '헤드리스 모드로 실행', false)
  .option('--dry-run', '게시·상태 전이 없이 결과만 출력', false)
  .option('--once', '1회만 스캔 후 큐를 모두 소진하고 종료', false)
  .option('--observe', '감시·동기화만 하고 리뷰는 실행하지 않는다 (브라우저·한도 소비 없음)', false)
  .option('--ui', '대시보드를 localhost 에 띄운다', true)
  .option('--no-ui', '대시보드를 사용하지 않는다 (포그라운드 전용)')
  .option('--no-open', '대시보드를 기본 브라우저로 자동으로 열지 않는다')
  .option('--ui-port <port>', `대시보드 포트 (기본 ${DEFAULT_UI_PORT})`)
  .action(async (opts: {
    background?: boolean;
    open: boolean;
    headless: boolean;
    dryRun: boolean;
    once: boolean;
    observe: boolean;
    ui: boolean;
    uiPort?: string;
  }) => {
    if (opts.background) {
      if (!opts.ui) throw new Error('--background는 데몬 연결을 위해 대시보드가 필요합니다. --no-open을 사용하세요.');
      const daemon = fileURLToPath(new URL('../scripts/daemon.mjs', import.meta.url));
      const { stdout } = await promisify(execFile)(process.execPath, [daemon, 'ensure', '--json'], { windowsHide: true })
        .catch((e: Error & { stdout?: string }) => {
          if (e.stdout) {
            try { e.message = JSON.parse(e.stdout).error ?? e.message; } catch { /* 원래 실행 오류 유지 */ }
          }
          throw e;
        });
      const result = JSON.parse(stdout) as { ui: string; started: boolean; mode: string };
      // URL은 연결한 데몬이 반환한 실제 포트다. 고정 포트나 현재 cwd로 추정하지 않는다.
      const url = new URL(result.ui);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || result.ui !== url.origin) throw new Error('잘못된 대시보드 주소');
      console.log(`${result.started ? '데몬을 백그라운드로 시작했습니다' : '기존 데몬에 연결했습니다'} (${result.mode}) — ${result.ui}`);
      console.log('터미널을 닫아도 계속 실행됩니다. 종료: 대시보드의 종료 버튼 또는 pr-review stop');
      if (opts.open) openWithDefaultApp(result.ui);
      return;
    }
    banner();
    const cfg = loadConfig();
    if (!opts.observe) requireProjectUrl(cfg.chatgptProjectUrl);
    if (cfg.accountSwitchPending && !opts.ui) throw new Error('계정 변경 중입니다. serve --ui로 대시보드에서 완료해 주세요.');
    if (opts.headless) cfg.headless = true;
    ensureDataDir(cfg);

    if (cfg.watchIntervalMs < MIN_INTERVAL_MS) {
      console.log(
        chalk.yellow(
          `  ⚠ watchIntervalMs ${cfg.watchIntervalMs}ms 는 너무 짧습니다 — ${MIN_INTERVAL_MS}ms 로 조정합니다.`,
        ),
      );
      cfg.watchIntervalMs = MIN_INTERVAL_MS;
    }

    // 잠금은 **UI 서버를 띄우기 전에** 잡는다. 중복 인스턴스가 포트 폴백까지
    // 도달하면 4479 에 조용히 붙어 "정상" 처럼 보인다 — 실제로 그렇게 사고가 났다.
    const releaseLock = await lockOrExplain(cfg, 'watch');
    if (!releaseLock) return;

    const scope = resolveWatchScope(cfg);
    if (!scope) {
      console.log(chalk.red('  ✗ 감시 범위가 비어 있습니다.'));
      console.log(chalk.dim('    pr-review.config.json 에 다음 중 하나를 설정하세요:'));
      console.log(chalk.dim('      watch.include  — 예: ["myorg/*"] (mode: "account")'));
      console.log(chalk.dim('      watchRepos     — 예: ["owner/repo"] (구버전 설정)\n'));
      return;
    }
    console.log(chalk.dim(`  감시 범위: ${describeScope(scope)}`));

    // 형식이 틀린 skip 항목은 아무것도 매치하지 않아 조용히 무효가 된다.
    // 제외한 줄 알았던 PR 이 리뷰되면 되돌릴 수 없으므로 시작할 때 짚어준다.
    const badRefs = invalidPRRefs(scope.filters);
    if (badRefs.length > 0) {
      console.log(
        chalk.yellow(`  ⚠ filters 형식 오류 ${badRefs.length}건 — 무시됩니다: ${badRefs.join(', ')}`),
      );
      console.log(chalk.dim("    'owner/repo#12' 형식이어야 합니다."));
    }

    const repoSource = createRepoSource(scope);

    // ── 제어 상태 (UI 의도 큐가 바꾼다) ──
    let paused = false;
    let driver: ChatGPTDriver | null = null;
    let browserReady = false;
    const accountSwitch = new AccountSwitch(cfg, () => {
      if (!driver) throw new Error('ChatGPT 브라우저가 준비되지 않았습니다.');
      return driver;
    });
    /**
     * 종료 예약. `/api/shutdown` 이 넣은 의도를 applyIntents 가 여기로 옮긴다.
     *
     * 플래그를 두는 이유는 **끊지 않기 위해서**다. 라운드가 도는 중에
     * 프로세스를 죽이면 이미 소비한 대화 한도로 만든 응답을 버린다. 의도 큐는
     * 라운드가 돌지 않는 지점에서만 배수되므로, 여기 도달했다는 건 이미 안전한
     * 시점이라는 뜻이다 — 그 자리에서 사이클을 접고 정리 경로로 나간다.
     */
    let stopRequested = false;
    /** '지금 리뷰' 로 큐 앞으로 당긴 PR (정규화 키). 그 라운드가 돌면 빠진다. */
    const prioritized = new Set<string>();
    scope.filters ??= {};

    const levels = () => accountSwitch.blocked ? [] : driver?.reasoningLevels.filter(name => !isInstant(name)) ?? [];
    const rejectLevel = (name: string) => levels().includes(name) ? null : '현재 프로젝트에서 선택할 수 없는 추론 강도입니다.';
    const publishControl = (): void => {
      progress.control({
        mode: scope.mode,
        paused,
        pendingIntents: intents.pending,
        include: [...scope.include],
        exclude: [...(scope.exclude ?? [])],
        skip: [...(scope.filters?.skip ?? [])],
        only: [...(scope.filters?.only ?? [])],
        prioritized: [...prioritized],
        concurrency: cfg.maxConcurrentReviews,
        reasoningLevel: levelName(cfg.reasoningLevel),
        reasoningLevels: levels(),
      });
    };

    /**
     * **지금 기준**의 제외 사유 (없으면 undefined).
     *
     * 두 갈래다. `skip`/`only` 는 UI 가 런타임에 바꾸므로 설정만 보고 **다시**
     * 판정한다. 나머지(draft/authors/labels)는 GitHub 관측값이 있어야 알 수 있어
     * 스캔이 남긴 `excludedReason` 을 그대로 쓴다.
     *
     * 이 판정이 필요한 자리가 셋이다 — 서버 검증 · review-now 적용 · probe 생략
     * 경로. 앞의 둘에 복제해 두었다가 세 번째(probe 생략)에서 빠뜨려 "방금 제외한
     * PR 이 그대로 리뷰되는" 회귀를 냈다. 그래서 하나로 묶는다.
     */
    const effectiveExclusion = (c: PRContext): string | undefined => {
      const live = passesRefFilters(ctxKey(c), scope.filters);
      if (!live.ok) return live.reason;
      return c.excludedReason && !isRefFilterReason(c.excludedReason)
        ? c.excludedReason
        : undefined;
    };

    /**
     * scope-set 의도의 의미 검증 — 서버의 즉시 피드백(hooks.validate)과 루프의
     * 실제 적용(applyIntents)이 **같은 판정**을 쓰게 한다. 복제하면 갈라졌을 때
     * "UI 는 받아주고 백엔드는 조용히 버리는" 조합이 생긴다.
     * @returns 통과면 null, 아니면 사람이 읽을 거절 사유
     */
    const rejectScopeSet = (include: string[]): string | null => {
      // 빈 include 는 "감시 중지" 가 아니다. matchesScope 는 빈 목록을
      // **전부 허용**으로 읽으므로(review-requested 가 그렇게 쓴다) 오히려
      // 추적 중인 컨텍스트가 전부 lingering 으로 되살아나 계속 리뷰된다.
      if (include.length === 0 && scope.mode !== 'review-requested') {
        return `${scope.mode} 모드에서는 include 를 비울 수 없습니다 — 감시를 멈추려면 일시정지를 쓰세요.`;
      }
      // 탐색이 펼칠 수 없는 패턴은 저장해봐야 조용히 아무것도 발견하지 못한다.
      // lingering 컨텍스트가 남아 있으면 그 실패가 한동안 가려진다.
      // discoverRepos 와 같은 판정(unsupportedPatterns)을 쓴다.
      const bad = unsupportedPatterns(scope.mode, include);
      if (bad.length > 0) {
        return scope.mode === 'repos'
          ? `repos 모드는 글롭을 펼칠 수 없습니다: ${bad.join(', ')} — mode 를 account 로 바꾸거나 'owner/repo' 를 그대로 적으세요.`
          : `소유자 자리에 글롭을 쓸 수 없습니다: ${bad.join(', ')} — 검색이 'org:<owner>' 단위입니다.`;
      }
      return null;
    };

    publishControl(); // 첫 스캔 전에도 현재 필터·일시정지 상태가 화면에 보이게

    /** 바뀐 감시 범위를 설정 파일에 남긴다 (바뀐 키만 패치 — config.ts 참고). */
    const persistScope = (): void => {
      try {
        patchConfigFile({ watch: scope });
      } catch (e) {
        console.log(
          chalk.red(`  ✗ 설정 저장 실패: ${e instanceof Error ? e.message : String(e)}`),
        );
        console.log(chalk.dim('    메모리에는 적용됐지만 watch 를 재시작하면 되돌아갑니다.'));
      }
    };

    /** 정규화 키로 추적 중인 컨텍스트를 찾는다 (파일명 대소문자에 기대지 않는다). */
    const findContext = (key: string): PRContext | undefined =>
      listContexts(cfg).find((c) => parsePRRef(ctxKey(c)) === key);

    /**
     * 쌓인 제어 의도를 적용한다.
     *
     * **사이클 시작점에서만** 호출한다. 라운드가 도는 중에 감시 범위가 바뀌면
     * 그 라운드가 끝나고 저장할 때 반쯤 낡은 기준으로 판정한 결과가 섞인다.
     * HTTP 핸들러가 여기까지 들어오지 않는 이유가 이것이다 (intents.ts 참고).
     */
    const applyIntents = async (): Promise<void> => {
      // 계정 전환은 브라우저 자체를 바꾼다 — 도는 라운드가 있으면 그것들이 끝날 때까지 미룬다.
      // 나머지는 진행 중인 라운드가 쥔 것(그 PR 의 ctx)을 건드리지 않으므로 바로 적용한다
      // (review-now 는 리뷰 중인 PR 을 "이미 리뷰 중" 으로 넘긴다).
      const drained = intents.drain();
      const later: Intent[] = pool.live.size > 0 ? drained.filter((i) => i.kind === 'account-switch') : [];
      if (later.length > 0) intents.defer(later);
      const queued = drained.filter((i) => !later.includes(i));
      if (queued.length === 0) return;

      // **필터 변경을 먼저 전부 적용한 뒤** review-now 를 판정한다.
      //
      // 한 배치에 [건너뛰기 B, 지금 리뷰 B] 나 [지금 리뷰 B, 건너뛰기 B] 가 함께
      // 들어올 수 있다 (라운드가 2~15분이라 그 사이 클릭이 쌓인다). 순서대로
      // 처리하면 후자에서 review-now 가 아직 skip 이 반영되기 전 기준으로 통과해
      // 상태를 전이시키고, 직후 스캔에서 큐에서 빠져 **영속 상태만 오염된다.**
      // 사용자의 최종 의사는 배치 전체를 본 결과이므로 그 기준으로 판정한다.
      const filterIntents = queued.filter((i) => i.kind !== 'review-now');
      const reviewNowIntents = queued.filter((i) => i.kind === 'review-now');

      const f = scope.filters!;
      let scopeChanged = false;

      /** skip/only 목록에서 참조 하나를 넣거나 뺀다. 저장은 정규화 키로 한다. */
      const editList = (name: 'skip' | 'only', ref: string, add: boolean): void => {
        const key = parsePRRef(ref);
        if (!key) {
          console.log(chalk.yellow(`  ⚠ 잘못된 PR 참조: "${ref}" — 'owner/repo#12' 형식이어야 합니다.`));
          return;
        }
        const list = f[name] ?? [];
        const next = list.filter((e) => parsePRRef(e) !== key);
        if (add) next.push(key);
        if (next.length === list.length && add) return; // 이미 있음
        if (next.length === list.length && !add) return; // 원래 없음
        f[name] = next;
        scopeChanged = true;
        console.log(
          chalk.cyan(`    ${add ? '추가' : '해제'}: ${name} ${key}`),
        );
      };

      for (const it of filterIntents) {
        switch (it.kind) {
          case 'pause':
            if (!paused) console.log(chalk.magenta('    ⏸ 일시정지 — 리뷰 실행만 멈춥니다 (감시·동기화는 계속).'));
            paused = true;
            break;
          case 'resume':
            if (paused) console.log(chalk.green('    ▶ 재개'));
            paused = false;
            break;
          case 'account-switch': {
            const switched = await accountSwitch.apply(it.action);
            if (switched) quotaUntil = 0;
            // 새 계정이든 되돌린 이전 계정이든 실행을 다시 열었으면 추론 강도를 다시 읽는다. 계정 변경
            // 중에 기동하면 기동 탐색을 건너뛰므로, 취소 뒤에 읽지 않으면 대시보드가 "확인 실패" 로 남았다.
            if (switched || (it.action === 'cancel' && !accountSwitch.blocked)) await driver?.discoverReasoning();
            break;
          }
          case 'skip-add':
            editList('skip', it.ref, true);
            break;
          case 'skip-remove':
            editList('skip', it.ref, false);
            break;
          case 'only-set': {
            // 하나라도 형식이 틀리면 **아무것도 적용하지 않는다.**
            // 잘못된 것만 버리고 나머지를 쓰면, 전부 틀렸을 때 f.only = [] 가 되어
            // "이것만 리뷰" 요청이 정반대로 **기존 한정을 해제**해 버린다.
            // 막아둔 PR 들이 그대로 리뷰되는 방향의 실패라 되돌릴 수 없다.
            const bad = it.refs.filter((r) => !parsePRRef(r));
            if (bad.length > 0) {
              console.log(
                chalk.yellow(`  ⚠ 잘못된 PR 참조 — 대상 한정을 바꾸지 않습니다: ${bad.join(', ')}`),
              );
              break;
            }
            const keys = it.refs.map((r) => parsePRRef(r) as string);
            f.only = keys;
            scopeChanged = true;
            console.log(
              keys.length > 0
                ? chalk.cyan(`    리뷰 대상 한정: ${keys.join(', ')}`)
                : chalk.cyan('    리뷰 대상 한정 해제 — 범위 전체가 대상입니다.'),
            );
            break;
          }
          case 'scope-set': {
            // 판정은 rejectScopeSet 하나 — hooks.validate 와 갈라지지 않는다.
            const rejected = rejectScopeSet(it.include);
            if (rejected) {
              console.log(chalk.yellow(`  ⚠ ${rejected} — 무시합니다.`));
              break;
            }
            scope.include = it.include;
            scope.exclude = it.exclude;
            scopeChanged = true;
            // 캐시·targets 를 통째로 버린다. lastAt 만 0 으로 두면 "다시 탐색하라"
            // 일 뿐이라, 그 탐색이 부분 실패하면 nextRepoCache 가 이전 캐시를
            // 보존해 **옛 범위의 레포가 그대로 살아남는다**. 그 상태로 스캔이 돌면
            // 방금 범위에서 뺀 레포에 리뷰를 게시할 수 있고, 게시는 못 되돌린다.
            repoSource.reset();
            console.log(chalk.cyan(`    감시 범위 변경: include=${it.include.join(',') || '(없음)'}`));
            break;
          }
          case 'reasoning-set': {
            const error = rejectLevel(it.value);
            if (error) {
              console.log(chalk.yellow(`  ⚠ ${error}`));
              break;
            }
            try {
              patchConfigFile({ reasoningLevel: it.value });
              cfg.reasoningLevel = it.value;
              console.log(chalk.cyan(`    추론 강도: ${it.value} — 다음 전송부터 적용됩니다.`));
            } catch (e) {
              console.log(chalk.red(`  ✗ 추론 강도 저장 실패: ${String(e)}`));
            }
            break;
          }
          case 'concurrency-set': {
            if (cfg.maxConcurrentReviews === it.value) break;
            cfg.maxConcurrentReviews = it.value;
            const how = it.value === 0 ? '제한 없음 (대기열 전체)' : `${it.value}건`;
            console.log(chalk.cyan(`    동시 리뷰 수: ${how} — 빈 슬롯을 채울 때부터 적용됩니다.`));
            try {
              patchConfigFile({ maxConcurrentReviews: it.value });
            } catch (e) {
              console.log(
                chalk.red(`  ✗ 설정 저장 실패: ${e instanceof Error ? e.message : String(e)}`),
              );
              console.log(chalk.dim('    메모리에는 적용됐지만 watch 를 재시작하면 되돌아갑니다.'));
            }
            break;
          }
          case 'stop':
            if (!stopRequested) {
              console.log(chalk.magenta(pool.live.size > 0
                ? `    ■ 종료 요청 — 진행 중인 리뷰 ${pool.live.size}건을 마친 뒤 나갑니다.`
                : '    ■ 종료 요청 — 정리하고 나갑니다.'));
            }
            stopRequested = true;
            break;
        }
      }

      // ── 2단계: review-now — 위에서 확정된 필터 기준으로 판정한다 ──
      for (const it of reviewNowIntents) {
        const key = parsePRRef(it.ref);
        if (!key) {
          console.log(chalk.yellow(`  ⚠ 잘못된 PR 참조: "${it.ref}"`));
          continue;
        }
        const target = findContext(key);
        if (!target) {
          console.log(chalk.yellow(`  ⚠ ${key} 는 추적 중이 아닙니다.`));
          continue;
        }
        if (target.state === 'REVIEWING') {
          console.log(chalk.dim(`    ${key} 는 이미 리뷰 중입니다.`));
          continue;
        }

        // **지연 적용되는 요청은 조건부여야 한다.**
        //
        // 이 의도는 진행 중인 라운드가 끝난 다음 사이클에야 배수된다 (2~15분).
        // 그 사이에 그 PR 이 이미 리뷰됐으면 — cold start 에서 첫 스캔 직후
        // 자동으로 시작되는 경우가 대표적이다 — 아래의 강제 전이가 방금 끝난
        // AWAITING_AUTHOR/CONVERGED 를 REVIEW_DUE 로 되돌려 **같은 PR 을 연달아
        // 한 번 더 리뷰한다.** 대화 한도를 두 번 쓰고 중복 리뷰를 게시한다.
        //
        // REVIEW_DUE 는 예외다 — 이미 큐에 오를 상태라 강제할 것이 없고,
        // 앞으로 당기는 것뿐이라 중복을 만들지 않는다.
        if (
          it.seq !== undefined &&
          target.history.length > it.seq &&
          target.state !== 'REVIEW_DUE'
        ) {
          console.log(
            chalk.dim(
              `    ${key} 는 요청 이후 이미 진행됐습니다 (${STATE_LABELS[target.state]}) — 중복 예약하지 않습니다.`,
            ),
          );
          continue;
        }

        // 필터에 걸린 PR 은 **전이시키기 전에** 막는다.
        //
        // scan 이 excludedReason 붙은 컨텍스트를 eligible 에 넣지 않으므로 상태만
        // 바뀌고 리뷰는 영영 실행되지 않는다. 그냥 무동작이면 그나마 나은데,
        // AWAITING_AUTHOR/CONVERGED 였던 **영속 상태가 REVIEW_DUE 로 바뀌어 남는다.**
        // 나중에 제외를 풀면 작성자 응답도 새 커밋도 없이 리뷰가 돌아버린다.
        //
        // 일회성 우회로 만들지 않은 이유: skip 은 "확실히 하지 말 것" 이고 only
        // 보다도 강하게 잡아둔 조건이다. 버튼 하나로 뒤집히면 그 보증이 사라진다.
        //
        // 판정은 **두 갈래**다. skip/only 는 방금 1단계에서 바뀌었을 수 있으므로
        // 캐시가 아니라 지금 설정으로 다시 본다. 나머지(draft/authors/labels)는
        // GitHub 관측값이 있어야 알 수 있어 스캔이 남긴 값이 여전히 유효하다.
        const blocked = effectiveExclusion(target);
        if (blocked) {
          console.log(
            chalk.yellow(`  ⚠ ${key} 는 필터에 걸려 있습니다 (${blocked}) — 먼저 제외를 푸세요.`),
          );
          continue;
        }

        // REVIEW_DUE 가 아니면 강제로 되돌린다 — review --force 와 같은 경로다.
        if (target.state !== 'REVIEW_DUE') {
          const ev = FORCE_EVENTS[target.state];
          if (!ev || !canFire(target.state, ev)) {
            console.log(chalk.yellow(`  ⚠ ${key} 는 ${target.state} 에서 강제 실행할 수 없습니다.`));
            continue;
          }
          fire(target, ev, { note: 'UI: 지금 리뷰' });
          saveContext(cfg, target);
        }
        prioritized.add(key);
        console.log(chalk.cyan(`    지금 리뷰: ${key} — 큐 맨 앞으로 올립니다.`));
      }

      if (scopeChanged) {
        persistScope();
        progress.patch({ scope: describeScope(scope) }); // 헤더의 범위 표시도 갱신
        const bad = invalidPRRefs(scope.filters);
        if (bad.length > 0) {
          console.log(chalk.yellow(`  ⚠ 저장된 필터에 형식 오류가 남아 있습니다: ${bad.join(', ')}`));
        }
      }
      publishControl();
    };

    /**
     * 진행 중인 라운드 — 정규화 키 → 그 라운드가 붙잡은 컨텍스트 객체.
     *
     * **슬롯이 비면 바로 채운다** (`fill`). 예전에는 N건을 한꺼번에 시작하고 N건이 다
     * 끝나야 다시 스캔했다 — 라운드 편차가 2~25분이라 가장 느린 1건이 나머지 슬롯을
     * 통째로 묶었다. 그래서 이제 스캔이 라운드와 겹친다.
     *
     * 겹쳐도 되는 조건은 하나다: **진행 중인 PR 은 스캔이 손대지 않는다** (scan 이 이
     * 맵으로 걸러 낸다). 같은 PR 의 파일을 두 경로가 read-modify-write 하면 서로의 결과를
     * 덮어쓰고, 특히 syncPR 은 REVIEWING 을 "크래시 잔여" 로 보고 실패 처리한다 —
     * 사이클이 겹쳐 같은 PR 을 두 번 리뷰했던 f34146b 의 사고가 정확히 이 축이다.
     * 탭은 라운드마다 따로이고 진입·입력은 withTurn 이 한 줄로 세운다.
     *
     * **로그 꼬리표 판단보다 먼저 선언한다** — console 감싸기가 첫 줄부터 이걸 읽는다.
     */
    const liveKey = (c: Pick<PRContext, 'owner' | 'repo' | 'prNumber'>): string => ctxKey(c).toLowerCase();
    const pool = createRoundPool<QueueEntry, ChatGPTDriver | null>({
      key: (e) => liveKey(e.ctx),
      // 제한 없음(0)은 사실상 무한이다 — reviewBatchSize 의 해석을 그대로 쓴다.
      capacity: () => reviewBatchSize(cfg.maxConcurrentReviews, Number.MAX_SAFE_INTEGER),
      lease: (slot) => leaseTab(slot),
      release: () => releaseTabs(),
      run: async (e, tab, index, total) => {
        const outcome = await runQueued(e, index, total, tab);
        // 슬롯 0 은 브라우저 자체라 닫지 않고, 다음 라운드 전에 탭만 갈아 끼운다.
        if (outcome === 'failed') {
          if (tab && tab === driver) tab.retirePage();
          else await dropTab(tab).catch(() => {});
        }
        return outcome;
      },
      settled: (e, outcome) => settleRound(e, outcome),
      // 사이클 시작의 게이트와 같은 조건을 **라운드마다** 다시 본다 — 슬롯 채우기는 사이클 밖
      // (라운드 완료·--once 의 drain)에서도, 탭을 빌리는 대기 뒤에도 일어난다 (#53 리뷰).
      canStart: e => !stopRequested && !paused && !accountSwitch.blocked &&
        intents.pending === 0 && Date.now() >= quotaUntil && canStartRound(cfg, driver, e.ctx, opts.dryRun),
      onLeaseError: (e, remaining) => {
        const why = (e instanceof Error ? e.message : String(e)).split('\n')[0];
        console.log(chalk.yellow(`  ⚠ 추가 탭 준비 실패 — ${remaining}건은 다음 스캔에서 다시 채웁니다: ${why}`));
      },
    });
    /** 진행 중인 PR 의 컨텍스트 — 그 라운드가 쥔 객체다. 스캔은 이걸 건드리지 않는다. */
    const liveCtx = (c: Pick<PRContext, 'owner' | 'repo' | 'prNumber'>): PRContext | undefined =>
      pool.live.get(liveKey(c))?.ctx;

    // ── 터미널 로그 꼬리표 ──
    // 동시에 둘 이상 돌면 여러 라운드의 출력이 한 줄씩 번갈아 섞여서, 어느 PR 의
    // 줄인지 알 수 없으면 로그가 통째로 쓸모없어진다. 순차 실행(기본)일 때는
    // 붙이지 않는다 — 평소 화면을 바꾸지 않기 위해서다.
    //
    // **대시보드 미러(mirrorConsole)보다 먼저 감싼다.** 그래야 미러가 받는 텍스트는
    // 꼬리표 없는 원본이고, UI 는 LogLine.key 로 자기 방식대로 표시할 수 있다.
    // 되돌리지 않는다 — 이 감싸기의 수명은 watch 프로세스 자체다.
    const rawLog = console.log;
    const rawErr = console.error;
    const withTag = (args: unknown[]): unknown[] => {
      if (pool.live.size <= 1) return args;
      const key = progress.currentReview();
      if (!key) return args;
      return [chalk.dim(`[${key.split('/').pop()}]`), ...args];
    };
    console.log = (...args: unknown[]): void => rawLog(...withTag(args));
    console.error = (...args: unknown[]): void => rawErr(...withTag(args));

    // ── 관측 대시보드 ──
    // 브라우저를 띄우기 **전에** 켠다. 로그인 안내나 launch 실패도 대시보드
    // 로그에 남아야 터미널을 안 보고도 무슨 일인지 알 수 있다.
    let ui: UIServerHandle | null = null;
    if (opts.ui) {
      const port = Number(opts.uiPort ?? DEFAULT_UI_PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.log(chalk.red(`  ✗ 잘못된 포트: ${opts.uiPort}`));
        releaseLock();
        return;
      }
      try {
        ui = await startUIServer(port, {
          requestAccountSwitch: (action) => {
            if (opts.observe) throw new Error('관측 모드에서는 계정을 변경할 수 없습니다.');
            if (opts.once) throw new Error('일회 실행에서는 계정을 변경할 수 없습니다. serve로 실행해 주세요.');
            if (!browserReady) throw new Error('브라우저를 준비 중입니다. 잠시 기다려 주세요.');
            if (stopRequested) throw new Error('데몬을 종료 중입니다.');
            accountSwitch.request(action);
          },
          readInstructions: () => readInstructionsRaw(cfg),
          writeInstructions: (body) => saveInstructions(cfg, body),
          // 형식은 서버가 보고, 뜻은 여기서 본다 — 감시 범위와 모드를 아는 쪽이다.
          // 큐까지 흘려보낸 뒤 로그로만 알리면 "눌렀는데 아무 일도 안 남" 이 된다.
          validate: (intent): string | null => {
            const badRef = (r: string): string | null =>
              parsePRRef(r) ? null : `잘못된 PR 참조: "${r}" — 'owner/repo#12' 형식이어야 합니다.`;

            switch (intent.kind) {
              case 'reasoning-set':
                return rejectLevel(intent.value);
              case 'skip-add':
              case 'skip-remove':
                return badRef(intent.ref);
              case 'review-now': {
                const bad = badRef(intent.ref);
                if (bad) return bad;
                // 필터에 걸린 PR 은 스캔이 큐에 올리지 않는다. 202 로 받아두면
                // "큐 맨 앞으로" 라고 해놓고 아무 일도 안 일어난다 (그리고 상태만
                // 바뀐다 — applyIntents 주석 참고).
                const key = parsePRRef(intent.ref) as string;
                const target = findContext(key);
                if (!target) return `${intent.ref} 는 추적 중이 아닙니다.`;
                // applyIntents 와 같은 두 갈래 판정 (skip/only 는 지금 설정,
                // 나머지는 스캔이 남긴 값). 큐에 아직 적용 대기 중인 필터 변경까지는
                // 볼 수 없으므로 최종 권한은 루프에 있고, 여기는 즉시 피드백용이다.
                const blocked = effectiveExclusion(target);
                if (blocked) {
                  return `필터에 걸려 있어 실행할 수 없습니다 (${blocked}). 먼저 제외를 푸세요.`;
                }
                return null;
              }
              case 'only-set': {
                // 하나라도 틀리면 전체를 거부한다. 일부만 적용하면 '이것만' 이
                // 기존 한정 해제로 뒤집힌다 (applyIntents 주석 참고).
                const bad = intent.refs.map(badRef).filter(Boolean);
                return bad.length > 0 ? bad.join(' / ') : null;
              }
              case 'scope-set':
                return rejectScopeSet(intent.include);
              default:
                return null;
            }
          },
        });
        progress.patch({
          startedAt: Date.now(),
          scope: describeScope(scope),
          dryRun: opts.dryRun,
          // 붙는 쪽이 "이게 내 설치본의 데몬인가" 를 판정할 근거 (daemon-file.ts).
          instance: instanceId(cfg.dataDir),
          mode: opts.observe ? 'observe' : 'review',
        });
        console.log(chalk.cyan(`  ◆ 대시보드: ${ui.url}`) + chalk.dim('  (localhost 전용)'));

        // 붙으려는 쪽이 포트를 찾을 수 있게 남긴다. 잠금 해제와 같은 자리에
        // 걸어 어떤 반환 경로로 끝나도 정리되게 한다 (daemon-file.ts 참고).
        publishDaemonFile(cfg.dataDir, {
          ui: ui.url,
          pid: process.pid,
          root: process.cwd(),
          startedAt: new Date().toISOString(),
          mode: opts.observe ? 'observe' : 'review',
        });
        process.once('exit', () => clearDaemonFile(cfg.dataDir));
      } catch (e) {
        // 대시보드는 부가 기능이다 — 못 떠도 감시는 계속한다.
        console.log(
          chalk.yellow(`  ⚠ 대시보드를 띄우지 못했습니다: ${e instanceof Error ? e.message : String(e)}`),
        );
      }
    }

    // ── 관측 모드 ──
    // 리뷰를 실행하지 않으므로 브라우저를 아예 띄우지 않는다. ChatGPT 한도도,
    // Chrome 창도, 로그인도 필요 없다 — GitHub 폴링만 도는 완전한 무비용 모드다.
    if (opts.observe) {
      console.log(
        chalk.cyan('  ◆ 관측 모드 — 리뷰를 실행하지 않습니다') +
          chalk.dim(' (브라우저 미실행 · ChatGPT 한도 소비 없음)'),
      );
    } else {
      // 기동은 수십 초 걸리고 어디서든 막힐 수 있다. 단계마다 한 줄 남긴다 — 로그는
      // 대시보드에도 흐르므로, 멈춘 자리가 사용자에게 바로 보인다 (조용하다가 끝에
      // 한 줄만 나오면 진입 실패가 어느 단계였는지 알 수 없었다).
      const stage = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
        console.log(chalk.dim(`  ${label}…`));
        try { return await run(); }
        catch (e) {
          console.log(chalk.red(`  ✗ ${label} 실패: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`));
          throw e;
        }
      };
      driver = new ChatGPTDriver(cfg);
      const d = driver;
      await stage('브라우저 시작', () => d.launch(cfg.accountSwitchPending ? false : cfg.headless));
      await stage('ChatGPT 여는 중', () => d.navigateToChatGPT());

      if (!cfg.accountSwitchPending) {
        const user = await stage('로그인 확인', () => d.getSessionUser());
        if (!user) {
          console.log(chalk.red('  ✗ ChatGPT 로그인이 필요합니다. 먼저 setup 을 실행하세요.'));
          await driver.close();
          await ui?.close();
          return;
        }
        console.log(chalk.dim(`  계정: ${user.email ?? user.name}`));
        progress.patch({ account: user.email ?? user.name ?? null });
        await stage(`리뷰 프로젝트 진입 (${cfg.chatgptProjectName ?? cfg.chatgptProjectUrl})`, () => d.startNewChat());
        progress.patch({ project: await d.projectEntry() });
        await d.discoverReasoning();
        publishControl();
        console.log(chalk.dim('  프로젝트 자동 진입 확인 완료'));
      }
      browserReady = true;
    }

    // 여기까지 왔으면 초기화가 끝났다 — 관측 모드는 띄울 것이 없고, 리뷰 모드는
    // 브라우저·로그인·프로젝트 진입 확인을 통과했다. 이 값을 켜기 전까지 붙는 쪽은 기동
    // 성공으로 보지 않는다. UI 는 이보다 한참 먼저 열리기 때문이다
    // (Snapshot.ready 주석 참고 — 로그인 만료 시 곧 죽을 프로세스를 정상으로
    // 보고하던 자리다).
    progress.patch({ ready: !cfg.accountSwitchPending });
    accountSwitch.publish();
    if (ui && opts.open) openWithDefaultApp(ui.url);

    // 짧은 주기로 돌리면 매 사이클 출력은 소음이다. PR 상태가 바뀌었을 때만
    // 한 줄 찍고, 그 외에는 주기적 하트비트로만 살아있음을 알린다.
    const reported = new Map<string, string>();
    let lastHeartbeat = 0;
    let lastRemaining = -1; // 마지막 probe 가 보고한 GraphQL 잔여 한도
    let lastResetAt = 0;
    let lastCycleCost = 0; // 직전 사이클이 실제로 쓴 GraphQL point 합계
    let watchedRepos = 0; // 마지막 스캔에서 실제로 폴링한 레포 수
    /** 레포별 마지막 probe 시각 — resolve 를 기다리지 않는 레포를 늦추는 기준. */
    const lastProbeAt = new Map<string, number>();
    /** 레포별 마지막으로 관측한 열린 PR 수 — probe 를 건너뛴 주기의 표시용. */
    const lastOpenAt = new Map<string, number>();

    // 쿼터 쿨다운. 큐를 버리지 않고 이 시각까지 실행만 멈춘다.
    // watch 를 재시작해도 컨텍스트에서 복원되도록 시작 시 한 번 읽어둔다.
    let quotaUntil = quotaGateUntil(listContexts(cfg)) ?? 0;
    let quotaNotified = 0;
    let observeNotified = 0;
    let pauseNotified = 0;


    const reportIfChanged = (ctx: PRContext): void => {
      const key = ctxKey(ctx);
      // 제외 사유도 서명에 넣는다 — skip 을 넣거나 뺀 것도 상태 변화로 보고해야 한다.
      const sig = ctxSignature(ctx);
      if (reported.get(key) === sig) return;
      reported.set(key, sig);
      // REVIEW_DUE 인데 필터에 걸린 PR 을 상태만 찍으면 곧 리뷰될 것처럼 보인다.
      const excluded = ctx.excludedReason ? chalk.dim(`  — 제외: ${ctx.excludedReason}`) : '';
      console.log(
        `    ${chalk.dim(`${ctx.owner}/${ctx.repo}`)}#${String(ctx.prNumber).padEnd(5)} ` +
          `${stateBadge(ctx.state)} ${chalk.dim(ctx.title.slice(0, 45))}${excluded}`,
      );
    };

    /**
     * 스캔 — 감시 범위의 모든 레포를 동기화하고, 리뷰 후보 컨텍스트를 모은다.
     * 여기서는 리뷰를 실행하지 않는다. 실행 순서는 큐가 정한다.
     *
     */
    const scan = async (): Promise<{
      eligible: PRContext[];
      openCount: number;
      seen: PRContext[];
    }> => {
      progress.cycle({ scanning: true });
      // 한 스캔 안에서는 같은 시각을 쓴다 — 레포마다 now 가 달라지면 주기 판정이
      // 미세하게 어긋나 어떤 레포는 매번 한 박자씩 밀린다.
      const now = Date.now();
      // 이번 스캔에서 처음 본 PR 은 모두 이 시각으로 기록한다 — 큐 순서가 probe
      // 반환 순서(번호 내림차순)에 끌려가지 않게 한다 (createContext 주석 참고).
      const scanAt = new Date(now).toISOString();
      const discovered = await repoSource.list();
      // 진행 중인 PR 은 디스크 사본 대신 라운드가 쥔 객체를 쓴다 — 아래에서 건드리지 않고
      // 화면에만 그대로 싣는다 (pool 주석 참고).
      const all = listContexts(cfg).map((c) => liveCtx(c) ?? c);

      // GitHub 슬러그는 대소문자를 구분하지 않는다. 컨텍스트에 낡은 케이싱이
      // 남아 있으면 정확한 문자열 비교로는 "발견 목록에 없다" 고 오판해 같은
      // 레포가 두 번 들어가 주기마다 probe 를 두 번 쓴다 — 키를 접어서 본다.
      const discoveredKeys = new Set(discovered.map((s) => s.toLowerCase()));

      // 검색은 "열린 PR 이 있는 레포" 만 돌려준다. 어떤 레포의 마지막 PR 이 닫히면
      // 그 레포가 목록에서 사라지고, 추적 중이던 컨텍스트는 PR_CLOSED 를 못 받아
      // AWAITING_AUTHOR 같은 상태로 영원히 남는다. 아직 살아있는 컨텍스트가 있는
      // 레포는 범위 안이라면 계속 훑어서 종료까지 정리한다.
      const lingering = [
        ...new Set(
          all.filter((c) => c.state !== 'CLOSED').map((c) => `${c.owner}/${c.repo}`),
        ),
      ].filter(
        (s) =>
          !discoveredKeys.has(s.toLowerCase()) &&
          matchesScope(s, scope.include, scope.exclude ?? []),
      );

      const repos = [...discovered, ...lingering];
      const eligible: PRContext[] = [];
      let probedRepos = 0;
      // 이번 스캔이 실제로 손댄 컨텍스트. 대시보드는 이걸 그대로 보여준다.
      // listContexts 를 다시 읽지 않는 이유: 여기서 ctx.title·excludedReason 을
      // 이벤트 없이 갱신하는 경로가 있어 디스크가 아직 최신이 아닐 수 있다.
      const seen: PRContext[] = [];
      let openCount = 0;

      for (const repoSlug of repos) {
        const tracked = all.filter(
          (c) =>
            `${c.owner}/${c.repo}`.toLowerCase() === repoSlug.toLowerCase() &&
            c.state !== 'CLOSED',
        );

        // resolve 감지가 필요한 PR = AWAITING_AUTHOR.
        // PR.updatedAt 은 스레드 resolve 로 갱신되지 않으므로(실측) 스레드 상태를
        // 직접 조회해야 한다. 같은 쿼리에 alias 로 얹으면 추가 비용이 없다.
        const needThreads = tracked
          .filter((c) => c.state === 'AWAITING_AUTHOR')
          .map((c) => c.prNumber);

        // ── probe 주기 판정 ──
        //
        // probe 는 **레포당** 1 point 라 비용이 레포 수에 선형 비례한다 (실측: PR
        // 개수·alias 와 무관하게 항상 1). 레포 20개면 10초 주기가 시간당 7,200 point
        // 로 한도를 넘는다.
        //
        // 그런데 10초가 정말 필요한 건 `AWAITING_AUTHOR` 레포뿐이다 — 작성자가 방금
        // 응답했고 사람이 결과를 기다리는 상태다. 나머지에서 probe 가 잡는 것(새 PR ·
        // 새 커밋 · 닫힘)은 몇십 초 늦어도 무해하다. 라운드 자체가 2~15분이다.
        const hot = needThreads.length > 0;
        const since = now - (lastProbeAt.get(repoSlug) ?? 0);
        if (!hot && since < cfg.probeIdleIntervalMs) {
          // GitHub 을 부르지 않을 뿐, **이미 아는 컨텍스트는 그대로 큐에 남긴다.**
          // 여기서 빼면 REVIEW_DUE PR 이 건너뛴 주기마다 큐에서 사라져 리뷰 시작이
          // 들쭉날쭉해진다. 새 정보가 없을 뿐 판정이 바뀐 게 아니다.
          openCount += lastOpenAt.get(repoSlug) ?? tracked.length;
          for (const c of tracked) {
            if (liveCtx(c)) { seen.push(c); continue; }
            // excludedReason 은 probe 경로에서만 갱신된다. 건너뛰는 동안 사용자가
            // 건너뛰기/이것만을 눌렀다면 그 값은 낡았고, 그대로 믿으면 **방금 제외한
            // PR 을 리뷰해 버린다.** skip 은 "확실히 하지 말 것" 이라 즉시 들어야 한다.
            const reason = effectiveExclusion(c);
            if (reason) c.excludedReason = reason;
            else delete c.excludedReason;
            seen.push(c);
            if (!reason) eligible.push(c);
          }
          continue;
        }

        let probe;
        try {
          probe = await fetchRepoProbe(repoSlug, needThreads);
        } catch {
          console.log(chalk.yellow(`  ⚠ ${repoSlug} probe 실패 — 건너뜁니다.`));
          continue;
        }
        lastProbeAt.set(repoSlug, now);
        lastOpenAt.set(repoSlug, probe.prs.length);
        probedRepos++;
        openCount += probe.prs.length;
        // 잔여 한도는 사이클 끝에서 takeGraphQLUsage() 로 한 번에 읽는다.
        // probe 시점 값을 쓰면 폴백 동기화 이전 상태라 과대평가된다.
        if (probe.truncated) {
          console.log(
            chalk.yellow(
              `  ⚠ ${repoSlug} 열린 PR ${probe.totalOpen}건 중 ${probe.prs.length}건만 조회했습니다 (최근 갱신 순).`,
            ),
          );
        }

        // 추적 중이지만 열린 목록에 없는 PR → 닫힘 확인 (여기서만 개별 조회)
        for (const c of tracked) {
          if (!probe.prs.some((p) => p.number === c.prNumber)) {
            // 닫힘은 그 라운드가 끝난 뒤 다음 스캔이 잡는다.
            if (liveCtx(c)) { seen.push(c); continue; }
            await syncPR(cfg, c);
            reportIfChanged(c);
            seen.push(c);
          }
        }

        for (const pr of probe.prs) {
          const live = liveCtx({ owner: pr.owner, repo: pr.repo, prNumber: pr.number });
          if (live) { seen.push(live); continue; }
          const existing = loadContext(cfg, pr.owner, pr.repo, pr.number);
          const verdict = passesFilters(pr, scope.filters);

          if (pr.labelsTruncated && scope.filters?.labels?.length) {
            console.log(
              chalk.yellow(
                `  ⚠ ${repoSlug}#${pr.number} 라벨 목록이 잘렸습니다 — 라벨 조건을 확정할 수 없어 제외하지 않고 통과시킵니다.`,
              ),
            );
          }

          // 새로 추적을 시작할지의 판정.
          //
          // 필터에 걸린 PR 과 리뷰 요청받지 않은 PR 은 추적 자체를 시작하지 않는다.
          // 반대로 **이미 추적 중이면 계속 간다** — 리뷰를 게시하면 GitHub 이 리뷰
          // 요청을 해제하므로, 검색 결과만 믿으면 1차 라운드 직후 대상에서 빠져
          // 2차 라운드가 영영 오지 않는다.
          const admitted = verdict.ok && admitsNewPR(repoSource.targets, repoSlug, pr.number);
          if (!existing && !admitted) continue;

          const ctx = existing ?? createContext(pr, scanAt);
          ctx.title = pr.title;
          // 필터 판정을 컨텍스트에 남긴다 — queue 명령이 GitHub 을 다시 부르지 않고도
          // watch 와 같은 답을 낼 수 있어야 한다.
          if (verdict.ok) delete ctx.excludedReason;
          else ctx.excludedReason = verdict.reason;

          // 스택 PR 의 베이스 머지는 새 코드가 아니다 — head 만 옮기고 라운드를
          // 열지 않는다. **전이 판정보다 먼저** 해야 한다: syncPRFromProbe 가
          // head 차이를 보고 AUTHOR_RESPONDED 를 발화해 버리면 이미 늦다.
          // 조건에 안 맞으면 GitHub 을 부르지도 않는다 (absorbReviewedMerge 참고).
          if (ctx.headShaAtLastReview && pr.headSha !== ctx.headShaAtLastReview) {
            await absorbReviewedMerge(cfg, ctx, pr.headSha);
          }

          // 1단계: probe 만으로 전이 판정 (API 추가 호출 없음)
          const needsFull = syncPRFromProbe(cfg, ctx, pr);

          // 2단계: 모르는 스레드가 생겼을 때만 전체 동기화
          if (needsFull) {
            await syncPR(cfg, ctx);
          }

          reportIfChanged(ctx);
          seen.push(ctx);
          if (verdict.ok) eligible.push(ctx);
        }
      }

      // 실제로 GitHub 을 부른 레포 수. nextDelay 의 비용 추정과 대시보드 표시가
      // 둘 다 이 값을 봐야 "왜 이만큼 썼는지" 가 맞는다.
      watchedRepos = probedRepos;
      progress.cycle({ scanning: false, lastScanAt: Date.now() });
      return { eligible, openCount, seen };
    };

    /**
     * 한 사이클. 리뷰를 1건이라도 실행했으면 true.
     *
     * drain=false 면 큐의 맨 앞 1건만 돌린다. 라운드는 2~15분 걸리므로 그 사이
     * 다른 PR 의 상황이 바뀐다 — 한 건 끝날 때마다 다시 스캔해 우선순위를 새로
     * 매기는 편이 정확하다 (리뷰 직후 재스캔은 대기 없이 즉시 예약된다).
     */
    /**
     * 이번 사이클이 쓴 GraphQL 비용을 확정한다.
     * 어느 경로로 사이클이 끝나든 반드시 호출해야 한다 — 빠뜨리면 소모량이
     * 다음 사이클로 이월되어 실제보다 비싸 보이고 주기가 과하게 늘어난다.
     */
    const tally = (): number => {
      const usage = takeGraphQLUsage();
      lastCycleCost = usage.cost;
      lastRemaining = usage.remaining;
      lastResetAt = usage.resetAt;
      progress.cycle({ lastCost: usage.cost, remaining: usage.remaining });
      return usage.cost;
    };

    /** 대시보드에 이번 스캔 결과를 반영한다 (UI 가 꺼져 있으면 no-op). */
    const publish = (
      seen: PRContext[],
      queue: QueueEntry[],
      openCount: number,
      quotaAt: number,
    ): void => {
      if (!progress.enabled) return;
      progress.patch({
        queue: queue.map(toItem),
        // CLOSED 를 걸러내지 않는다. seen 은 이번 스캔이 손댄 것만 담는데,
        // CLOSED 컨텍스트는 PR_CLOSED 가 발화된 **그 한 번의 스캔**에서만 들어온다
        // (이후로는 tracked·lingering 이 둘 다 CLOSED 를 제외한다). 여기서 지우면
        // 소비자 입장에서는 카드가 조용히 사라질 뿐 종료를 관측할 방법이 없어져
        // notify 의 closed 이벤트가 영영 발생하지 않는다. 누적 걱정은 없다 —
        // 다음 스캔의 seen 에는 이미 없다.
        contexts: seen.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(toCard),
        quotaUntil: quotaAt > Date.now() ? quotaAt : null,
      });
      // 레포별 실제 조회 시각을 그대로 내보낸다 — 붙는 쪽이 "그 레포를 이번에
      // 정말 봤나" 를 판정해야 한다 (CycleInfo.probedAt 주석 참고).
      // 키는 소문자로 정규화한다. GitHub 레포 slug 는 대소문자를 구분하지 않고
      // `parsePRRef` 도 그 전제로 접어서 비교하는데, 여기만 원본 casing 을 쓰면
      // 붙는 쪽이 `owner/imagetoeditableppt` 로 조회했을 때 키가 안 맞아
      // "조회한 적 없다" 로 오판한다.
      progress.cycle({
        openCount,
        watchedRepos,
        probedAt: Object.fromEntries(
          [...lastProbeAt].map(([slug, at]) => [slug.toLowerCase(), at]),
        ),
      });
      publishControl();
    };

    /**
     * 이 슬롯이 쓸 탭 (슬롯 0 = 처음 띄운 탭).
     *
     * 동시에 도는 라운드는 **탭이 서로 달라야 한다.** 한 탭을 나눠 쓰면 한쪽이
     * 넣은 프롬프트가 다른 쪽 입력창에 들어가고, 전송 버튼 자리의 중지 버튼을
     * 눌러 남의 생성을 끊는다.
     *
     * 빌린 탭은 **도는 라운드가 하나도 없을 때 반납한다**(`releaseTabs`). 들고 있으면 제한
     * 없음으로 한 번 크게 돌린 뒤 수십 개가 데몬이 죽을 때까지 살아남아 메모리를 붙잡는다.
     * 다시 여는 값은 수백 ms 인데 라운드는 2~25분이라, 재사용해서 아낄 것이 없다.
     *
     * 같은 이유로 **라운드가 실패한 추가 탭은 바로 버린다**(`dropTab`). 탭에 남은 상태(공유
     * 초안의 사본 등)가 실패 원인이면 재시도가 같은 탭에서 같은 이유로 계속 막힌다 —
     * 2026-10-10 에 두 슬롯이 1분 반 동안 9번 막혔다. 슬롯 0 은 브라우저 자체라 닫지 않고
     * 탭만 갈아 끼운다(`retirePage`) — 두었더니 망가진 탭에서 6번 연속 실패했다 (2026-10-13).
     */
    const extraTabs = new Map<number, ChatGPTDriver>();
    const leaseTab = async (slot: number): Promise<ChatGPTDriver | null> => {
      if (!driver || slot === 0) return driver;
      let tab = extraTabs.get(slot);
      if (!tab) extraTabs.set(slot, tab = await driver.fork());
      return tab;
    };
    const dropTab = async (tab: ChatGPTDriver | null): Promise<void> => {
      for (const [slot, t] of extraTabs) if (t === tab) { extraTabs.delete(slot); await t.close(); }
    };
    const releaseTabs = async (): Promise<void> => {
      // 목록을 **먼저 비운다.** 하나씩 꺼내며 닫으면 닫는 동안 남은 탭을 fill 이 빌려 간다.
      const tabs = [...extraTabs.values()];
      extraTabs.clear();
      for (const tab of tabs) await tab.close();
    };

    /**
     * 큐 1건 실행 — 헤더 출력부터 라운드 종료까지.
     *
     * 뒤처리(settleRound)는 **그 라운드가 끝날 때** 한다. 동시 실행을 배치로 묶어
     * 끝에서만 하면 먼저 끝난 라운드의 결과(수렴·게시·큐에서 빠짐)가 가장 느린
     * 라운드가 끝날 때까지 화면에 나오지 않았다. 라운드 편차가 2~15분이라 그 지연이 그대로 체감된다 —
     * 로그에는 "응답 수신 완료"·"리뷰 게시 완료" 가 이미 흐르는데 대시보드만
     * 멎어 있어 사람이 "멈춘 건가" 로 읽는다.
     */
    const runQueued = async (
      entry: QueueEntry,
      index: number,
      total: number,
      tab: ChatGPTDriver | null,
    ): Promise<RoundOutcome> => {
      const { ctx, reason } = entry;
      console.log(
        chalk.bold(`\n  🔍 ${ctx.owner}/${ctx.repo}#${ctx.prNumber}`) +
          chalk.dim(`  [${QUEUE_REASON_LABELS[reason]}]`) +
          (total > 1 ? chalk.dim(`  대기열 ${index + 1}/${total}`) : ''),
      );
      try {
        return await progress.runReview(
          {
            key: ctxKey(ctx),
            title: ctx.title,
            url: ctx.prUrl,
            round: ctx.round + 1,
            reasonLabel: QUEUE_REASON_LABELS[reason],
            dryRun: opts.dryRun,
          },
          () => runRound(cfg, tab, ctx, { dryRun: opts.dryRun }),
        );
      } catch (e) {
        // runRound 는 스스로 던지지 않도록 만들어져 있다. 그래도 새어 나오면
        // **여기서 멈춘다** — 같이 도는 라운드들의 뒤처리(큐 갱신·쿼터 판정)까지
        // 함께 날아가면, 화면에는 끝난 것으로 보이는데 상태만 어긋난다.
        console.error(
          chalk.red(`  ✗ 라운드가 예외로 끝났습니다: ${e instanceof Error ? e.message : String(e)}`),
        );
        return 'failed';
      }
    };

    /** 라운드가 끝날 때마다 부른다 — watch 는 여기서 빈 슬롯을 바로 채우고 결과를 화면에 낸다. */
    let onRoundSettled: () => void = () => {};

    /** 한도는 계정 단위라 남은 큐도 지금은 못 돈다. 버리지 않고 미룬다. */
    const noteQuota = (): void => {
      if (Date.now() < quotaUntil) return; // 같이 돌던 라운드들이 한꺼번에 걸려도 한 번만 알린다
      quotaUntil = Date.now() + cfg.quotaCooldownMs;
      quotaNotified = Date.now();
      progress.patch({ quotaUntil });
      console.log(
        chalk.yellow(
          `\n  ⚠ 쿼터 한도 도달 — 큐를 보존하고 ${new Date(quotaUntil).toLocaleString('ko-KR')} 이후 재개합니다.`,
        ),
      );
    };

    /**
     * 라운드 1건의 뒤처리 — 슬롯이 빈 직후, 성공·실패 무관. 다른 라운드를 기다리지 않는다.
     * 실패한 라운드도 다음 사이클이 ERROR 배지와 재시도 대기를 화면에 낸다.
     */
    const settleRound = (entry: QueueEntry, outcome: string): void => {
      reported.set(ctxKey(entry.ctx), ctxSignature(entry.ctx));
      // 앞당기기는 1회성이다 — 돌고 나면 평소 우선순위로 돌아간다.
      prioritized.delete(parsePRRef(ctxKey(entry.ctx)) ?? '');
      if (outcome === 'quota') noteQuota();
      onRoundSettled();
    };

    /**
     * 한 사이클 — 스캔하고 빈 슬롯을 채운다. 라운드를 1건이라도 시작했으면 true.
     *
     * 라운드를 기다리지 않는다 (pool 주석). drain=true(--once)만 이 스캔의 큐를 끝까지
     * 비운다 — 슬롯이 비는 대로 같은 큐에서 채우고, 다시 스캔하지 않는다.
     */
    const loop = async (drain: boolean): Promise<boolean> => {
      // 사이클 시작 시점에 카운터를 비운다. 레포 탐색·probe 뿐 아니라 폴백 전체
      // 동기화·닫힘 확인·게시 후 동기화까지 모든 GraphQL 경로가 여기에 집계된다.
      takeGraphQLUsage();

      // 제어 의도는 진행 중인 라운드를 기다리지 않고 적용한다 — "지금 리뷰" 가 다음 빈 슬롯을
      // 바로 잡는다. 계정 전환만 도는 라운드가 없을 때까지 미룬다 (applyIntents 참고).
      await applyIntents();

      // 종료가 예약됐으면 **여기서 접는다.** 아래로 내려가면 이 사이클이 또
      // 라운드를 시작해 2~15분을 더 붙잡는다 — 사용자가 종료를 누른 뒤 그만큼
      // 더 기다리게 되고, 그 라운드는 어차피 버려질 수도 있다.
      if (stopRequested) return false;

      const { eligible, openCount, seen } = await scan();

      // '지금 리뷰' 로 지목된 PR 을 맨 앞으로. sort 는 안정적이므로 그 안에서는
      // buildQueue 가 매긴 원래 우선순위가 그대로 유지된다.
      const isPrioritized = (e: QueueEntry): boolean =>
        prioritized.has(parsePRRef(ctxKey(e.ctx)) ?? '');
      const queue = buildQueue(eligible).sort(
        (a, b) => Number(isPrioritized(b)) - Number(isPrioritized(a)),
      );

      // ── 쿼터 게이트: 큐는 보존하고 실행만 멈춘다 ──
      // 컨텍스트에서 다시 읽어 review 명령 등 다른 경로가 걸린 한도도 반영한다.
      // dry-run 은 상태를 전이시키지 않으므로 메모리 값도 함께 본다.
      quotaUntil = Math.max(quotaUntil, quotaGateUntil(eligible) ?? 0);
      publish(seen, queue, openCount, quotaUntil);

      // ── 관측 모드: 큐는 만들되 실행하지 않는다 ──
      // 쿼터 게이트보다 앞선다 — 리뷰를 안 하니 한도는 애초에 무관하다.
      if (opts.observe) {
        tally();
        if (queue.length > 0 && Date.now() - observeNotified > HEARTBEAT_MS) {
          observeNotified = Date.now();
          console.log(
            chalk.cyan(`    관측 모드 — 대기열 ${queue.length}건을 표시만 하고 실행하지 않습니다.`),
          );
        }
        return false;
      }

      // 계정 전환 로그인 대기 중이면 새 계정이 프로젝트 홈에 도착했는지 본다 (확인 버튼 대신).
      // 완료됐으면 **이번 큐를 버린다.** 위의 scan 이 이전 계정의 ctx(대화 URL·pendingSend·재시도
      // 횟수)로 만든 큐라, 그대로 채우면 첫 저장이 정리된 상태 파일을 덮어쓰고 새 계정으로는 못
      // 여는 옛 대화를 회수하려 든다 (#60 리뷰). 다음 사이클이 정리된 파일로 다시 스캔한다.
      if (await accountSwitch.autoComplete()) {
        await driver?.discoverReasoning();
        publishControl();
        quotaUntil = 0;
        tally();
        return false;
      }

      // ── 일시정지: 감시·동기화는 계속하고 실행만 멈춘다 ──
      if (paused || accountSwitch.blocked) {
        tally();
        if (queue.length > 0 && Date.now() - pauseNotified > HEARTBEAT_MS) {
          pauseNotified = Date.now();
          console.log(chalk.magenta(`    ⏸ 일시정지 중 — 대기열 ${queue.length}건 보존`));
        }
        return false;
      }

      if (queue.length > 0 && Date.now() < quotaUntil) {
        tally(); // 실행은 건너뛰어도 스캔 비용은 이번 사이클 몫이다
        if (Date.now() - quotaNotified > HEARTBEAT_MS) {
          quotaNotified = Date.now();
          console.log(
            chalk.magenta(
              `    쿼터 대기 — 큐 ${queue.length}건 보존 · ${new Date(quotaUntil).toLocaleString('ko-KR')} 이후 재개`,
            ),
          );
        }
        return false;
      }

      // 남은 의도(미뤄 둔 계정 전환)가 먼저다 — 새로 시작하지 않고 진행 중인 라운드가 빠지기를 기다린다.
      if (intents.pending > 0) {
        tally();
        return false;
      }

      let started = await pool.fill(queue);
      while (drain && pool.rounds.size > 0) {
        await Promise.race(pool.rounds);
        // 한도·중지·일시정지가 걸렸으면 fill 이 시작하지 않는다 — 남은 라운드만 기다린다.
        started += await pool.fill(queue);
      }

      // 사이클이 끝난 뒤에 집계한다 — 폴백 동기화 비용까지 포함된다.
      // (겹쳐 도는 라운드의 게시 후 동기화도 여기 섞인다 — 다음 주기가 조금 보수적이 될 뿐이다.)
      const cost = tally();

      // 아무 변화 없이 조용한 구간에서도 살아있음을 알린다
      if (started === 0 && pool.live.size === 0 && Date.now() - lastHeartbeat > HEARTBEAT_MS) {
        lastHeartbeat = Date.now();
        const at = new Date().toLocaleTimeString('ko-KR');
        const budget = lastRemaining >= 0 ? ` · 시간당 한도 ${lastRemaining.toLocaleString()}` : '';
        console.log(
          chalk.dim(
            `    ${at} · 감시 중 (레포 ${watchedRepos} · 열린 PR ${openCount}건, ${cost} point)${budget}`,
          ),
        );
      }

      return started > 0;
    };

    /**
     * 남은 GraphQL 한도에 맞춰 다음 대기 시간을 정한다.
     *
     * 비용은 레포 수가 아니라 **직전 사이클이 실제로 쓴 point 합계**로 계산한다.
     * awaiting PR 이 많으면 alias 가 청크로 나뉘어 레포당 1 을 넘기 때문에,
     * 레포 수로 추정하면 실제 소모를 과소평가한다.
     */
    const nextDelay = (): number => {
      const base = cfg.watchIntervalMs;
      if (lastRemaining < 0) return base;

      // 폴백도 설정값(watchRepos)이 아니라 실제로 폴링한 레포 수를 쓴다.
      // 계정 모드에서는 watchRepos 가 비어 있고 레포 수는 실행 중에 늘어난다.
      const perScan = Math.max(1, lastCycleCost || watchedRepos);
      const scaled = pollDelay(base, perScan, lastRemaining, lastResetAt);
      if (scaled <= base) return base;
      console.log(
        chalk.yellow(
          `    ⚠ 시간당 한도 ${lastRemaining.toLocaleString()} — 주기를 ${formatDuration(scaled)} 로 자동 상향`,
        ),
      );
      return scaled;
    };

    // --once 는 1회 스캔이므로 그 스캔에서 나온 큐를 끝까지 소진한다.
    // --once는 다음 사이클이 없어 실패를 삼키면 exit 0으로 정상 종료되어
    // cron/CI가 감지할 수 없으므로 예외를 그대로 흘린다. 반복 watch에서만
    // 다음 사이클로 복구하기 위해 예외를 소비한다.
    if (opts.once) {
      await loop(true);
      await driver?.close();
      await ui?.close();
      releaseLock();
      return;
    }

    // 다음 스캔은 사이클이 끝난 뒤에만 예약한다 — **사이클끼리는** 겹치지 않는다.
    //
    // setInterval 은 리뷰 한 건이 폴링 간격보다 오래 걸릴 때 (실측 9~15분 vs 5분)
    // 사이클을 겹치게 만들었다. 겹친 사이클들은 같은 PR 을 동시에 리뷰해 중복
    // 리뷰를 게시하고, 브라우저 페이지 하나를 서로 다투다 전송·수신에도 실패했다.
    // 라운드는 이제 사이클과 겹치지만, 같은 PR 은 pool 이 막고 탭은 라운드마다 따로다.
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;
    let cycleRunning = false;
    /** 사이클 도중에 라운드가 끝났다 — 이 사이클이 끝나는 대로 한 번 더 돈다. */
    let rerun = false;

    const cleanup = async () => {
      stopped = true;
      intents.onPending = undefined;
      if (timer) clearTimeout(timer);
      await driver?.close();
      await ui?.close();
      releaseLock();
      process.exit(0);
    };

    const runCycle = async (): Promise<void> => {
      if (stopped) return;
      if (cycleRunning) { rerun = true; return; }
      cycleRunning = true;
      try {
        await loop(false);
      } catch (e) {
        console.error(chalk.red('  ✗ 스캔 실패:'), e instanceof Error ? e.message : String(e));
      }
      cycleRunning = false;
      // 종료 요청은 도는 라운드가 없을 때만 적용된다(applyIntents) — 라운드 중간에
      // 끊으면 이미 소비한 대화 한도로 만든 응답을 버린다.
      if (stopRequested) {
        // 도는 라운드는 끊지 않는다 — 마지막 라운드의 완료(onRoundSettled)가 이 자리로 다시 온다.
        if (pool.live.size > 0) return;
        console.log(chalk.magenta('\n  ■ 종료합니다 (요청됨).'));
        await cleanup();
        return;
      }
      // 라운드가 끝났거나 적용할 의도가 있으면 대기 없이 — 빈 슬롯 채우기와 결과 반영이
      // 폴링 주기만큼 늦지 않게 한다.
      const now = rerun || (intents.pending > 0 && pool.live.size === 0);
      rerun = false;
      scheduleNext(now ? 0 : nextDelay());
    };

    const scheduleNext = (delayMs: number): void => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      progress.cycle({ nextScanAt: Date.now() + delayMs });
      timer = setTimeout(() => void runCycle(), delayMs);
    };

    // 라운드가 끝나면 바로 다음 사이클 — 빈 슬롯을 채우고 결과를 화면에 낸다.
    onRoundSettled = () => {
      if (cycleRunning) rerun = true;
      else scheduleNext(0);
    };
    // 의도가 들어오면 바로 다음 사이클 — "지금 리뷰" 가 폴링 주기를 기다리지 않는다.
    intents.onPending = () => {
      if (cycleRunning) rerun = true;
      else scheduleNext(0);
    };

    await runCycle(); // 첫 사이클 — 다음 예약까지 스스로 한다

    console.log(
      chalk.dim(
        `\n  ${formatDuration(cfg.watchIntervalMs)}마다 스캔합니다 (리뷰 슬롯이 비면 즉시 채웁니다). Ctrl+C 로 종료.\n`,
      ),
    );
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
  });

// ── stop ──
//
// 데몬을 끄는 **사람용 문**이다. 스킬이 쓰는 클라이언트(scripts/daemon.mjs)에는
// 이 동사가 없다 — 여러 세션이 같은 데몬을 쓰는데 한 세션이 남의 리뷰를 끊을 수
// 있으면 안 되기 때문이다. 백그라운드로 띄운 데몬은 Ctrl+C 를 받을 터미널이
// 없으므로, 이 명령과 대시보드 종료 버튼이 유일한 정상 종료 경로다.

const STOP_PORT_WALK = 10;

/**
 * **이 설치본의** 살아 있는 대시보드를 찾는다.
 *
 * 포트가 열려 있다는 것만으로 받아들이면 안 된다 — 잠금은 dataDir 단위인데
 * 포트는 머신 전체에서 공유되므로, 체크아웃이 둘이면 4478·4479 에 서로 다른
 * 설치본의 데몬이 뜬다. 그대로 붙으면 남의 데몬을 종료하게 된다.
 * 그래서 스냅샷의 instance 를 대조하고, **밝히지 않는 데몬은 거부한다**
 * (구버전이다 — 모르는 값으로 전진하면 그게 바로 막으려던 사고다).
 */
async function findDashboard(dataDir: string, recorded: string | null): Promise<string | null> {
  const want = instanceId(dataDir);
  const candidates = recorded ? [recorded] : [];
  for (let i = 0; i < STOP_PORT_WALK; i++) {
    const u = `http://127.0.0.1:${DEFAULT_UI_PORT + i}`;
    if (u !== recorded) candidates.push(u);
  }
  for (const ui of candidates) {
    try {
      const res = await fetch(`${ui}/api/state`, { signal: AbortSignal.timeout(1_500) });
      if (!res.ok) continue;
      const body = (await res.json()) as { snapshot?: { instance?: string | null } };
      if (body.snapshot?.instance === want) return ui;
    } catch {
      /* 다음 후보 */
    }
  }
  return null;
}

program
  .command('stop')
  .description('돌고 있는 리뷰 데몬을 종료한다 (진행 중인 라운드는 끝까지 마친다)')
  .option('--now', '라운드 종료를 기다리지 않고 즉시 끝낸다 (진행 중인 응답을 버린다)', false)
  .action(async (opts: { now: boolean }) => {
    const cfg = loadConfig();
    const info = readDaemonFile(cfg.dataDir);

    if (opts.now) {
      // **pid 는 안내 파일이 아니라 잠금에서 얻는다.** daemon.json 은 강제
      // 종료·크래시 뒤에 남을 수 있고, 그 사이 OS 가 pid 를 재사용했으면
      // 거기 적힌 번호는 무관한 프로세스를 가리킨다 — 그걸 죽이면 남의
      // 작업을 날린다. 포트를 쥔 쪽만이 지금 살아 있는 주인이다.
      const owner = await probeLock(cfg.dataDir);
      if (owner === 'gone') {
        console.log(chalk.dim('  실행 중인 데몬이 없습니다 (잠금이 비어 있습니다).'));
        if (info) console.log(chalk.dim(`    ${cfg.dataDir}/daemon.json 은 잔여물입니다 — 무시합니다.`));
        return;
      }
      if (owner === 'foreign') {
        console.log(chalk.red('  ✗ 잠금 포트를 다른 프로그램이 쓰고 있어 주인을 확인할 수 없습니다.'));
        console.log(chalk.dim('    확인되지 않은 pid 는 종료하지 않습니다.'));
        return;
      }
      // 진행 중인 라운드가 있으면 이미 소비한 대화 한도가 버려진다. 그래도
      // 응답이 멎어 15분을 기다리는 상황에서는 이 문이 필요하다.
      try {
        process.kill(owner.pid);
        console.log(chalk.yellow(`  ■ 데몬(pid ${owner.pid} · ${owner.command})을 즉시 종료했습니다.`));
        console.log(chalk.dim('    진행 중이던 라운드가 있었다면 그 응답은 버려집니다.'));
      } catch (e) {
        console.log(chalk.red(`  ✗ 종료하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`));
        console.log(chalk.dim('    이미 끝났을 수 있습니다.'));
      }
      return;
    }

    const ui = await findDashboard(cfg.dataDir, info?.ui ?? null);

    if (!ui) {
      console.log(chalk.dim('  이 설치본의 대시보드를 찾지 못했습니다.'));
      console.log(
        chalk.dim(
          '    이미 종료됐거나, --ui 없이 떠 있거나, instance 를 알리지 않는 구버전일 수 있습니다.',
        ),
      );
      console.log(chalk.dim('    프로세스를 확실히 끝내려면  npm run dev -- stop --now'));
      return;
    }

    try {
      const res = await fetch(`${ui}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || body.ok === false) {
        console.log(chalk.red(`  ✗ 종료 요청 실패: ${body.error ?? `HTTP ${res.status}`}`));
        return;
      }
      console.log(chalk.magenta(`  ■ 종료를 요청했습니다 — ${ui}`));
      console.log(
        chalk.dim('    진행 중인 라운드가 있으면 그 라운드를 마친 뒤 종료합니다 (최대 15분).'),
      );
      console.log(chalk.dim('    즉시 끝내려면  npm run dev -- stop --now'));
    } catch (e) {
      console.log(chalk.red(`  ✗ 종료 요청 실패: ${e instanceof Error ? e.message : String(e)}`));
    }
  });

// ── queue ──

program
  .command('queue')
  .description('리뷰 대기열 조회 — 데몬이 처리할 순서대로')
  .option('--json', 'JSON 으로 출력 (UI/스크립트 연동용)', false)
  .action((opts: { json: boolean }) => {
    const cfg = loadConfig();
    ensureDataDir(cfg);

    // 큐는 저장되지 않는다 — 컨텍스트에서 매번 다시 계산한다 (queue.ts 참고).
    //
    // watch 와 같은 범위·필터를 적용해야 "watch 가 처리할 대기열" 이라는 말이
    // 사실이 된다. 범위는 여기서 글롭으로 판정하고, draft/라벨 필터는 스캔이
    // 남겨둔 excludedReason 을 buildQueue 가 읽는다 (GitHub 재조회 없음).
    // 범위 설정이 없으면 watch 자체가 돌지 않는다. 그런 상태에서 저장 컨텍스트를
    // 실행 대기열로 보여주면 처리될 수 없는 PR 을 처리될 것처럼 광고하게 된다.
    const scope = resolveWatchScope(cfg);
    const all = listContexts(cfg);
    const inScope = (c: PRContext): boolean =>
      !!scope && matchesScope(`${c.owner}/${c.repo}`, scope.include, scope.exclude ?? []);

    const scoped = all.filter(inScope);
    const entries = buildQueue(scoped);
    const blockedUntil = quotaGateUntil(scoped);

    // 숨긴 것은 반드시 세어서 알린다 — 조용히 빠지면 "대기열 0건" 이 거짓이 된다.
    const hiddenOutOfScope = all.filter((c) => c.state === 'REVIEW_DUE' && !inScope(c)).length;
    const hiddenFiltered = scoped.filter(
      (c) => c.state === 'REVIEW_DUE' && !!c.excludedReason,
    ).length;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            blockedUntil: blockedUntil ? new Date(blockedUntil).toISOString() : null,
            // false 면 watch 가 돌 수 없는 상태다 — 소비자가 "대기열 0건" 을
            // 정상으로 오해하지 않도록 설정 미완료를 명시한다.
            scopeConfigured: !!scope,
            hidden: { outOfScope: hiddenOutOfScope, filtered: hiddenFiltered },
            entries: entries.map((e: QueueEntry) => ({
              owner: e.ctx.owner,
              repo: e.ctx.repo,
              prNumber: e.ctx.prNumber,
              title: e.ctx.title,
              url: e.ctx.prUrl,
              round: e.ctx.round,
              tier: e.tier,
              reason: e.reason,
              waitingSince: e.waitingSince,
              waitingMs: e.waitingMs,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    banner();
    if (!scope) {
      console.log(chalk.red('  ✗ 감시 범위가 설정되지 않았습니다 — watch 가 처리할 대기열이 없습니다.'));
      console.log(chalk.dim('    pr-review.config.json 의 watch.include 를 채우세요.'));
      if (hiddenOutOfScope > 0) {
        console.log(chalk.dim(`    (추적 기록은 ${hiddenOutOfScope}건 있지만 범위 밖입니다 — status 로 확인하세요.)`));
      }
      console.log();
      return;
    }
    if (blockedUntil) {
      console.log(
        chalk.magenta(
          `  ⏸ 쿼터 대기 중 — ${new Date(blockedUntil).toLocaleString('ko-KR')} 이후 재개`,
        ),
      );
      console.log(chalk.dim('    대기열은 그대로 보존됩니다.\n'));
    }
    /** 범위·필터로 감춘 항목을 알린다 (조용히 빠지면 대기열이 거짓말을 한다). */
    const reportHidden = (): void => {
      if (hiddenOutOfScope > 0) {
        console.log(chalk.dim(`  · 감시 범위 밖 ${hiddenOutOfScope}건은 표시하지 않았습니다.`));
      }
      if (hiddenFiltered > 0) {
        console.log(chalk.dim(`  · 필터에 걸린 ${hiddenFiltered}건은 표시하지 않았습니다.`));
      }
    };

    if (entries.length === 0) {
      console.log(chalk.dim('  대기열이 비어 있습니다.'));
      reportHidden();
      console.log();
      return;
    }

    console.log(chalk.bold(`  대기열 ${entries.length}건`) + chalk.dim('  (위에서부터 처리)'));
    entries.forEach((e, i) => {
      console.log(
        `  ${String(i + 1).padStart(2)}. ${chalk.bold(ctxKey(e.ctx))}` +
          `  ${chalk.cyan(`[${QUEUE_REASON_LABELS[e.reason]}]`)}` +
          `  ${chalk.dim(`대기 ${formatWaiting(e.waitingMs)}`)}`,
      );
      console.log(chalk.dim(`      ${e.ctx.title.slice(0, 60)}`));
    });
    reportHidden();
    console.log();
  });

// ── status ──

program
  .command('status [pr]')
  .description('추적 중인 PR 상태 조회 (pr 지정 시 상세 뷰)')
  .option('--json', 'JSON 으로 출력 (UI/스크립트 연동용)', false)
  .action(async (pr: string | undefined, opts: { json: boolean }) => {
    const cfg = loadConfig();
    ensureDataDir(cfg);

    // ── 전체 목록 ──
    if (!pr) {
      const all = listContexts(cfg);
      if (opts.json) {
        console.log(JSON.stringify(all, null, 2));
        return;
      }
      banner();
      if (all.length === 0) {
        console.log(chalk.dim('  추적 중인 PR 이 없습니다.\n'));
        return;
      }
      for (const c of all) {
        const threads = c.threads.length;
        const resolved = c.threads.filter((t) => t.isResolved).length;
        console.log(
          `  ● ${chalk.bold(`${c.owner}/${c.repo}#${c.prNumber}`)}  ${stateBadge(c.state)}` +
            `  ${c.round}라운드 · 요청 ${c.requestedCount}개` +
            (threads > 0 ? ` · 스레드 ${resolved}/${threads} 해결` : ''),
        );
        console.log(chalk.dim(`      ${c.title.slice(0, 60)}`));
      }
      console.log();
      return;
    }

    // ── 상세 뷰 ──
    const { owner, repo, number } = await parsePRInput(pr);
    const ctx = loadContext(cfg, owner, repo, number);
    if (!ctx) {
      console.log(chalk.dim(`\n  ${owner}/${repo}#${number} — 추적 기록 없음\n`));
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify(ctx, null, 2));
      return;
    }

    banner();
    console.log(chalk.bold(`  ${ctx.title}`));
    console.log(chalk.dim(`  ${ctx.prUrl}\n`));
    console.log(`  상태:       ${stateBadge(ctx.state)}`);
    console.log(`  라운드:     ${ctx.round}회 완료`);
    console.log(`  요청 누적:  ${ctx.requestedCount}개 코멘트`);
    if (ctx.conversationUrl) {
      const turns = ctx.conversationTurns ?? ctx.round - (ctx.conversationStartRound ?? ctx.round) + 1;
      console.log(`  대화:       ${ctx.conversationUrl} ${chalk.dim(`(${turns}회 전송)`)}`);
    }
    if (ctx.quotaRetryAt) {
      console.log(`  쿼터 해제:  ${new Date(ctx.quotaRetryAt).toLocaleString('ko-KR')}`);
    }
    if (ctx.lastError) console.log(chalk.red(`  마지막 오류: ${ctx.lastError.slice(0, 100)}`));
    console.log(chalk.dim(`  다음 액션:  ${NEXT_ACTION_HINTS[ctx.state]}`));

    if (ctx.threads.length > 0) {
      console.log(chalk.bold(`\n  스레드 (${ctx.threads.length})`));
      for (const t of ctx.threads) {
        const mark = t.isResolved ? chalk.green('✓') : chalk.yellow('○');
        const extra = !t.isResolved && t.authorReplied ? chalk.dim(' (답변 있음)') : '';
        console.log(`   ${mark} [${t.round}차] ${t.path}:${t.line ?? '?'} — ${chalk.dim(t.snippet.slice(0, 60))}${extra}`);
      }
    }

    if (ctx.history.length > 0) {
      console.log(chalk.bold('\n  최근 이벤트'));
      for (const h of ctx.history.slice(-8)) {
        const ts = new Date(h.at).toLocaleString('ko-KR');
        console.log(
          `   ${chalk.dim(ts)}  ${h.from} ${chalk.dim('→')} ${chalk.bold(h.to)}  ${chalk.cyan(h.event)}` +
            (h.note ? chalk.dim(`  ${h.note}`) : ''),
        );
      }
    }
    console.log();
  });

// ── graph ──

program
  .command('graph [pr]')
  .description('상태 머신 mermaid 다이어그램 출력 (pr 지정 시 현재 상태 강조)')
  .action(async (pr: string | undefined) => {
    const cfg = loadConfig();
    let current: PRState | undefined;
    if (pr) {
      const { owner, repo, number } = await parsePRInput(pr);
      current = loadContext(cfg, owner, repo, number)?.state;
    }
    console.log('```mermaid');
    console.log(toMermaid(current));
    console.log('```');
    console.log(chalk.dim('\n  → GitHub 마크다운이나 mermaid.live 에 붙여넣으면 렌더링됩니다.\n'));
  });

// ── rounds ──

program
  .command('rounds <pr>')
  .description('특정 PR 의 리뷰 라운드 이력 조회')
  .action(async (pr: string) => {
    banner();
    const cfg = loadConfig();
    const { owner, repo, number } = await parsePRInput(pr);
    const ctx = loadContext(cfg, owner, repo, number);

    if (!ctx) {
      console.log(chalk.dim(`  ${owner}/${repo}#${number} — 리뷰 기록 없음\n`));
      return;
    }

    console.log(chalk.bold(`  ${ctx.title}`));
    console.log(chalk.dim(`  ${ctx.prUrl}\n`));

    const posted = ctx.history.filter(
      (h) => h.event === 'POSTED_COMMENTS' || h.event === 'POSTED_CLEAN',
    );
    if (posted.length === 0) {
      console.log(chalk.dim('  완료된 리뷰 라운드가 없습니다.\n'));
      return;
    }
    posted.forEach((h, i) => {
      const ts = new Date(h.at).toLocaleString('ko-KR');
      console.log(`  ${chalk.cyan(`${i + 1}차`)}  ${ts}  ${chalk.dim(h.note ?? '')}`);
    });
    console.log();
  });

// ── run ──

// commander 의 async 액션에서 발생한 오류가 스택 트레이스로 노출되지 않도록 한다.
process.on('unhandledRejection', (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(chalk.red('\n  ✗ 오류:'), msg, '\n');
  process.exit(1);
});

program.parse();
