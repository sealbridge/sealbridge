import { expect, it } from 'vitest';
import { formatCliError } from '../cli/src/error-messages.js';

it.each([
  'APP_CONFIG',
  'IDENTITY',
  'INVITE_STORE',
  'PROTOCOL_STORE',
  'QUARANTINE',
  'PASSKEY_STATE',
])('distinguishes %s BUSY and INVALID in English and Japanese', (prefix) => {
  const busy = formatCliError(new Error(prefix + '_BUSY'));
  const invalid = formatCliError(new Error(prefix + '_INVALID'));
  expect(busy).toContain('after the update finishes');
  expect(busy).toContain('更新の完了を待って');
  expect(busy).not.toContain('could not be validated');
  expect(invalid).toContain('could not be validated');
  expect(invalid).toContain('安全性を検証できません');
  expect(invalid).not.toContain('after the update finishes');
});
it('retains outbox-specific BUSY guidance while distinguishing INVALID', () => {
  const busy = formatCliError(new Error('OUTBOX_STORE_BUSY'));
  expect(busy).toContain('proposal envelope is not invalid');
  expect(busy).toContain('outbox');
  const invalid = formatCliError(new Error('OUTBOX_STORE_INVALID'));
  expect(invalid).toContain('could not be validated');
  expect(invalid).toContain('安全性を検証できません');
});
it('gives permission and sharing guidance for UNWRITABLE without claiming corruption', () => {
  const text = formatCliError(new Error('APP_CONFIG_UNWRITABLE'));
  expect(text).toContain('write permissions');
  expect(text).toContain('書き込み権限');
  expect(text).not.toContain('could not be validated');
});
it.each(['APP_CONFIG', 'IDENTITY'])('does not treat %s UNREADABLE as absence', (prefix) => {
  const text = formatCliError(new Error(prefix + '_UNREADABLE'));
  expect(text).toContain('does not mean the file is absent or corrupt');
  expect(text).toContain('存在しないことや破損を意味するものではありません');
});
