// SPDX-License-Identifier: Apache-2.0
export const buggyExpression = 'price - price * percent / 100 || price';
export const diff = [
  'diff --git a/discount.js b/discount.js',
  '--- a/discount.js',
  '+++ b/discount.js',
  '@@ -1,3 +1,4 @@',
  ' export function applyDiscount(price, percent) {',
  '-  return price - price * (percent / 100);',
  '+  // Keep the original price when percent is missing.',
  '+  return ' + buggyExpression + ';',
  ' }',
].join('\n');

export const messages = {
  ja: {
    intro:
      'Sealbridge デモ — 友だちにコードレビューを頼む\n\nあなたは Alice です。Bob（デモ）に差分を送ります。\n2 人はこの PC 内だけの使い捨ての役です。外へは何も送りません。\nAI は呼びません。答えは前もって書いた見本です。暗号化・署名・監査には本物の部品を使います。',
    diff: '[1/4] 送る差分',
    preview:
      'デモでは差分をここに表示します。本物の delegate の送信確認では入力の全文は表示されません。',
    send: '[2/4] 頼む',
    connection: 'つながりは、デモが先に作ってあります。',
    auto: '端末ではないので、2 つの問いに y と答えたものとして進めます。',
    unsent: '送りませんでした。Bob には何も届いていません。',
    received:
      '暗号化して送りました。中継は中身を読めません。\nBob は、つながった相手からの読むだけの依頼を自動で受けます。',
    review: '[3/4] 結果\n\n見本のレビュー（前もって書いた文です。AI の答えではありません）',
    finding:
      '重大 — discount.js の 3 行目\n100% 割引でも || price が元の値段を返します。\napplyDiscount(500, 100) は 0 のはずが、500 になります。\npercent が数かどうかを先に確かめてください。\n\n軽い — 100% 割引のテストがありません。',
    signature: 'Bob の署名を確かめました。',
    accept: 'この結果を受け取りますか？ [y/N] ',
    audit: '[4/4] 記録',
    auditValid:
      'Alice の記録: VALID\nBob の記録: VALID\nこの検証では記録の末尾の切り取りは確認できません。',
    rejected:
      '受け取りませんでした。断ったことは、2 人の記録に残りました。最後まで終わっていない依頼なので、記録全体の検証（VALID）は出ません。',
    clean: '片づけ: デモのデータを消しました。',
    cleanupFailed: 'デモのデータを消せませんでした',
    failed: 'デモの失敗',
    next: (cliName: string) =>
      `次は、本物の友だちに頼んでみませんか？\n\n友だちにこのページを送る\n  https://sealbridge.dev/ja/get-started/\nまだインストールしていない場合は、先にこのページの手順でインストールしてください。\n届いた招待リンクを取り込む\n  ${cliName} accept --paste --alias bob\n差分を changes.diff に保存して、端末で頼む\n  ${cliName} delegate --to bob --title "Code review" --description "Review this diff" --input-file changes.diff`,
  },
  en: {
    intro:
      'Sealbridge demo — Ask a friend for a code review\n\nYou are Alice. Send a diff to Bob (demo).\nBoth identities are temporary and stay on this computer. Nothing is sent outside it.\nThe reply is a prewritten sample. The demo calls no AI and uses the real encryption, signing, and audit components.',
    diff: '[1/4] The diff',
    preview: 'The demo shows the diff here. The real delegate send prompt omits the full input.',
    send: '[2/4] Send the request',
    connection: 'The demo has already connected Alice and Bob.',
    auto: 'Running outside a terminal. Continuing as if you answered y to both prompts.',
    unsent: 'Nothing was sent. Bob did not receive a request.',
    received:
      'Sent encrypted. The relay cannot read the contents.\nBob automatically accepts read-only requests from connected peers.',
    review: '[3/4] Result\n\nSample review (prewritten text, not an AI response)',
    finding:
      'Major — discount.js, line 3\nAt 100% off, || price returns the original price.\napplyDiscount(500, 100) returns 500 instead of 0.\nCheck whether percent is a number first.\n\nMinor — There is no test for a 100% discount.',
    signature: 'Verified Bob’s signature.',
    accept: 'Accept this result? [y/N] ',
    audit: '[4/4] Audit logs',
    auditValid: 'Alice’s log: VALID\nBob’s log: VALID\nThis check cannot detect a truncated tail.',
    rejected:
      'You declined the result. Both logs recorded your decision. The task did not finish, so there is no VALID result for either complete log.',
    clean: 'Cleanup complete. The demo data was removed.',
    cleanupFailed: 'Could not remove demo data',
    failed: 'Demo failed',
    next: (cliName: string) =>
      `Try asking a real friend next.\n\nSend them this page\n  https://sealbridge.dev/get-started/\nIf you have not installed Sealbridge yet, follow the steps on that page first.\nImport the invitation link they send you\n  ${cliName} accept --paste --alias bob\nSave your diff to changes.diff and send the request in a terminal\n  ${cliName} delegate --to bob --title "Code review" --description "Review this diff" --input-file changes.diff`,
  },
};
