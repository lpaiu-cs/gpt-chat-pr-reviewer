/**
 * ChatGPT 응답 텍스트 → 구조화된 ReviewResult 파서.
 *
 * JSON 추출 시도 → 실패하면 전문을 summary 로 fallback.
 */

import type { ReviewResult, ReviewComment } from './types.js';

/**
 * 첨부를 인용하면 답 본문에 `:chatgpt-content-reference{index="0"}` 같은 표식이 글자로
 * 섞인다. JSON 문자열 안에 들어오면 그 큰따옴표가 JSON 을 깨뜨린다 (platelog#4 — Pro 가
 * 12분 걸려 만든 지적을 파싱 실패로 버렸다).
 *
 * 정상 JSON 은 손대지 않는다 — 원문 그대로 먼저 파싱하고, 실패할 때만 걷어낸다. 걷어내는
 * 것도 완전한 표식(`{키=값, …}`)뿐이다. `\{[^}]*\}` 로 두면 표식을 코드 예제로 언급한
 * 리뷰에서 JSON 의 따옴표·괄호까지 먹어 리뷰 전체가 거부된다 (#47 리뷰).
 */
const CITATION_ATTR = String.raw`\w+=(?:"[^"{}\n]*"|[\w.-]+)`;
const CITATION = new RegExp(String.raw`\s*:(?:chatgpt-content-reference|contentReference)(?:\[[\w:]*\])?` +
  String.raw`\{${CITATION_ATTR}(?:\s*,?\s*${CITATION_ATTR})*\}`, 'g');

/**
 * 답 전체를 감싼 `<CodeBlock language="json" editable={false}>…</CodeBlock>` 의 안쪽.
 *
 * 2026-10-12 실측: 같은 대화의 답이 매번 이 태그로 감싸여 왔다. 화면은 이걸 못 그려 답 자리에
 * "This response couldn’t load" 를 띄웠고(서버 기록에서 읽어야 했다), 추출은 첫 `{` 를 태그의
 * `editable={false}` 에서 잡아 실패했다 (osk-system#183 · lolchess_base#113·#116·#117 반복 실패).
 * 바깥 한 겹만 벗긴다 — JSON 문자열 안에서 이 태그를 언급한 리뷰는 건드리지 않는다.
 */
const CODE_BLOCK_WRAPPER = /^\s*<CodeBlock\b[^>]*>([\s\S]*)<\/CodeBlock>\s*$/;
/** 앞뒤에 설명이 붙은 경우 — 첫 블록의 안쪽. 원문 파싱이 실패했을 때만 쓰므로 언급과 섞이지 않는다. */
const CODE_BLOCK_ANY = /<CodeBlock\b[^>]*>([\s\S]*?)<\/CodeBlock>/;

export function parseGPTResponse(raw: string): ReviewResult {
  const unwrapped = raw.match(CODE_BLOCK_WRAPPER)?.[1] ?? raw.match(CODE_BLOCK_ANY)?.[1] ?? raw;
  return parseReview(raw, raw) ?? parseReview(unwrapped.replace(CITATION, ''), raw)
    // 파싱 실패 — 호출부가 게시를 거부해야 한다.
    ?? { summary: raw.slice(0, 3000), approval: 'comment', comments: [], raw, parsed: false };
}

function parseReview(text: string, raw: string): ReviewResult | null {
  const json = extractJSON(text);
  if (!json) return null;
  try {
    const obj = JSON.parse(json);
    if (obj && typeof obj.summary === 'string' && obj.summary.trim() &&
        ['approve', 'request_changes', 'comment'].includes(obj.approval) &&
        Array.isArray(obj.comments) && obj.comments.every(isComment) &&
        (obj.reviewedHeadSha === undefined || typeof obj.reviewedHeadSha === 'string') &&
        (obj.reviewedBaseSha === undefined || typeof obj.reviewedBaseSha === 'string') &&
        (obj.unreviewed == null || (Array.isArray(obj.unreviewed) && obj.unreviewed.every((u: unknown) => typeof u === 'string')))) {
      // 한 줄씩 쓰인다 (본문 목록 · 다음 라운드 프롬프트) — 줄바꿈이 목록 항목을 쪼개지 않게 여기서 편다.
      const unreviewed = ((obj.unreviewed ?? []) as string[]).map(u => u.replace(/\s+/g, ' ').trim()).filter(Boolean);
      return {
        summary: obj.summary,
        // 다 보지 못한 리뷰는 승인이 아니다. 여기서 정해 두면 수렴 판정·게시 이벤트·기록이 모두 따른다.
        approval: unreviewed.length > 0 && obj.approval === 'approve' ? 'comment' : obj.approval,
        comments: obj.comments,
        reviewedHeadSha: obj.reviewedHeadSha,
        reviewedBaseSha: obj.reviewedBaseSha,
        ...(unreviewed.length > 0 ? { unreviewed } : {}),
        raw,
        parsed: true,
      };
    }
  } catch {
    /* JSON.parse 실패 */
  }
  return null;
}

/** GPT 가 PR 접근 실패를 보고했는지 판별. */
export function isAccessFailure(r: ReviewResult): boolean {
  return r.parsed && r.summary.trim().toUpperCase().startsWith('ACCESS_FAILED');
}

/**
 * `ACCESS_FAILED: <무엇을 열다가 어떤 오류를 봤는지>` 의 뒷부분 (없으면 '').
 *
 * 이유 없는 ACCESS_FAILED 는 원인을 가리지 못한다 — platelog#10 은 같은 210자 답을
 * 네 번 받고도 PR URL·커밋 URL·첨부 중 무엇이 막혔는지 알 수 없었다.
 */
export function accessFailureReason(r: ReviewResult): string {
  // 한 줄로 편다 — 실패 메시지는 첫 줄만 lastError 로 남는다.
  return r.summary.trim().slice('ACCESS_FAILED'.length).replace(/^[\s:：\-—]+/, '').replace(/\s+/g, ' ').trim();
}

// ── JSON 추출 ───────────────────────────────────────────────

function extractJSON(text: string): string | null {
  // 1) ```json … ```
  const fenced = text.match(/```json\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();

  // 2) ``` … ``` (내부가 JSON)
  const code = text.match(/```\s*([\s\S]*?)```/);
  if (code) {
    const inner = code[1].trim();
    if (inner.startsWith('{')) return inner;
  }

  // 3) 중괄호 범위 추출
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const candidate = text.slice(first, last + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      /* 유효하지 않음 */
    }
  }

  return null;
}

function isComment(c: unknown): c is ReviewComment {
  if (!c || typeof c !== 'object') return false;
  const v = c as Record<string, unknown>;
  return typeof v.path === 'string' && v.path.trim().length > 0 &&
    typeof v.body === 'string' && v.body.trim().length > 0 &&
    Number.isSafeInteger(v.line) && (v.line as number) > 0;
}
