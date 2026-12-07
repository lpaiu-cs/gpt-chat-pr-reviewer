/**
 * 맞춤 리뷰 지침 — instructions.md 파일의 내용이
 * 매 리뷰 프롬프트의 {{instructions}} 자리에 주입된다.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import chalk from 'chalk';
import type { AppConfig } from './types.js';

// HTML 주석은 프롬프트에서 제거된다 — 파일 사용법 설명이 GPT 에게 전달되지 않도록.
//
// 인라인 지적은 닫힌 세 범주(결함 · 문제를 숨기는 방어 · 근거 없는 복잡성)만 허용하고, 범주마다
// approval 을 하나로 정한다. approve 만 수렴하므로(`reviewer.ts` 의 POSTED_CLEAN) 범주 밖의
// 지적이 인라인으로 새면 라운드가 끝나지 않는다 — 그래서 [P3] 를 없애고 중복 검사·컨벤션 차이는
// 요약에만 적게 한다. 과잉방어 규칙이 생긴 이유: 리뷰 대응 커밋이 지적을 증상 위치의 가드로
// 막으면, 반영 "여부" 만 보던 리뷰어는 자기가 요구한 가드를 보고 approve 했다.
const TEMPLATE = `<!--
이 파일의 내용은 매 리뷰 프롬프트에 "리뷰 지침" 으로 주입됩니다.
프로젝트 규칙 · 중점 검토 항목 · 리뷰 톤 등을 자유롭게 작성하세요.
비워두면 기본 지침만으로 리뷰합니다.
이 주석 블록은 프롬프트에서 자동으로 제거됩니다.
-->

**Inline findings** (1–3 only; cite exact code for every claim):
1. **Defect:** Introduced or materially worsened here, with a realistic failure scenario and user/operator impact or downstream invariant harm (not mere reachability). Separate likelihood and impact: given realistic preconditions, never downgrade **critical impact** (data loss, security failure, irreversible corruption) for a narrow race/timing window; ignore state that is discarded, recovers safely, or is immaterial.
2. **Problem-hiding defense:** (a) a fallback, default, clamp, or \`catch\` on an internal invariant making invalid state or unexpected error look valid (state what it hides and how it propagates; best-effort paths like logging, metrics, or caches are exempt), or (b) a symptom guard leaving an in-boundary source unfixed (name the source).
3. **Unjustified complexity:** A new mechanism (retry, cache, lock, state field, option, layer) adding state, failure modes, or branching without a realistic scenario or concrete need (e.g., performance, spec) when a simpler change works; name the simpler change and added states/failure modes.

- **Summary-only (if useful):** redundant checks/re-validations/fallbacks for states guaranteed upstream in-boundary (cite where); trivial stateless single-caller wrappers; pre-existing out-of-scope weaknesses not exposed/worsened; minor convention mismatches without contract/behavior impact.
- **Exempt:** trust boundaries (external input, I/O, storage/serialization, public APIs) and independent safety guarantees a root-cause fix cannot replace (from 2–3); test/DI seams, intentional API/config entry points, and repo conventions (from 3 and redundancy).

**Fixes & later rounds:**
- Fix at the source (where invalid state arises, shared path, or ownership boundary), not symptom sites. Never request a fix whose complexity outweighs the risk. Group symptoms by root cause.
- Check how prior findings were fixed, not just thread status. If a symptom guard or state-hiding fix leaves an in-boundary source unfixed, request the root-cause fix at a named location and retract any earlier guard suggestion.
- Accept valid declines — out of scope (pre-existing, not exposed/worsened), real trust boundary, external/runtime context not in diff, or cost > risk — except cost/deferral cannot waive introduced/worsened critical impact.
- Once a root cause is fixed or settled, stop hunting unlikely bypasses or alternating between guard removal and re-raising. Focus later rounds on prior findings and new changes (report fix regressions separately); on unchanged code, flag only clear missed defects, not borderline complexity/style.

- **Severity:** Start inline comments with \`**[P1] {title}**\` (critical impact or core breakage) or \`**[P2] {title}**\` (other inline findings); never post \`[P3]\` inline.
- **Approval:** Based on inline findings: \`request_changes\` for 1–2, \`comment\` for 3 only, \`approve\` when none remain (summary notes never block \`approve\`).
`;

/** 지침 파일이 없으면 템플릿으로 생성하고 경로를 반환한다. */
export function ensureInstructionsFile(cfg: AppConfig): string {
  const f = cfg.customInstructionsFile;
  if (!existsSync(f)) writeFileSync(f, TEMPLATE, 'utf-8');
  return f;
}

/**
 * 편집용 원문 — `loadInstructions` 와 달리 HTML 주석을 남긴다.
 * 저장 화면에 주석이 안 보이면 사용자가 그 설명을 영영 못 보고 지우게 된다.
 */
export function readInstructionsRaw(cfg: AppConfig): string {
  const f = cfg.customInstructionsFile;
  return existsSync(f) ? readFileSync(f, 'utf-8') : '';
}

/**
 * 지침을 저장한다 (UI 편집용).
 *
 * 의도 큐를 거치지 않고 즉시 쓴다. 이 파일은 **상태가 아니라 입력**이고, 루프가
 * 라운드를 시작할 때마다 새로 읽으므로(runRound → loadInstructions) 메모리에
 * 붙잡고 있는 주체가 없다. 진행 중인 라운드는 이미 읽어간 내용으로 끝나고,
 * 다음 라운드부터 새 지침이 적용된다.
 */
export function saveInstructions(cfg: AppConfig, body: string): string {
  const f = cfg.customInstructionsFile;
  writeFileSync(f, body, 'utf-8');
  return f;
}

/** 지침 내용을 읽는다 — HTML 주석은 제거된다 (없으면 빈 문자열). */
export function loadInstructions(cfg: AppConfig, overridePath?: string): string {
  const f = overridePath ?? cfg.customInstructionsFile;
  if (!existsSync(f)) {
    // 기본 파일이 없는 것은 정상(빈 지침)이다. 반면 **명시적으로 준 경로**가
    // 없으면 조용히 빈 지침으로 리뷰하면 안 된다 — 사용자는 그 지침이 적용됐다고
    // 믿고 리뷰 결과를 읽게 된다. 오타 경로는 여기서 알린다.
    if (overridePath) {
      console.log(
        chalk.yellow(`  ⚠ 지침 파일을 찾지 못했습니다: ${f} — 지침 없이 진행합니다.`),
      );
    }
    return '';
  }
  return readFileSync(f, 'utf-8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
