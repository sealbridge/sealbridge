// SPDX-License-Identifier: Apache-2.0
const displayControls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function terminalText(value: string): string {
  return value.replace(displayControls, ' ');
}

/** Escape display controls after serialization, preserving JSON values and keys.
 * Only serializer-owned newlines (pretty JSON) remain literal. Never sanitize
 * the input object: that would change its values after parsing.
 */
export function literalJson(value: unknown, _replacer: null = null, space?: number): string {
  const serialized = JSON.stringify(value, null, space);
  if (serialized === undefined) throw new TypeError('VALUE_NOT_JSON_SERIALIZABLE');
  return serialized.replace(displayControls, (character) =>
    character === '\n'
      ? character
      : character
          .split('')
          .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
          .join(''),
  );
}
