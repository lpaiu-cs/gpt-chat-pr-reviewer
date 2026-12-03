import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewBody } from '../src/poster.js';

test('buildReviewBody includes the current review round', () => {
  const body = buildReviewBody({
    summary: '요약입니다',
    approval: 'comment',
    comments: [],
    raw: '',
    parsed: true,
  }, { round: 3 });

  assert.match(body, /## gpt-chat-pr-reviewer 3차 리뷰/);
});

// 봇 고지 (메인테이너 지시로 오독되던 문제)
//
// 봇은 메인테이너 토큰으로 게시하므로 GitHub 상에서 사람의 리뷰와
// 구별되지 않는다. 다른 에이전트가 이걸 메인테이너 지시로 읽지
// 않도록, 고지는 **판정보다 먼저** 나와야 한다.

const review = {
  summary: '요약입니다',
  approval: 'request_changes' as const,
  comments: [],
  raw: '',
  parsed: true,
};

test('buildReviewBody: 봇 리뷰임을 밝힌다', () => {
  const body = buildReviewBody(review, { round: 1 });
  assert.match(body, /자동화 봇에 의한 gpt 리뷰/);
  assert.match(body, /사용자 의견이나 판단을 담지 않습니다/);
});

test('buildReviewBody: 고지가 판정보다 먼저 온다', () => {
  const body = buildReviewBody(review, { round: 1 });
  assert.ok(body.indexOf('자동화 봇') < body.indexOf('**판정:'));
});

test('buildReviewBody: self PR 안내문은 더 이상 붙지 않는다', () => {
  // 게시 형식(COMMENT 하향)은 운영 상세이지 리뷰 내용이 아니다.
  assert.doesNotMatch(buildReviewBody(review, { round: 1 }), /self PR/);
});

test('buildReviewBody: 전체 본문 모양', () => {
  assert.equal(
    buildReviewBody(review, { round: 1 }),
    [
      '## gpt-chat-pr-reviewer 1차 리뷰',
      '',
      '> 이 리뷰는 자동화 봇에 의한 gpt 리뷰이며, 사용자 의견이나 판단을 담지 않습니다.',
      '',
      '**판정: 🔧 request_changes — 수정 필요**',
      '',
      '요약입니다',
    ].join('\n'),
  );
});

test('buildReviewBody: 부분 검토는 판정 바로 밑에 밝히고, 못 본 범위를 한도까지 나열한다', () => {
  const unreviewed = Array.from({ length: 52 }, (_, i) => `data/${i}.json — 결과`);
  const body = buildReviewBody({ ...review, approval: 'comment', unreviewed }, { round: 1 });
  assert.ok(body.indexOf('**판정:') < body.indexOf('**부분 검토**'));
  assert.ok(body.indexOf('**부분 검토**') < body.indexOf('요약입니다'));
  assert.match(body, /### 검토하지 못한 범위\n\n- data\/0\.json — 결과\n/);
  assert.match(body, /- data\/49\.json — 결과\n- … 외 2건$/);
  assert.doesNotMatch(body, /data\/50\.json/);
  assert.doesNotMatch(buildReviewBody(review, { round: 1 }), /부분 검토|검토하지 못한 범위/);
});

test('buildReviewBody: 부분 검토의 comment 는 "개선 제안" 이 아니라 승인 보류다', () => {
  const unreviewed = ['data/**/*.json — 결과 데이터'];
  const partial = buildReviewBody({ ...review, approval: 'comment', unreviewed }, { round: 10 });
  assert.match(partial, /\*\*판정: 💬 comment — 승인 보류\*\*/);
  assert.doesNotMatch(partial, /개선 제안/, '지적이 없어도 이 판정이 된다 — 제안이 있다고 말하면 본문과 어긋난다');
  // 다 본 리뷰의 comment 와, 부분 검토라도 다른 판정은 그대로다
  assert.match(buildReviewBody({ ...review, approval: 'comment' }), /\*\*판정: 💬 comment — 개선 제안\*\*/);
  assert.match(buildReviewBody({ ...review, unreviewed }), /\*\*판정: 🔧 request_changes — 수정 필요\*\*/);
});

test('buildReviewBody: 답을 만든 모델·추론 강도를 표기하고, 모르면 생략한다', () => {
  assert.match(buildReviewBody(review, { round: 1, reasoning: 'Latest · Pro (5/5)' }), /추론 모델: Latest · Pro \(5\/5\)/);
  assert.doesNotMatch(buildReviewBody(review, { round: 1 }), /추론 모델/);
});
