// SPDX-License-Identifier: Apache-2.0
import type { BeforeProposeContext } from '@acp/runtime';
import { literalValue } from './literal-output.js';

export function taskSendPrompt(
  action: BeforeProposeContext,
  peerName: string | undefined,
  language?: 'ja' | 'en',
) {
  const localized = (en: string, ja: string) =>
    language === 'ja' ? ja : language === 'en' ? en : en + ' / ' + ja;
  const recipient = [peerName, action.manifest.worker?.ownerDid]
    .filter((value) => value !== undefined)
    .map(literalValue)
    .join(' ');
  const bytes = Buffer.byteLength(
    JSON.stringify({
      input: action.input,
      description: action.manifest.task.description,
      outputSchema: action.manifest.io.outputSchema,
    }),
  );
  return {
    summary: [
      localized('Recipient', '宛先') + ': ' + recipient,
      localized('Title', '題名') + ': ' + literalValue(action.manifest.task.title),
      localized('Input, description and output schema', '入力・説明・出力スキーマ') +
        ': ' +
        bytes +
        ' ' +
        localized('bytes', 'バイト'),
      ...(language === 'en'
        ? [
            'In a real request, the recipient’s agent and its model provider will read this content. The demo calls no AI.',
          ]
        : language === 'ja'
          ? [
              '本物の依頼では、相手のエージェントとそのモデル提供者がこの内容を読みます。デモは AI を呼びません。',
            ]
          : [
              'The recipient’s agent and its model provider will read this content.',
              '相手のエージェントとそのモデル提供者がこの内容を読みます。',
            ]),
    ].join('\n'),
    prompt: localized('Send delegation?', '依頼を送信しますか？') + ' [y/N] ',
  };
}
