import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { ChatGPTDriver } from '../src/chatgpt.js';
import { loadConfig } from '../src/config.js';
import { enterProject } from '../src/project-entry.js';

test('실제 Chrome: 전송 실패 초안 회수와 첨부 완료 경계', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const entry = { url: 'https://chatgpt.com/g/g-p-1234-reviews/project', name: 'Reviews' };
  await page.route('https://chatgpt.com/**', route => route.fulfill({ contentType: 'text/html', body: `
    <form><div id="prompt-textarea" contenteditable="true"></div><input id="upload-files" type="file">
      <button type="button" id="composer-plus-btn">Add</button>
      <button type="button" id="model" aria-label="Select ChatGPT model">Instant</button></form>
    <div id="menu" role="menu" data-state="closed" hidden>
      <div role="menuitem" aria-label="Power" data-reasoning-slider tabindex="-1" aria-describedby="power-label">
        <span role="slider" aria-hidden="true" aria-valuemin="0" aria-valuemax="4" aria-valuenow="0"></span></div>
      <span id="power-label">Instant, 1 of 5.</span><div role="menuitemradio" aria-checked="true">Latest</div></div>
    <script>document.addEventListener('keydown', e => { if (e.key === 'Enter') window.unintendedSend = true; });
    // 개편 화면(2026-09) 실측 마크업: 추론 슬라이더 메뉴, 업로드 중 진행 막대 → 파일명 버튼
    const menu = document.getElementById('menu'), slider = menu.querySelector('[role="slider"]');
    window.levels = ['Instant', 'Medium', 'High', 'Extra High', 'Pro'];
    document.getElementById('model').onclick = () => { menu.hidden = false; menu.dataset.state = 'open'; };
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { menu.hidden = true; menu.dataset.state = 'closed'; } });
    menu.querySelector('[data-reasoning-slider]').onkeydown = e => {
      if (!['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
      const v = Math.min(+slider.getAttribute('aria-valuemax'), +slider.getAttribute('aria-valuenow') + (e.key === 'ArrowRight' ? 1 : -1));
      slider.setAttribute('aria-valuenow', v);
      document.getElementById('power-label').textContent = window.levels[v] + ', ' + (v + 1) + ' of ' + window.levels.length + '.';
    };
    document.querySelector('input').onchange = e => {
      const name = e.target.files[0].name;
      const card = document.createElement('div');
      card.innerHTML = '<span role="progressbar"></span><button type="button">x</button>';
      const bar = card.firstChild, remove = card.lastChild;
      bar.setAttribute('aria-label', 'Uploading ' + name); remove.setAttribute('aria-label', 'Remove ' + name);
      remove.onclick = () => card.remove(); document.querySelector('form').append(card);
      setTimeout(() => { const b = document.createElement('button'); b.type = 'button'; b.textContent = 'file';
        b.setAttribute('aria-label', name); bar.replaceWith(b); }, 50);
    };</script>` }));
  const input = page.locator('#prompt-textarea');
  const file = { name: 'review-diff-test.txt', buffer: Buffer.from('한글 diff\n+all lines\n') };
  const prompt = 'review round 1\nfixed head and base';
  const uploaded = () => page.getByRole('button', { name: file.name, exact: true });
  async function setLevels(names: string[]) {
    await page.evaluate(levels => {
      (window as any).levels = levels;
      document.querySelector('[role="slider"]')!.setAttribute('aria-valuemax', String(levels.length - 1));
      document.getElementById('power-label')!.textContent = levels[0] + ', 1 of ' + levels.length + '.';
    }, names);
  }
  async function lockAllButInstant() {
    await setLevels(['Instant', 'Low', 'Medium', 'High', 'Extra High', 'Pro']);
    await page.evaluate(() => {
      const power = document.querySelector<HTMLElement>('[data-reasoning-slider]')!;
      for (let i = 0; i < 6; i++) {
        const tick = document.createElement('span');
        tick.dataset.selected = String(!i);
        if (i) tick.dataset.locked = 'true';
        power.append(tick);
      }
      power.onkeydown = e => { if (e.key.startsWith('Arrow')) power.dataset.attempted = 'true'; };
    });
  }
  async function driver() {
    await page.goto(entry.url);
    const d = new ChatGPTDriver({ ...loadConfig('tests/__missing__.json'), chatgptProjectUrl: entry.url }) as any;
    d.page = page;
    d.waitUntilIdle = async () => {};
    d.countSettledMessages = async () => 0;
    d.lastUserMessageId = async () => null;
    d.countUserMessages = async () => 0;
    d.isStreaming = async () => false;
    d.fillPrompt = async (_p: unknown, text: string) => input.fill(text);
    d.verifyPromptSent = async () => true;
    d.waitForConversationUrl = async () => entry.url.replace('/project', '/c/fixture');
    d.collectResponse = async () => 'answer';
    return d;
  }
  try {
    await t.test('클릭 실패 후 다른 PR의 프로젝트 진입이 막히지 않는다', async () => {
      const d = await driver();
      d.clickSend = async () => { throw new Error('disabled'); };
      await assert.rejects(d.sendAndCollect(prompt), /disabled/);
      assert.equal((await input.innerText()).trim(), '');
      await enterProject(page, entry, '#prompt-textarea');
    });
    await t.test('첨부 완료를 기다리고 전체 원문을 전달한다', async () => {
      const d = await driver();
      d.fillPrompt = async (_p: unknown, text: string) => {
        assert(await uploaded().isVisible(), '첨부 완료 후 프롬프트를 입력한다');
        assert.equal(await page.getByRole('progressbar').count(), 0);
        await input.fill(text);
      };
      d.clickSend = async () => {
        assert(await uploaded().isVisible());
        assert.equal(await page.locator('[role="slider"]').getAttribute('aria-valuenow'), '3', 'Extra High로 보낸다');
        assert.equal(await page.getByRole('menu').count(), 0, '메뉴를 닫고 보낸다');
        const sent = await page.locator('#upload-files').evaluate(async (el: HTMLInputElement) => el.files![0].text());
        assert.equal(sent, file.buffer.toString());
      };
      let reasoning = '';
      assert.equal(await d.sendAndCollect(prompt, (_url: string | null, r: string) => { reasoning = r; }, file), 'answer');
      assert.equal(reasoning, 'Latest · Extra High (4/5)');
    });
    await t.test('숨은 이전 화면 입력창이 먼저 있어도 보이는 입력창의 모델 메뉴를 쓴다', async () => {
      // 실측: 홈에서 화면 내부 이동으로 들어온 프로젝트 홈에 홈 입력창이 숨은 채(display:none 조상) 먼저 남았고,
      // 그 폼의 모델 버튼을 기다리다 "추론 강도를 Extra High로 맞추지 못했습니다" 로 매 라운드가 실패했다.
      const d = await driver();
      await page.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<div hidden><form data-chatgpt-composer>'
        + '<div contenteditable="true" role="textbox"></div><button type="button" aria-label="Select ChatGPT model">Pro</button></form></div>'));
      d.clickSend = async () => {};
      let reasoning = '';
      assert.equal(await d.sendAndCollect(prompt, (_url: string | null, r: string) => { reasoning = r; }), 'answer');
      assert.equal(reasoning, 'Latest · Extra High (4/5)');
    });
    await t.test('Latest로 전환하고 계정별 단계를 탐색한 뒤 다음 전송에 변경한 설정을 쓴다', async () => {
      const d = await driver();
      await page.evaluate(() => {
        const latest = document.querySelector<HTMLElement>('[role="menuitemradio"]')!;
        latest.setAttribute('aria-checked', 'false');
        latest.onclick = () => {
          latest.setAttribute('aria-checked', 'true');
          latest.parentElement!.hidden = true;
          latest.parentElement!.dataset.state = 'closed';
        };
      });
      await setLevels(['Instant', 'High', 'Extra High']);
      assert.deepEqual(await d.discoverReasoning(), ['Instant', 'High', 'Extra High']);
      assert.equal(await page.locator('#power-label').textContent(), 'Extra High, 3 of 3.');
      assert.equal(await page.getByRole('menu').count(), 0);
      d.cfg.reasoningLevel = 'High';
      d.clickSend = async () => assert.equal(await page.locator('#power-label').textContent(), 'High, 2 of 3.');
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, r: string) => { reasoning = r; });
      assert.equal(reasoning, 'Latest · High (2/3)');
    });
    await t.test('기존 대화의 Default 6단계에서 이름으로 강도를 맞추고 프로젝트 설정을 유지한다', async () => {
      const d = await driver();
      const project = await d.discoverReasoning();
      const chat = entry.url.replace('/project', '/c/existing');
      await page.evaluate(url => history.pushState({}, '', url), chat);
      d.serverLastQuestion = async () => 'q1';
      await setLevels(['Instant', 'Low', 'Medium', 'High', 'Extra High', 'Pro']);
      await page.locator('[role="menuitemradio"]').evaluate(el => el.textContent = 'Default');
      d.clickSend = async () => {
        assert.equal(page.url(), chat);
        assert.equal(await page.locator('#power-label').textContent(), 'Extra High, 5 of 6.');
      };
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; });
      assert.equal(reasoning, 'Default · Extra High (5/6)');
      assert.deepEqual(d.reasoningLevels, project);
    });
    await t.test('잠긴 단계는 탐색하지 않고 Instant는 기존 대화와 명시적 설정에서도 차단한다', async () => {
      const d = await driver();
      await lockAllButInstant();
      assert.deepEqual(await d.discoverReasoning(), ['Instant']);
      d.clickSend = async () => assert.fail('설정한 강도를 사용할 수 없는 새 대화');
      await assert.rejects(d.sendAndCollect(prompt), /선택 가능: Instant/);
      await page.evaluate(url => history.pushState({}, '', url), entry.url.replace('/project', '/c/locked'));
      d.serverLastQuestion = async () => 'q1';
      await assert.rejects(d.sendAndCollect(prompt), /Instant/);
      for (const name of ['Instant', ' instant ']) {
        d.cfg.reasoningLevel = name;
        await assert.rejects(d.sendAndCollect(prompt), /Instant로는 리뷰를 전송하지 않습니다/);
      }
      assert.equal(await page.locator('[data-attempted]').count(), 0);
    });
    await t.test('기존 대화에서 원하는 강도가 없으면 원래 강도를 검증해 유지한다', async () => {
      const d = await driver();
      await setLevels(['Instant', 'Medium', 'High']);
      const url = entry.url.replace('/project', '/c/high');
      await page.evaluate(url => {
        history.pushState({}, '', url);
        document.querySelector('[role="slider"]')!.setAttribute('aria-valuenow', '1');
        document.getElementById('power-label')!.textContent = 'Medium, 2 of 3.';
      }, url);
      d.serverLastQuestion = async () => 'q1';
      d.clickSend = async () => assert.equal(page.url(), url);
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; });
      assert.equal(reasoning, 'Latest · Medium (2/3)');
      assert.equal(d.cfg.reasoningLevel, 'Extra High');
    });
    await t.test('첨부 중 바꾼 설정을 전송에 반영하고 전송한 강도는 고정한다', async () => {
      const d = await driver();
      d.cfg.reasoningLevel = 'High';
      d.fillPrompt = async (_p: unknown, text: string) => {
        assert(await uploaded().isVisible());
        assert.equal(await page.locator('#power-label').textContent(), 'High, 3 of 5.');
        d.cfg.reasoningLevel = 'Extra High';
        await input.fill(text);
      };
      d.clickSend = async () => {
        assert.equal(await page.locator('#power-label').textContent(), 'Extra High, 4 of 5.');
        d.cfg.reasoningLevel = 'Medium';
      };
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; }, file);
      assert.equal(reasoning, 'Latest · Extra High (4/5)');
    });
    await t.test('설명이 붙은 모델 행에서도 원래 모델과 강도를 복원한다', async () => {
      const d = await driver();
      d.serverLastQuestion = async () => 'q1';
      await setLevels(['Instant', 'High']);
      await page.evaluate(url => {
        history.pushState({}, '', url);
        const current = document.querySelector<HTMLElement>('[role="menuitemradio"]')!;
        const other = current.cloneNode() as HTMLElement;
        current.innerHTML = '<div data-menu-row-content><span>Default</span><small>Recommended</small></div>';
        other.innerHTML = '<div data-menu-row-content><span>Other</span><small>Beta</small></div>';
        other.setAttribute('aria-checked', 'false');
        current.after(other);
        document.querySelector('[role="slider"]')!.setAttribute('aria-valuenow', '1');
        document.getElementById('power-label')!.textContent = 'High, 2 of 2.';
        for (const row of [current, other]) row.onclick = () => {
          current.setAttribute('aria-checked', String(row === current));
          other.setAttribute('aria-checked', String(row === other));
          document.querySelector('[role="slider"]')!.setAttribute('aria-valuenow', '0');
          document.getElementById('power-label')!.textContent = 'Instant, 1 of 2.';
          document.body.dataset.clicks = (document.body.dataset.clicks ?? '') + (row === current ? 'D' : 'O');
        };
      }, entry.url.replace('/project', '/c/badge'));
      d.clickSend = async () => assert.equal(await page.locator('body').getAttribute('data-clicks'), 'OD');
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; });
      assert.equal(reasoning, 'Default · High (2/2)');
    });
    await t.test('입력 중 Instant로 돌아가면 전송 횟수를 세기 전에 중단한다', async () => {
      const d = await driver();
      d.fillPrompt = async (_p: unknown, text: string) => {
        await input.fill(text);
        await page.locator('[role="slider"]').evaluate(el => el.setAttribute('aria-valuenow', '0'));
        await page.locator('#power-label').evaluate(el => el.textContent = 'Instant, 1 of 5.');
      };
      d.clickSend = async () => assert.fail('Instant 전송 금지');
      await assert.rejects(d.sendAndCollect(prompt, undefined, file, () => assert.fail('전송 횟수 증가 금지')),
        /전송 직전 추론 설정이 변경됐습니다.*Instant/);
      assert.equal((await input.innerText()).trim(), '');
      assert.equal(await uploaded().count(), 0);
    });
    await t.test('기존 모델이 잠겨 있으면 하위 메뉴에서 같은 대화의 사용 가능한 모델을 선택한다', async () => {
      const d = await driver();
      d.serverLastQuestion = async () => 'q1';
      const chat = entry.url.replace('/project', '/c/locked');
      await lockAllButInstant();
      await page.evaluate(url => {
        history.pushState({}, '', url);
        const latest = document.querySelector<HTMLElement>('[role="menuitemradio"]')!;
        const current = latest.cloneNode() as HTMLElement;
        current.textContent = 'Existing';
        latest.before(current);
        latest.setAttribute('aria-checked', 'false');
        const picker = document.createElement('button');
        picker.dataset.modelPickerViewToggle = 'true';
        picker.textContent = 'Select model';
        latest.before(picker);
        current.hidden = latest.hidden = true;
        picker.onclick = () => { current.hidden = latest.hidden = false; };
        latest.onclick = () => {
          current.setAttribute('aria-checked', 'false');
          latest.setAttribute('aria-checked', 'true');
          const power = document.querySelector<HTMLElement>('[data-reasoning-slider]')!;
          power.querySelectorAll('[data-locked]').forEach(el => el.removeAttribute('data-locked'));
          power.onkeydown = null;
          power.querySelector('[role="slider"]')!.setAttribute('aria-valuenow', '4');
          document.getElementById('power-label')!.textContent = 'Extra High, 5 of 6.';
        };
      }, chat);
      d.reasoning.levels = ['Instant', 'Low', 'Medium', 'High', 'Extra High', 'Pro'];
      d.clickSend = async () => assert.equal(page.url(), chat);
      let reasoning = '';
      await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; });
      assert.equal(reasoning, 'Latest · Extra High (5/6)');
      assert.equal(await page.locator('[data-attempted]').count(), 0);
    });
    await t.test('기존 모델이 요청 강도를 지원할 때는 유지하고 지원하지 않을 때만 같은 대화에서 Latest로 전환한다', async () => {
      for (const supported of [true, false]) {
        const d = await driver();
        d.serverLastQuestion = async () => 'q1';
        const chat = entry.url.replace('/project', '/c/previous');
        await page.evaluate(url => {
          history.pushState({}, '', url);
          const latest = document.querySelector<HTMLElement>('[role="menuitemradio"]')!;
          const selected = latest.cloneNode() as HTMLElement;
          selected.textContent = 'Existing';
          latest.before(selected);
          latest.setAttribute('aria-checked', 'false');
          latest.onclick = () => {
            selected.setAttribute('aria-checked', 'false');
            latest.setAttribute('aria-checked', 'true');
            (window as any).levels = ['Instant', 'Medium', 'High', 'Extra High', 'Pro'];
            document.querySelector('[role="slider"]')!.setAttribute('aria-valuemax', '4');
            document.getElementById('power-label')!.textContent = 'Instant, 1 of 5.';
          };
        }, chat);
        if (!supported) await setLevels(['Instant', 'High']);
        d.clickSend = async () => assert.equal(page.url(), chat);
        let reasoning = '';
        await d.sendAndCollect(prompt, (_url: string, label: string) => { reasoning = label; });
        assert.equal(reasoning, (supported ? 'Existing' : 'Latest') + ' · Extra High (4/5)');
      }
    });
    await t.test('Pro로 기억된 대화도 Extra High로 낮춘다', async () => {
      const d = await driver();
      await page.locator('[role="slider"]').evaluate(el => el.setAttribute('aria-valuenow', '4'));
      await page.locator('#power-label').evaluate(el => el.textContent = 'Pro, 5 of 5.');
      d.clickSend = async () => assert.equal(await page.locator('#power-label').textContent(), 'Extra High, 4 of 5.');
      assert.equal(await d.sendAndCollect(prompt), 'answer');
    });
    await t.test('네 번째 단계가 Pro이면 보내지 않는다', async () => {
      const d = await driver();
      await setLevels(['Instant', 'Medium', 'High', 'Pro']);
      assert.deepEqual(await d.discoverReasoning(), ['Instant', 'Medium', 'High', 'Pro']);
      assert.equal(await page.locator('#power-label').textContent(), 'Instant, 1 of 4.');
      d.clickSend = async () => assert.fail('Pro 전송 금지');
      await assert.rejects(d.sendAndCollect(prompt), /선택 가능: Instant, Medium, High, Pro/);
    });
    await t.test('추론 강도를 못 맞추면 보내지 않는다', async () => {
      const d = await driver();
      await page.locator('[data-reasoning-slider]').evaluate((el) => el.removeAttribute('data-reasoning-slider'));
      d.clickSend = async () => assert.fail('추론 강도 미확인 상태로 전송하면 안 된다');
      await assert.rejects(d.sendAndCollect(prompt, undefined, file), /추론 강도를 Extra High로 맞추지 못했습니다/);
      assert.equal(await uploaded().count(), 0, '첨부 전에 멈춘다');
    });
    await t.test('전송 확인 실패 시 자기 첨부도 제거한다', async () => {
      const d = await driver(); d.clickSend = async () => {}; d.verifyPromptSent = async () => false;
      await assert.rejects(d.sendAndCollect(prompt, undefined, file), /전송되지/);
      assert.equal((await input.innerText()).trim(), '');
      assert.equal(await page.getByRole('button', { name: /^Remove / }).count(), 0);
      assert.equal(await page.evaluate(() => (window as any).unintendedSend), undefined, '첨부 제거에 전송 단축키를 사용하지 않는다');
    });
    await t.test('업로드 실패 시 클릭하지 않고 자기 초안을 회수한다', async () => {
      const d = await driver();
      const mocked = t.mock.method(Object.getPrototypeOf(page.locator('body')), 'setInputFiles',
        async () => { throw new Error('upload failed'); });
      d.clickSend = async () => assert.fail('upload failed; must not send');
      try { await assert.rejects(d.sendAndCollect(prompt, undefined, file), /upload failed/); }
      finally { mocked.mock.restore(); }
      assert.equal((await input.innerText()).trim(), '');
    });
    await t.test('기존 초안과 기존 첨부는 덮어쓰지 않는다', async () => {
      const d = await driver();
      await input.fill('personal draft');
      await assert.rejects(d.sendAndCollect(prompt), /보존/);
      assert.equal(await input.innerText(), 'personal draft');
      await input.fill('');
      await page.locator('#upload-files').setInputFiles({ ...file, mimeType: 'text/plain' });
      await assert.rejects(d.sendAndCollect(prompt), /보존/);
      assert.equal(await page.getByRole('button', { name: `Remove ${file.name}` }).count(), 1);
    });
    await t.test('생성 중이거나 사용자 편집이 있으면 오류 후에도 보존한다', async () => {
      const d = await driver();
      d.isStreaming = async () => true;
      d.clickSend = async () => { throw new Error('uncertain'); };
      await assert.rejects(d.sendAndCollect(prompt), /uncertain/);
      assert.equal(await input.innerText(), prompt);
      await input.fill(''); d.isStreaming = async () => false;
      d.clickSend = async () => { await input.fill('user changed this'); throw new Error('changed'); };
      await assert.rejects(d.sendAndCollect(prompt), /changed/);
      assert.equal(await input.innerText(), 'user changed this');
    });
  } finally { await browser.close(); }
});
