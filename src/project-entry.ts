import { errors, type Page } from 'playwright';
import { chatgptProjectId, requireProjectUrl } from './config.js';

export interface ProjectEntry { url: string; name: string }

const CHAT_HOME = 'https://chatgpt.com/';

export async function readProjectEntry(page: Page, input: string): Promise<ProjectEntry> {
  const url = requireProjectUrl(page.url());
  await page.locator(input).first().waitFor({ state: 'visible', timeout: 15_000 });
  const name = (await page.getByRole('heading', { level: 1 }).innerText()).trim();
  if (!name) throw new Error('프로젝트 이름을 읽지 못했습니다. 프로젝트 홈을 열어 주세요.');
  return { url, name };
}

/**
 * 전체 문서 로딩 대신 ChatGPT의 화면 내부 이동을 사용한다. 이름은 탐색용, ID가 신원이다.
 * `clearOwn` 은 입력창에 남은 것이 우리 잔해일 때만 지우고 true 를 돌려준다 (사람의 초안은 보존).
 */
export async function enterProject(page: Page, entry: ProjectEntry, input: string, clearOwn?: () => Promise<boolean>): Promise<void> {
  const expected = chatgptProjectId(requireProjectUrl(entry.url));
  if (!entry.name?.trim()) throw new Error('프로젝트 이름 등록이 필요합니다. npm run dev -- setup 으로 프로젝트를 열고 등록하세요.');
  const editor = page.locator(input).first();
  const onHome = () => chatgptProjectId(page.url()) === expected && /\/project\/?$/.test(new URL(page.url()).pathname);
  if (!onHome() || !(await editor.isVisible())) {
    const onLanding = () => page.url().startsWith(CHAT_HOME) && new URL(page.url()).pathname === '/';
    if (!page.url().startsWith(CHAT_HOME) || (!onLanding() && !(await editor.isVisible()))) {
      await page.goto(CHAT_HOME, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
    const openSidebar = page.getByRole('button', { name: /^(Open sidebar|사이드바 열기)$/i });
    // 2026-09 개편 사이드바는 행에 프로젝트 ID 가 붙는다 — 그때는 ID 로 찾는다. 프로젝트 홈에는
    // 이름이 같은 버튼(제목)이 하나 더 있어 이름으로는 둘이 걸린다. 옛 사이드바는 이름뿐이다.
    const byId = page.locator(`[data-app-action-sidebar-project-id="${expected}"]`);
    const byName = page.getByRole('button', { name: entry.name, exact: true });
    if (onLanding()) {
      // 새 탭은 DOMContentLoaded 직후라 아직 입력창이 없을 수 있다. 로딩을 끊지 말고
      // 사이드바만 먼저 준비돼도 진행한다. 홈 자체가 뜨지 않을 때만 한 번 다시 연다.
      const ready = editor.or(byId).or(byName).or(openSidebar).filter({ visible: true }).first();
      const wait = () => ready.waitFor({ state: 'visible', timeout: 15_000 });
      try { await wait(); }
      catch (cause) {
        if (!(cause instanceof errors.TimeoutError) || !onLanding()) throw cause;
        console.warn('  ⚠ ChatGPT 홈에 입력창과 사이드바가 뜨지 않아 한 번 다시 엽니다.');
        await page.goto(CHAT_HOME, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await wait();
      }
    }
    if (await openSidebar.isVisible()) await openSidebar.press('Enter');
    try { await byId.or(byName).first().waitFor({ state: 'visible', timeout: 15_000 }); }
    catch (cause) {
      const visible = await page.locator('[data-sidebar-item][role="button"], [data-app-action-sidebar-project-row], a[href*="/g/g-p-"]').allTextContents();
      throw new Error(`사이드바에서 프로젝트 "${entry.name}"을 찾지 못했습니다. 표시된 항목: ${visible.map(s => s.trim()).filter(Boolean).slice(0,20).join(', ')}`, { cause });
    }
    const row = (await byId.count()) > 0 ? byId : byName;
    // 숨겨진 버튼은 pointer-events:none일 수 있다. Enter는 호버나 OS 포커스를 요구하지 않는다.
    // 옛 사이드바는 행 옆의 "Open project home", 개편 사이드바는 행 안의 "New chat in <이름>" 이다
    // (개편된 행 자체는 펼치기 버튼이라 눌러도 이동하지 않는다). 한국어 화면은 "<이름>에서 새 채팅" 이다 —
    // 데몬은 locale 을 en-US 로 고정하지만(launch), setup 등 사람이 쓰는 창은 한국어일 수 있다.
    const openHome = row.locator('..').getByRole('button', { name: /^(Open project( home)?|프로젝트 홈 열기)$/i });
    await openHome.or(row.getByRole('button', { name: /^New chat in |에서 새 채팅$/i })).first().press('Enter');
    await page.waitForURL(url => chatgptProjectId(url.href) !== null && /\/project\/?$/.test(url.pathname), { timeout: 15_000 });
    await editor.waitFor({ state: 'visible', timeout: 15_000 });
  }
  if (!onHome()) throw new Error('선택한 프로젝트 ID가 등록된 프로젝트와 다릅니다. setup으로 다시 등록하세요.');
  if ((await editor.innerText()).trim() && !(await clearOwn?.())) {
    throw new Error('프로젝트 입력창에 작성 중인 내용이 있습니다. 내용을 비운 뒤 다시 시도하세요.');
  }
}
