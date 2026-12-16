import type { Locator, Page } from 'playwright';

// 슬라이더 위치는 계정과 모델에 따라 달라진다. 저장하고 검증하는 값은 화면의 이름이다.
export function levelName(name: string): string {
  return /^(extra[ -]?high|xhigh)$/i.test(name.trim()) ? 'Extra High' : name.trim();
}

export function isInstant(name: string): boolean {
  return /^instant\b/i.test(name.trim());
}

/**
 * Playwright 동작 실패를 한 줄로 줄인다 — 첫 줄(타임아웃)에 막힌 이유를 붙인다.
 *
 * 로그와 대시보드 카드는 오류의 첫 줄만 남기는데, Playwright 는 첫 줄에 `locator.click: Timeout
 * 5000ms exceeded.` 만 두고 대상과 이유는 그 아래 호출 기록에 둔다. 그래서 2026-12-16 기존 대화의
 * 모델 선택 클릭 타임아웃(lolchess_base#262·#265·#267)이 무엇이 왜 막혔는지 가릴 수 없었다.
 */
export function actionFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const [head, ...rest] = text.split('\n');
  // 호출 기록은 흐린 글씨(ANSI)로 오고, 같은 줄의 반복은 "2 × " 로 접힌다.
  const log = rest
    .map(line => line.replace(/\u001b\[\d+m/g, '').replace(/^\s*(\d+ × )?(- )?/, '').trim())
    .filter(line => line && line !== 'Call log:');
  if (!log.length) return head.trim();
  const reason = [...log].reverse().find(line =>
    /intercepts pointer events|is not (visible|enabled|stable)|outside of the viewport|not attached|detached|resolved to \d+ elements/.test(line));
  const resolved = log.some(line => line.startsWith('locator resolved to'));
  const last = log.filter(line => !/^(waiting \d+ms|retrying|attempting|scrolling|done scrolling)/.test(line)).at(-1);
  const detail = reason ?? (resolved ? last : '대상이 나타나지 않음');
  if (!detail) return head.trim();
  return `${head.trim()} (${detail.length > 160 ? `${detail.slice(0, 110)}…${detail.slice(-45)}` : detail})`;
}

/** 단계 이름과 막힌 이유를 붙여 다시 던진다 — 어느 클릭이 막혔는지 로그 한 줄로 알 수 있게. */
async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${label}: ${actionFailure(error)}`, { cause: error });
  }
}

interface Selection {
  levels: string[];
  label: string | null;
  usedCurrent?: boolean;
  onlyInstant?: boolean;
}

/** 기동 시 전 단계를 읽는다. 전송 시에는 앞서 읽은 위치를 힌트로만 쓰고 이름을 다시 확인한다. */
export async function selectReasoning(
  page: Page, composer: Locator, requested: string,
  { known, continuing, verify }: { known?: readonly string[]; continuing?: boolean; verify?: string } = {},
): Promise<Selection> {
  const button = composer.getByRole('button', { name: 'Select ChatGPT model', exact: true });
  // 추론 강도가 없는 모델(GPT-6.2 등)이 선택돼 있으면 메뉴에 슬라이더 없이 모델 목록만 뜬다.
  // 슬라이더로 메뉴를 찾으면 그 상태에서 Latest 로 돌아갈 길이 없다 — 2026-12-16 프로젝트 홈이
  // GPT-6.2 로 바뀐 뒤 기동 탐색과 모든 새 대화가 메뉴를 못 찾고 5초 타임아웃으로 멈췄다.
  const menu = page.locator('[role="menu"][data-state="open"]')
    .filter({ has: page.locator('[data-reasoning-slider], [role="menuitemradio"]') });
  const power = menu.locator('[data-reasoning-slider]');
  const hasPower = () => power.first().waitFor({ state: 'attached', timeout: 3000 }).then(() => true, () => false);
  const models = menu.locator('[role="menuitemradio"]');
  const checked = models.and(page.locator('[aria-checked="true"]'));
  const enabled = models.and(page.locator(':not([aria-disabled="true"]):not([data-disabled]):not([disabled])'));
  const namesOf = (rows: Locator) => rows.evaluateAll(els => els.map(el =>
    (el.querySelector('[data-menu-row-content] span') ?? el).textContent?.trim() ?? ''));
  const modelName = async () => {
    const names = await namesOf(checked);
    if (names.length !== 1 || !names[0]) throw new Error('선택된 모델 이름을 읽지 못했습니다.');
    return names[0];
  };
  const choose = async (name: string) => {
    // 하위 메뉴가 닫혀 있어도 모델 행은 DOM에 남는다. 먼저 실제 선택 화면을 연다.
    const picker = menu.locator('[data-model-picker-view-toggle]');
    if (await picker.isVisible() && !await menu.getByRole('menuitemradio').count()) {
      await step('모델 목록 보기', () => picker.click({ timeout: 5000 }));
    }
    const names = await namesOf(enabled);
    const index = names.indexOf(name);
    if (index < 0 || index !== names.lastIndexOf(name)) throw new Error('모델 선택지가 변경됐습니다.');
    const item = enabled.nth(index);
    await step(`모델 "${name}" 누르기`, () => item.click({ timeout: 5000 }));
    if (!await menu.isVisible()) await step('모델 메뉴 다시 열기', () => button.click({ timeout: 5000 }));
    await step(`모델 "${name}" 선택 확인`, () => item.and(checked).waitFor({ state: 'attached', timeout: 5000 }));
    if (await modelName() !== name) throw new Error('선택한 모델이 변경됐습니다.');
  };
  await step('모델 메뉴 열기', () => button.click({ timeout: 10_000 }));
  try {
    // BitChord#13: 프로젝트 홈은 Latest 5단계, 기존 대화는 Default 6단계였다.
    // 기존 대화에서는 선택된 모델부터 확인한다. 강도가 없을 때만 같은 메뉴에서 모델을 바꾼다.
    await step('모델 메뉴 확인', () => models.first().waitFor({ state: 'attached', timeout: 5000 }));
    // 첨부나 입력 도중 모델이 바뀌었다면 클릭하지 않는다. 이 단계에서는 메뉴를 읽기만 한다.
    if (verify) {
      if (!await checked.and(enabled).count()) throw new Error('활성 모델 확인 실패');
      const current = await step('추론 강도 확인', () => adjustPower(page, menu));
      const label = `${await modelName()} · ${current.label}`;
      if (isInstant(current.selected) || label !== verify) {
        throw new Error(`전송 직전 추론 설정이 변경됐습니다 (${label}) — 전송하지 않습니다.`);
      }
      return { levels: current.levels, label };
    }
    const names = await namesOf(enabled);
    const preferred = names.find(n => /^Latest$/i.test(n)) ?? names.find(n => /^Default$/i.test(n)) ?? names[0];
    if (!preferred) throw new Error('선택 가능한 모델이 없습니다.');
    if (!await checked.and(enabled).count() || (!continuing && await modelName() !== preferred)) await choose(preferred);
    const adjust = async (wanted = requested, hint = known) => {
      if (await step('선택된 모델 확인', () => checked.isDisabled({ timeout: 5000 }))) {
        throw new Error('선택된 모델이 비활성화되어 있습니다.');
      }
      const model = await modelName();
      // 슬라이더가 없는 모델은 강도를 고를 수 없다 — 쓸 수 없는 선택지로 본다.
      if (!await hasPower()) return { levels: [] as string[], selected: '', label: null };
      const result = await step(`"${model}" 추론 강도 조정`, () => adjustPower(page, menu, wanted, hint));
      if (await modelName() !== model) throw new Error('추론 강도 설정 중 모델이 변경됐습니다.');
      const allowed = !isInstant(result.selected) && result.selected === levelName(wanted);
      return { levels: result.levels, selected: result.selected, label: allowed ? `${model} · ${result.label}` : null };
    };
    const result = await adjust();
    if (result.label || !continuing || isInstant(requested)) return result;

    // Default 외에 명시적으로 선택할 수 있는 모델이 있는 메뉴도 있다.
    // 모두 불가능하면 원래 선택으로 돌아가고 실제로 가능한 강도를 알린다.
    const original = await modelName();
    const alternatives = [...new Set([preferred, ...names])].filter(name => name && name !== original);
    let onlyInstant = result.levels.every(isInstant);
    try {
      for (const name of alternatives) {
        await choose(name);
        const selected = await adjust();
        if (selected.label) return selected;
        onlyInstant &&= selected.levels.every(isInstant);
      }
    } catch (error) {
      // 시험 삼아 고른 모델을 그대로 두지 않는다. 실패한 채 남은 선택은 그 대화에 기억되고,
      // 프로젝트 홈이 GPT-6.2 로 바뀌어 있던 것도 이 경로일 수 있다 (2026-12-16 — 확인은 못 했다).
      if (await modelName().catch(() => original) !== original) await choose(original).catch(() => {});
      throw error;
    }
    if (await modelName() !== original) await choose(original);
    // 원래 모델에 슬라이더가 없거나 Instant 뿐이면 이 대화에서는 보낼 수 없다.
    if (!result.levels.length || isInstant(result.selected)) return { ...result, onlyInstant };
    // 모델을 바꿨다가 돌아오면 슬라이더가 초기화될 수 있다. 처음 강도를 다시 맞추고 검증한다.
    return { ...await adjust(result.selected, result.levels), usedCurrent: true };
  } finally {
    if (await menu.count()) await page.keyboard.press('Escape');
  }
}

async function adjustPower(page: Page, menu: Locator, requested?: string, known?: readonly string[]) {
  const power = menu.locator('[data-reasoning-slider]');
  const slider = power.locator('[role="slider"]');
  await power.focus({ timeout: 5000 });
  const attr = async (key: string) => {
    const raw = await slider.getAttribute('aria-value' + key, { timeout: 5000 });
    if (!raw || !/^\d+$/.test(raw)) throw new Error(`슬라이더 ${key} 확인 실패`);
    return Number(raw);
  };
  const min = await attr('min'), max = await attr('max'), initial = await attr('now');
  const count = max - min + 1;
  if (count < 1 || count > 32 || initial < min || initial > max) throw new Error('추론 강도 범위 오류');

  // 잠긴 단계도 aria-valuemax에는 포함된다. 잠긴 곳으로 이동하면 값이 그대로거나
  // 접근 권한 안내가 열린다. 실제 순번은 유지하고 선택 가능한 단계만 탐색한다.
  const ticks = await power.locator('[data-selected]').evaluateAll(els =>
    els.map(el => el.getAttribute('data-locked') === 'true'));
  if (ticks.some(Boolean) && ticks.length !== count) throw new Error('잠긴 추론 강도 위치 확인 실패');
  const positions = Array.from({ length: count }, (_, i) => min + i).filter(pos => !ticks[pos - min]);
  if (!positions.includes(initial)) throw new Error('현재 추론 강도가 잠겨 있습니다.');

  const move = async (target: number) => {
    let now = await attr('now');
    for (let step = 0; now !== target && step < count; step++) {
      const next = positions[positions.indexOf(now) + Math.sign(target - now)];
      if (next === undefined || !positions.includes(now)) throw new Error('추론 강도 위치가 변경됐습니다.');
      await page.keyboard.press(next > now ? 'ArrowRight' : 'ArrowLeft');
      await slider.and(page.locator(`[aria-valuenow="${next}"]`)).waitFor({ state: 'attached', timeout: 2000 });
      now = next;
    }
    if (now !== target) throw new Error('추론 강도 이동 실패');
  };
  const read = async (pos: number) => {
    // aria-valuenow와 설명이 서로 다른 렌더에서 바뀔 수 있다.
    let desc = '';
    for (let retry = 0; retry < 20; retry++) {
      desc = await power.evaluate(el => (el.getAttribute('aria-describedby') ?? '').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent?.trim() ?? '')
        .find(text => /, \d+ of \d+/.test(text)) ?? '', undefined, { timeout: 3000 });
      const match = /^(.+?), (\d+) of (\d+)/.exec(desc);
      if (match && Number(match[2]) === pos - min + 1 && Number(match[3]) === count &&
          await attr('now') === pos) return levelName(match[1].trim());
      await page.waitForTimeout(50);
    }
    throw new Error(`슬라이더 ${pos}/${max} — ${desc || '강도 이름 없음'}`);
  };

  const selection = (selected: string, pos: number, levels: string[]) =>
    ({ levels, selected, label: `${selected} (${pos - min + 1}/${count})` });
  if (requested === undefined) return selection(await read(initial), initial, []);
  const wanted = levelName(requested);
  if (known && known.length === positions.length && known.includes(wanted)) {
    const pos = positions[known.indexOf(wanted)];
    await move(pos);
    if (await read(pos) === wanted) return selection(wanted, pos, [...known]);
  }
  const levels: string[] = [];
  let restore = initial;
  try {
    for (const pos of positions) {
      await move(pos);
      levels.push(await read(pos));
    }
    if (new Set(levels).size !== positions.length) throw new Error('추론 강도 이름 중복');
    if (levels.includes(wanted)) restore = positions[levels.indexOf(wanted)];
  } finally {
    await move(restore);
  }
  const selected = await read(restore);
  if (selected !== levels[positions.indexOf(restore)]) throw new Error('추론 강도 이름이 변경됐습니다.');
  return selection(selected, restore, levels);
}
