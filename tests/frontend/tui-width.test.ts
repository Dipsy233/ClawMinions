import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_KAOMOJI_FACES,
  padLeft,
  padRight,
  stripAnsi,
  truncateAnsi,
  visWidth,
  wrapAnsi,
} from '../../src/tui/index.js';
import { DEFAULT_ROOT_FACE } from '../../src/tui/skin/presets.js';
import { graphemeWidth, splitGraphemes } from '../../src/tui/term/width.js';

test('ASCII printable fast-path computes exact width, splits and truncates cleanly', () => {
  assert.equal(visWidth(''), 0);
  assert.equal(visWidth('ClawMinions v0.4.0'), 18);
  assert.deepEqual(splitGraphemes('abc'), ['a', 'b', 'c']);
  assert.equal(truncateAnsi('abcdefgh', 8), 'abcdefgh');
  assert.equal(truncateAnsi('abcdefgh', 5), 'abcd…');
  assert.equal(truncateAnsi('abcdefgh', 5, '...'), 'ab...');
  assert.equal(padRight('abc', 6), 'abc   ');
  assert.equal(padLeft('abc', 6), '   abc');
});

test('CJK ideographs, fullwidth/halfwidth variants, combining marks and kaomoji faces keep strict column widths', () => {
  assert.equal(visWidth('虾兵蟹将'), 8);
  assert.equal(visWidth('ＡＢＣ１２３'), 12); // Fullwidth ASCII
  assert.equal(visWidth('ｶﾀｶﾅ'), 4); // Halfwidth Katakana (U+FF61..U+FF9F)
  assert.equal(visWidth('カタカナ'), 8); // Fullwidth Katakana
  assert.equal(visWidth('𠀀'), 2); // CJK Unified Ideographs Ext B (U+20000)
  assert.equal(visWidth('e\u0301'), 1); // Latin 'e' + combining acute accent
  assert.equal(visWidth('a\u200bb\u200cc'), 3); // Zero-width space & ZWNJ

  assert.equal(visWidth(DEFAULT_ROOT_FACE), 3);
  for (const face of DEFAULT_KAOMOJI_FACES) {
    assert.equal(visWidth(face), 3, `kaomoji "${face}" must remain 3 terminal columns`);
  }
});

test('Emoji_Presentation in BMP, ZWJ sequences, VS15/VS16, skin tones, keycaps and flags measure as 2 columns', () => {
  // BMP characters with Emoji_Presentation=Yes (U+2300..U+2BFF)
  for (const bmpEmoji of ['⌚', '⌛', '⏳', '⚡', '✅', '✨', '❌', '❓', '⭐']) {
    assert.equal(graphemeWidth(bmpEmoji), 2, `BMP emoji ${bmpEmoji} should be 2 columns`);
    assert.equal(visWidth(bmpEmoji), 2);
  }

  // VS16 (\uFE0F) widens text-default Emoji-property characters to 2 columns; VS15 (\uFE0E) keeps text 1 column
  assert.equal(visWidth('❤'), 1);
  assert.equal(visWidth('❤️'), 2);
  assert.equal(visWidth('⚠'), 1);
  assert.equal(visWidth('⚠️'), 2);
  assert.equal(visWidth('✈'), 1);
  assert.equal(visWidth('✈️'), 2);
  assert.equal(visWidth('☺\ufe0e'), 1);
  assert.equal(visWidth('☺️'), 2);

  // Skin-tone modifiers (standalone vs attached)
  assert.equal(visWidth('👍'), 2);
  assert.equal(visWidth('👍🏽'), 2);
  assert.equal(visWidth('👋🏿'), 2);

  // Complex ZWJ compositions (family, profession + skin tone, flag + rainbow)
  assert.equal(splitGraphemes('👩‍💻').length, 1);
  assert.equal(visWidth('👩‍💻'), 2);
  assert.equal(visWidth('👩🏽‍🔬'), 2);
  assert.equal(visWidth('👨‍👩‍👧‍👦'), 2);
  assert.equal(visWidth('🏳️‍🌈'), 2);
  assert.equal(visWidth('👨‍🔧'), 2); // Profession ZWJ sequence

  // Keycap sequences & Regional Indicator flags
  assert.equal(visWidth('1️⃣'), 2);
  assert.equal(visWidth('#️⃣'), 2);
  assert.equal(visWidth('🇨🇳'), 2);
  assert.equal(visWidth('🇺🇸🇯🇵'), 4);
});

test('ANSI SGR/OSC sequences and dangling unclosed escape fragments do not distort width or leak raw ESC', () => {
  const styled = '\x1b[1m\x1b[38;2;255;100;80m领队 👨‍🔧 👩‍💻 Ready\x1b[0m';
  // '领队'(4) + ' '(1) + '👨‍🔧'(2) + ' '(1) + '👩‍💻'(2) + ' '(1) + 'Ready'(5) = 16
  assert.equal(stripAnsi(styled), '领队 👨‍🔧 👩‍💻 Ready');
  assert.equal(visWidth(styled), 16);

  // Truncating across CJK + ZWJ emoji boundary preserves valid reset and never splits grapheme clusters
  const clipped = truncateAnsi(styled, 10);
  assert.ok(visWidth(clipped) <= 10);
  assert.equal(stripAnsi(clipped), '领队 👨‍🔧 …');
  assert.ok(clipped.includes('\x1b[0m'));

  // OSC 8 hyperlink and OSC 7501 status sequences have zero visual width
  const osc = '\x1b]8;;https://example.com\x07链接🚀\x1b]8;;\x07';
  assert.equal(stripAnsi(osc), '链接🚀');
  assert.equal(visWidth(osc), 6);

  // Unclosed / truncated trailing CSI or OSC fragments are stripped without corrupting width or leaking raw ESC
  assert.equal(stripAnsi('hello\x1b[38;2;255'), 'hello');
  assert.equal(visWidth('hello\x1b[38;2;255'), 5);
  assert.equal(truncateAnsi('\x1b[31m你好\x1b[38;2;', 10), '\x1b[31m你好\x1b[0m');
  assert.equal(stripAnsi('world\x1b]0;unterminated-title'), 'world');
  assert.equal(visWidth('world\x1b]0;unterminated-title'), 5);
  assert.equal(visWidth('tail\x1b'), 4);
  assert.equal(truncateAnsi('tail\x1b', 10), 'tail');

  // wrapAnsi handles mixed ANSI + CJK + Emoji + short `\x1b[m` reset within column budget
  const lines = wrapAnsi('\x1b[32m任务进度⏳：👩‍💻正在修复Unicode列宽与ANSI截断\x1b[m', 12, '  ');
  assert.ok(lines.length >= 3);
  for (const line of lines) {
    assert.ok(visWidth(line) <= 12, `wrapped line exceeded 12 cols (${visWidth(line)}): ${stripAnsi(line)}`);
  }
});
