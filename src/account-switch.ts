import { patchConfigFile } from './config.js';
import type { ChatGPTDriver } from './chatgpt.js';
import { intents, type AccountSwitchAction } from './intents.js';
import { progress, type Snapshot } from './progress.js';
import { releaseConversation } from './reviewer.js';
import { fire } from './state/machine.js';
import { listContexts, saveContext } from './state/store.js';
import type { AppConfig } from './types.js';

type User = Awaited<ReturnType<ChatGPTDriver['getSessionUser']>>;
type Pending = NonNullable<AppConfig['accountSwitchPending']>;
const userKey = (user: User): string => typeof user?.id === 'string' && user.id
  ? user.id : typeof user?.email === 'string' ? user.email.toLowerCase() : '';

/**
 * 로그인 대기가 멈춰 있는 이유. 자동 확인은 조건이 안 맞으면 아무 일도 하지 않으므로, 이유를
 * 화면에 두지 않으면 "도착하면 자동으로 확인합니다" 만 떠 있는 채 리뷰가 멈춘 것으로 보인다
 * (2026-12-16 — 이전 계정 그대로 프로젝트 홈에서 기다렸고, 그 창을 닫자 브라우저가 없는데도
 * 같은 안내가 남았다).
 */
const SAME_ACCOUNT = '이전 계정이 그대로 로그인되어 있습니다. 로그아웃 후 사용할 계정으로 로그인하거나, 계정을 바꾸지 않으려면 변경 취소를 눌러 주세요.';
const WINDOW_CLOSED = '로그인 창이 닫혔습니다. 로그인 창 다시 열기로 계속하거나, 변경 취소로 이전 계정에 돌아가세요.';

/** HTTP는 예약만 한다. 브라우저와 상태 파일 변경은 루프의 안전 지점에서 한다. */
export class AccountSwitch {
  state: NonNullable<Snapshot['accountSwitch']>;

  constructor(private cfg: AppConfig, private driver: () => ChatGPTDriver) {
    this.state = { phase: cfg.accountSwitchPending ? 'login' : 'idle' };
  }

  get blocked(): boolean {
    return this.state.phase !== 'idle' && this.state.phase !== 'complete';
  }

  publish(): void {
    progress.patch({ accountSwitch: { ...this.state } });
  }

  request(action: AccountSwitchAction): void {
    if (['queued', 'opening', 'checking', 'restoring'].includes(this.state.phase)) {
      throw new Error('계정 전환 요청을 처리 중입니다. 잠시 기다려 주세요.');
    }
    if (action !== 'start' && !this.cfg.accountSwitchPending) {
      throw new Error(action === 'cancel' ? '진행 중인 계정 변경이 없습니다.' : '계정 변경을 먼저 시작해 주세요.');
    }
    this.state = { phase: action === 'start' ? 'queued' : action === 'complete' ? 'checking' : 'restoring' };
    this.publish();
    progress.control({ pendingIntents: intents.push({ kind: 'account-switch', action }) });
  }

  /**
   * 로그인 대기 중 새 계정이 프로젝트 홈에 들어와 있으면 확인 버튼을 기다리지 않고 완료한다.
   * 같은 (계정, 주소)는 한 번만 시도한다 — 실패하면 오류가 화면에 남고, 재시도는 버튼이나 주소 변경으로.
   * 완료할 수 없으면 그 이유(창이 닫힘 · 이전 계정 그대로)를 화면에 둔다.
   */
  async autoComplete(): Promise<boolean> {
    const pending = this.cfg.accountSwitchPending;
    if (this.state.phase !== 'login' || !pending) return false;
    const driver = this.driver();
    if (!driver.hasOpenPage()) return this.waitingFor(WINDOW_CLOSED);
    const url = driver.projectHomeUrl();
    if (!url) return this.waitingFor(null);
    const key = userKey(await driver.getSessionUser());
    // 세션을 묻는 사이 버튼 요청(취소·확인·다시 열기)이 접수됐으면 상태는 그 요청의 것이다 (#75 리뷰).
    if (this.state.phase !== 'login') return false;
    if (key === pending.previousUser) return this.waitingFor(SAME_ACCOUNT);
    this.waitingFor(null);
    if (!key) return false;
    const attempt = `${key} ${url}`;
    if (attempt === this.lastAuto) return false;
    this.lastAuto = attempt;
    this.state = { phase: 'checking' };
    this.publish();
    return this.apply('complete');
  }

  private lastAuto = '';

  /**
   * 자동 확인이 기다리는 이유를 화면에 맞춘다. 바뀔 때만 내보낸다 (스캔마다 불린다).
   * 이유가 사라지면 자기가 띄운 안내만 지운다 — 버튼으로 받은 다른 오류는 사람이 읽을 때까지 둔다.
   */
  private waitingFor(reason: string | null): false {
    const own = this.state.error === SAME_ACCOUNT || this.state.error === WINDOW_CLOSED;
    const error = reason ?? (own ? undefined : this.state.error);
    if (error !== this.state.error) {
      this.state = error ? { phase: 'login', error } : { phase: 'login' };
      this.publish();
    }
    return false;
  }

  /** @returns 새 계정으로 전환을 마쳤으면 true (호출부가 이전 계정의 쿼터 대기를 푼다). */
  async apply(action: AccountSwitchAction): Promise<boolean> {
    const oldProject = { chatgptProjectUrl: this.cfg.chatgptProjectUrl, chatgptProjectName: this.cfg.chatgptProjectName };
    try {
      const driver = this.driver();
      if (action === 'start') {
        this.state = { phase: 'opening' };
        this.publish();
        if (!this.cfg.accountSwitchPending) {
          const previousUser = userKey(await driver.getSessionUser());
          if (!previousUser) throw new Error('현재 계정을 확인하지 못했습니다. 브라우저 로그인 상태를 확인해 주세요.');
          // 브라우저를 건드리기 전에 저장한다. 재시작해도 검증 전에는 실행 금지.
          const pending = { previousUser };
          patchConfigFile({ accountSwitchPending: pending });
          this.cfg.accountSwitchPending = pending;
        }
        progress.patch({ ready: false, account: null });
        await driver.openAccountBrowser();
        this.state = { phase: 'login' };
        return false;
      }

      const pending = this.cfg.accountSwitchPending;
      if (!pending) throw new Error('계정 변경을 먼저 시작해 주세요.');
      if (action === 'cancel') {
        await this.restore(driver, pending);
        return false;
      }
      const user = await driver.getSessionUser();
      const key = userKey(user);
      if (!key) throw new Error('새 계정으로 로그인한 뒤 ChatGPT 프로젝트 홈을 열어 주세요.');
      if (key === pending.previousUser) throw new Error(SAME_ACCOUNT);
      // 열린 프로젝트의 URL·이름을 읽고 사이드바를 통한 재진입까지 검증한다.
      await driver.registerProject();
      const project = await driver.projectEntry();
      if (userKey(await driver.getSessionUser()) !== key) throw new Error('확인 중 계정이 바뀌었습니다. 다시 확인해 주세요.');

      // 여기부터 이전 계정의 대화·회수 기록을 지운다. 되돌릴 수 없으므로 먼저 남긴다 — 그 뒤로는
      // 취소(이전 계정으로 재개)를 받지 않고 완료만 허용한다. 일부만 지운 상태를 이전 계정의 것으로
      // 보고 재개하면 회수 기록을 잃은 PR 이 같은 질문을 다시 보낸다 (#75 리뷰).
      const committed = { ...pending, cleanupStarted: true };
      patchConfigFile({ accountSwitchPending: committed });
      this.cfg.accountSwitchPending = committed;

      // 이전 계정의 대화/전송 회수/쿼터를 새 계정으로 넘기지 않는다.
      // 실패·크래시 시 pending을 남겨 일부만 정리된 상태로 실행하지 않는다.
      for (const ctx of listContexts(this.cfg)) {
        releaseConversation(ctx);
        delete ctx.quotaRetryAt;
        ctx.retryCount = 0;
        if (ctx.state === 'QUOTA_BLOCKED') fire(ctx, 'COOLDOWN_ELAPSED', { note: 'ChatGPT 계정 변경' });
        saveContext(this.cfg, ctx);
      }
      patchConfigFile({ chatgptProjectUrl: project.url, chatgptProjectName: project.name, accountSwitchPending: null });
      Object.assign(this.cfg, { chatgptProjectUrl: project.url, chatgptProjectName: project.name, accountSwitchPending: null });
      this.state = { phase: 'complete' };
      progress.patch({ ready: true, account: user?.email ?? user?.name ?? key, project, quotaUntil: null });
      console.log(`  ✓ 계정 변경 완료 — ${user?.email ?? key} · ${project.name}\n    ${project.url}`);
      return true;
    } catch (error) {
      Object.assign(this.cfg, oldProject);
      this.state = { phase: this.cfg.accountSwitchPending ? 'login' : 'idle', error: error instanceof Error ? error.message : String(error) };
      console.log(`  ⚠ 계정 변경: ${this.state.error}`);
      return false;
    } finally {
      this.publish();
    }
  }

  /**
   * 계정을 바꾸지 않고 돌아간다. 상태 파일(대화·전송 회수·쿼터)과 등록된 프로젝트는 이전 계정의
   * 것이므로, 그 계정이 로그인돼 있고 프로젝트에 들어가지는 것을 기동 때와 같은 방법으로 확인한
   * 뒤에만 실행을 다시 연다 — 시작할 때 막은 이유(다른 계정으로 옛 대화를 다루는 것)를 그대로 지킨다.
   * 이것이 없으면 한 번 시작한 변경은 다른 계정으로 마치거나 설정 파일을 손으로 고칠 때까지
   * 재시작해도 리뷰를 막았다.
   */
  private async restore(driver: ChatGPTDriver, pending: Pending): Promise<void> {
    if (pending.cleanupStarted) {
      throw new Error('이전 계정의 대화·회수 기록 정리를 이미 시작해 취소할 수 없습니다. 새 계정으로 로그인해 변경을 마쳐 주세요.');
    }
    // 사람이 로그인 창을 닫았으면 다시 띄운다 — 로그인은 프로필에 남아 있다.
    await driver.ensureAlive(false);
    let user = await driver.getSessionUser();
    if (!user) {
      // ChatGPT 밖(로그인 화면 등)에서는 세션을 읽지 못한다.
      await driver.navigateToChatGPT();
      user = await driver.getSessionUser();
    }
    if (userKey(user) !== pending.previousUser) {
      throw new Error('이전 계정으로 로그인되어 있지 않아 취소할 수 없습니다. 로그인 창 다시 열기로 이전 계정에 로그인하거나, 새 계정으로 변경을 마쳐 주세요.');
    }
    await driver.startNewChat();
    const project = await driver.projectEntry();
    if (userKey(await driver.getSessionUser()) !== pending.previousUser) throw new Error('확인 중 계정이 바뀌었습니다. 다시 확인해 주세요.');

    patchConfigFile({ accountSwitchPending: null });
    this.cfg.accountSwitchPending = null;
    this.state = { phase: 'idle' };
    const who = user?.email ?? user?.name ?? pending.previousUser;
    progress.patch({ ready: true, account: who, project });
    console.log(`  ✓ 계정 변경 취소 — ${who} 계정으로 리뷰를 재개합니다.`);
  }
}
