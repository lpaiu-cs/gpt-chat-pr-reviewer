import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import { selectReasoning } from '../src/reasoning.js';

/**
 * 모델 메뉴 흉내. 실제 화면에서 확인한 성질만 옮긴다:
 *  - 추론 강도가 있는 모델은 슬라이더를 보이고 모델 행은 하위 보기(토글)로 숨긴다 (DOM 에는 남는다).
 *  - 강도가 없는 모델(GPT-6.2)이 선택돼 있으면 슬라이더 없이 모델 목록만 뜬다 (2026-12-16 실측).
 *  - 행을 고르면 메뉴가 닫힌다.
 */
type Models = Record<string, { levels: string[] | null; disableAfterSelect?: boolean }>;

const menuPage = (models: Models, current: string) => `<!doctype html><html><body>
<form><div contenteditable="true"></div>
<button type="button" aria-label="Select ChatGPT model" id="model-btn">model</button></form>
<script>
const MODELS = ${JSON.stringify(models)};
let current = ${JSON.stringify(current)};
const pos = {};
let menu = null, showRows = false;
window.__state = () => ({ current, open: !!menu });
function close() { menu?.remove(); menu = null; showRows = false; }
function render() {
  menu?.remove();
  menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('data-state', 'open');
  const levels = MODELS[current].levels;
  if (levels) {
    const n = levels.length;
    const now = pos[current] ?? n;
    pos[current] = now;
    const power = document.createElement('div');
    power.setAttribute('data-reasoning-slider', '');
    power.tabIndex = 0;
    power.setAttribute('aria-describedby', 'power-desc');
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-valuemin', '1');
    slider.setAttribute('aria-valuemax', String(n));
    slider.setAttribute('aria-valuenow', String(now));
    power.append(slider);
    levels.forEach((_, i) => {
      const tick = document.createElement('span');
      tick.setAttribute('data-selected', String(i + 1 === now));
      tick.setAttribute('data-locked', 'false');
      power.append(tick);
    });
    const desc = document.createElement('span');
    desc.id = 'power-desc';
    desc.textContent = levels[now - 1] + ', ' + now + ' of ' + n;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.setAttribute('data-model-picker-view-toggle', '');
    toggle.textContent = 'Models';
    toggle.onclick = () => { showRows = true; render(); };
    menu.append(power, desc, toggle);
  }
  const list = document.createElement('div');
  if (levels && !showRows) list.style.display = 'none';
  for (const [name, spec] of Object.entries(MODELS)) {
    const row = document.createElement('div');
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(name === current));
    if (name === current && spec.disableAfterSelect) row.setAttribute('aria-disabled', 'true');
    row.innerHTML = '<span data-menu-row-content><span></span></span>';
    row.querySelector('span span').textContent = name;
    row.onclick = () => { current = name; close(); };
    list.append(row);
  }
  menu.append(list);
  document.body.append(menu);
}
document.getElementById('model-btn').onclick = () => (menu ? close() : render());
document.addEventListener('keydown', (e) => {
  if (!menu) return;
  if (e.key === 'Escape') { close(); return; }
  const levels = MODELS[current].levels;
  if (!levels || !document.activeElement?.hasAttribute('data-reasoning-slider')) return;
  if (e.key === 'ArrowRight') pos[current] = Math.min(levels.length, pos[current] + 1);
  else if (e.key === 'ArrowLeft') pos[current] = Math.max(1, pos[current] - 1);
  else return;
  render();
  menu.querySelector('[data-reasoning-slider]').focus();
});
</script></body></html>`;

const LATEST = ['Instant', 'Medium', 'High', 'Extra High', 'Pro'];

async function withMenu(models: Models, current: string, run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(menuPage(models, current));
    await run(page);
  } finally { await browser.close(); }
}
const state = (page: Page) => page.evaluate(() => (window as any).__state() as { current: string; open: boolean });

test('강도 없는 모델(GPT-6.2)이 선택된 프로젝트 홈에서도 메뉴를 찾아 Latest 로 돌아간다', async () => {
  await withMenu({ Latest: { levels: LATEST }, 'GPT-6.2': { levels: null } }, 'GPT-6.2', async page => {
    const result = await selectReasoning(page, page.locator('form'), 'Extra High');
    assert.equal(result.label, 'Latest · Extra High (4/5)');
    assert.deepEqual(result.levels, LATEST);
    assert.deepEqual(await state(page), { current: 'Latest', open: false });
  });
});

test('Instant 뿐인 기존 대화는 다른 모델을 확인한 뒤 원래 모델로 돌려놓고 Instant 전용임을 알린다', async () => {
  await withMenu({ 'Sol Instant': { levels: ['Instant'] }, 'GPT-6.2': { levels: null } }, 'Sol Instant', async page => {
    const result = await selectReasoning(page, page.locator('form'), 'Extra High', { continuing: true });
    assert.equal(result.label, null);
    assert.equal(result.onlyInstant, true);
    assert.deepEqual(result.levels, ['Instant']);
    assert.deepEqual(await state(page), { current: 'Sol Instant', open: false });
  });
});

test('다른 모델을 확인하다 실패해도 원래 모델로 돌려놓고 오류를 그대로 알린다', async () => {
  await withMenu({ 'Sol Instant': { levels: ['Instant'] }, Broken: { levels: ['Medium', 'High'], disableAfterSelect: true } },
    'Sol Instant', async page => {
      await assert.rejects(selectReasoning(page, page.locator('form'), 'Extra High', { continuing: true }), /Timeout/);
      assert.equal((await state(page)).current, 'Sol Instant');
    });
});
