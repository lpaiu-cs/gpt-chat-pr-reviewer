/**
 * 제어 의도 큐 — UI 의 POST 와 watch 루프 사이의 완충 지대.
 *
 * 대시보드를 읽기 전용으로 만들 때 정해둔 규칙이다: **POST 는 상태를 직접
 * 건드리지 않는다.** 라운드 하나가 2~15분 동안 PRContext 와 감시 범위를 붙잡고
 * 도는데, HTTP 핸들러가 그 사이에 끼어들어 필터를 바꾸면 스캔이 반쯤 낡은 기준으로
 * 판정하거나 저장 중인 컨텍스트를 덮어쓴다. 그래서 요청은 여기 쌓아두기만 하고,
 * 루프가 **사이클 시작점**(스캔 직전)에서 한 번에 꺼내 적용한다.
 *
 * 진행 중인 라운드는 기다리지 않는다 — 라운드가 쥔 것은 자기 PR 의 컨텍스트뿐이고 의도는
 * 그걸 건드리지 않는다 (review-now 는 리뷰 중인 PR 을 넘긴다). 예외는 계정 전환 하나다:
 * 브라우저 자체를 바꾸므로 도는 라운드가 없을 때까지 미룬다 (`defer`). 예전에는 모든 의도가
 * 라운드를 기다려서 "지금 리뷰" 가 진행 중인 리뷰가 다 끝난 뒤에야 걸렸다.
 *
 * 이 모듈은 progress.ts 와 짝을 이루는 리프다 — 관측은 밖으로, 의도는 안으로
 * 흐르고 둘 다 http·config·상태 머신을 모른다.
 */

/** 계정 전환 단계: 시작 · 새 계정 확인 · 이전 계정으로 되돌리기 (account-switch.ts). */
export type AccountSwitchAction = 'start' | 'complete' | 'cancel';

/** `'owner/repo#12'` 형식의 PR 참조. 검증은 소비하는 쪽(watch-scope)이 한다. */
export type Intent =
  | { kind: 'skip-add'; ref: string }
  | { kind: 'skip-remove'; ref: string }
  /** 빈 배열이면 한정 해제 */
  | { kind: 'only-set'; refs: string[] }
  | { kind: 'scope-set'; include: string[]; exclude: string[] }
  /**
   * 큐 맨 앞으로. REVIEW_DUE 가 아니면 강제 전이시킨다 (review --force 와 같은 경로)
   *
   * `seq` = 요청자가 **본** 전이 횟수. 이 의도는 라운드가 끝난 뒤에야 적용되는데
   * (2~15분 뒤), 그 사이에 그 PR 이 이미 리뷰돼 버렸을 수 있다. 그때 그대로
   * 적용하면 방금 끝난 AWAITING_AUTHOR/CONVERGED 를 REVIEW_DUE 로 되돌려
   * **같은 PR 을 연달아 한 번 더 리뷰한다** — 한도를 두 번 쓰고 중복 리뷰를
   * 게시한다. 값이 있으면 적용 시점에 대조해 이미 진행됐으면 충족으로 본다.
   */
  | { kind: 'review-now'; ref: string; seq?: number }
  | { kind: 'pause' }
  | { kind: 'resume' }
  /** 대시보드 전용 경로에서만 예약하며 라운드 사이에 적용한다. */
  | { kind: 'account-switch'; action: AccountSwitchAction }
  /**
   * 동시에 돌릴 라운드 수 (`0` = 제한 없음).
   *
   * 빈 슬롯을 채울 때부터 적용된다 — 도는 라운드는 건드리지 않는다. 늘리면 빈 슬롯에
   * 새 탭을 열고, 줄이면 도는 수가 그 아래로 내려갈 때까지 새로 시작하지 않는다.
   */
  | { kind: 'concurrency-set'; value: number }
  | { kind: 'reasoning-set'; value: string }
  /**
   * 데몬 종료. **`INTENT_KINDS` 에 없다 — `/api/intent` 로는 들어올 수 없다.**
   * 전용 엔드포인트(`/api/shutdown`)만 만들 수 있다. 이유는 아래 참고.
   */
  | { kind: 'stop' };

/**
 * `/api/intent` 가 받아주는 종류. **의도적으로 `stop` 이 빠져 있다.**
 *
 * 이 목록이 곧 "네트워크로 부를 수 있는 것" 의 전부이고, 스킬을 쓰는 세션은
 * 여럿이다. 종료는 한 세션이 다른 세션들의 리뷰를 통째로 끊는 유일한 동작이라
 * 일반 의도와 같은 문 안에 두지 않는다. 사람이 쓰는 경로(대시보드 종료 버튼 ·
 * `stop` 명령)는 전용 엔드포인트를 지나며, 큐에 넣는 것은 똑같다 — 라운드
 * 중간에 끊지 않으려면 결국 이 완충 지대를 거쳐야 하기 때문이다.
 *
 * 범위 변경(`scope-set`)은 **사람(대시보드)만** 쓴다. 한때 스킬용으로
 * `scope-add` 를 뒀었는데, 범위는 레포 단위라 PR 하나를 부탁하는 요청이 그
 * 레포의 **다른 열린 PR 까지** 리뷰 대상으로 만들었다. 요청하지 않은 PR 에
 * 리뷰를 게시하는 건 되돌릴 수 없고, 출력으로 경고해봐야 이미 보낸 의도를
 * 막지 못한다. 그래서 넓히는 일은 사람이 한다.
 */
export const INTENT_KINDS: Intent['kind'][] = [
  'skip-add',
  'skip-remove',
  'only-set',
  'scope-set',
  'review-now',
  'pause',
  'resume',
  'concurrency-set',
  'reasoning-set',
];

class IntentQueue {
  private q: Intent[] = [];
  /** idle 타이머만 깨운다. 상태 적용은 계속 루프의 안전 지점에서 한다. */
  onPending?: () => void;

  /** 큐에 넣고 대기 건수를 돌려준다. */
  push(intent: Intent): number {
    this.q.push(intent);
    this.onPending?.();
    return this.q.length;
  }

  /** 쌓인 의도를 모두 꺼내 비운다. 루프의 안전 지점에서만 호출한다. */
  drain(): Intent[] {
    const out = this.q;
    this.q = [];
    return out;
  }

  /**
   * 지금 적용할 수 없는 의도를 **맨 앞에** 되돌린다 — 순서를 지킨다. onPending 은 부르지
   * 않는다: 부르면 루프가 곧바로 다시 돌아 같은 의도를 또 미루며 스캔만 반복한다.
   */
  defer(items: Intent[]): void {
    this.q.unshift(...items);
  }

  /** 아직 적용되지 않은 건수 — 라운드가 길면 UI 가 "대기 중" 을 보여줘야 한다. */
  get pending(): number {
    return this.q.length;
  }
}

export const intents = new IntentQueue();
