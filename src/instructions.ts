/**
 * 맞춤 리뷰 지침 — instructions.md 파일의 내용이
 * 매 리뷰 프롬프트의 {{instructions}} 자리에 주입된다.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import chalk from 'chalk';
import type { AppConfig } from './types.js';

// HTML 주석은 프롬프트에서 제거된다 — 파일 사용법 설명이 GPT 에게 전달되지 않도록.
//
// 과잉방어 규칙: 리뷰 대응 커밋이 지적을 증상 위치의 가드로 막으면, 반영 "여부" 만 보는
// 리뷰어는 자기가 요구한 가드를 보고 approve 했다. 상태를 숨기는 방어와 증상 패치는 차단하고,
// 단순 중복은 **요약에만** 적게 한다 — approve 만 수렴하므로(`reviewer.ts` 의 POSTED_CLEAN)
// 인라인 지적으로 달면 비차단이라도 라운드가 끝나지 않는다. 신뢰 경계의 검증은 지적하지 않는다.
const TEMPLATE = `<!--
이 파일의 내용은 매 리뷰 프롬프트에 "리뷰 지침" 으로 주입됩니다.
프로젝트 규칙 · 중점 검토 항목 · 리뷰 톤 등을 자유롭게 작성하세요.
비워두면 기본 지침만으로 리뷰합니다.
이 주석 블록은 프롬프트에서 자동으로 제거됩니다.
-->

- 코멘트 앞에 심각도를 표기: [P1] 버그·보안 / [P2] 로직·성능 / [P3] 스타일
- 스타일 지적은 최소화하고 버그 · 보안 · 성능 위주로 검토
- 테스트 누락 여부를 확인
- 기존 코드베이스의 컨벤션과 일치하는지 확인
- 확실하지 않은 추측은 사실처럼 지적하지 말고 전제를 밝힐 것

* Treat defensive code that hides an invalid internal state or patches a symptom without fixing its source as a blocking defect (\`[P1]\`/\`[P2]\`, \`request_changes\`):
  - a fallback, default, clamp, or \`catch\` on an internal invariant that makes an invalid value look valid instead of failing at its source — explain what invalid state is hidden and how it propagates (exclude intentional best-effort degradation on non-critical paths such as logging, metrics, or caches);
  - a local guard or workaround that suppresses a symptom while the underlying bug or invalid-state source remains unfixed — name the unfixed source.

* Note clearly unnecessary complexity within the same trust boundary in the summary only, not as an inline finding, and only when you can cite the exact code or contract proving it redundant:
  - a guard, fallback, default, or retry for a state already guaranteed upstream within the same trust boundary — cite where it is guaranteed;
  - re-validation of a value already validated earlier on the same execution path within the same trust boundary — cite the prior check;
  - a new indirection layer (wrapper, interface, factory, or pass-through class) or option/flag/branch with a single caller or no caller, unless it serves as a test/DI seam, an external/config/public API entry point, or an established codebase convention.
  Do not flag defensive checks at trust boundaries (external input, I/O, serialization, public APIs) or checks that provide an independent safety guarantee. These summary notes alone must not prevent \`approve\`.

* In later rounds, judge how a previous finding was fixed, not only whether the thread is marked resolved. If the fix is a symptom-site guard that leaves the root cause unfixed or masks an invalid internal state, request the root-cause fix (\`request_changes\`) and name the exact root-cause location — even if your earlier comment suggested a local guard (explicitly retract that earlier suggestion). If the author replied explaining why the root cause is out of scope or why the local check sits at a real boundary, evaluate that rationale before pushing back. Once a fix location is settled or the root cause is fixed, do not alternate between asking to remove a guard and re-raising the original finding.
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
