/**
 * CJK-aware tokenization for the `unicode61` FTS5 index (design §19.1-4).
 *
 * SQLite's `unicode61` tokenizer treats a whole run of Han characters as one
 * token, so a query for a word inside a Chinese sentence finds nothing. Indexing
 * overlapping adjacent-character pairs (bigrams) instead restores substring
 * recall without adding a runtime dependency. Latin and digit runs stay whole
 * words, which keeps English matching exact and cheap.
 */

/**
 * A character that belongs to a Latin, digit or other non-CJK word. Combining
 * marks are included so decomposed accents stay attached to their base letter.
 */
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u

/** Second code point of the supplementary CJK ideograph blocks. */
const CJK_EXTENSION_END = 0x2fa1f

/**
 * Whether a code point is written without spaces and benefits from bigram
 * indexing: Han (all planes), Hiragana, Katakana and Hangul.
 *
 * @param codePoint Unicode code point.
 * @returns `true` for CJK scripts that must be split into bigrams.
 */
function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x2eff) || // CJK Radicals Supplement
    (codePoint >= 0x2f00 && codePoint <= 0x2fdf) || // Kangxi Radicals
    (codePoint >= 0x3040 && codePoint <= 0x30ff) || // Hiragana and Katakana
    (codePoint >= 0x31f0 && codePoint <= 0x31ff) || // Katakana Phonetic Extensions
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) || // CJK Unified Ideographs
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK Compatibility Ideographs
    (codePoint >= 0x1100 && codePoint <= 0x11ff) || // Hangul Jamo
    (codePoint >= 0x3130 && codePoint <= 0x318f) || // Hangul Compatibility Jamo
    (codePoint >= 0xac00 && codePoint <= 0xd7af) || // Hangul Syllables
    (codePoint >= 0x20000 && codePoint <= CJK_EXTENSION_END) || // CJK Extensions B-F
    (codePoint >= 0x30000 && codePoint <= 0x323af) // CJK Extensions G-H
  )
}

/**
 * Split text into FTS tokens.
 *
 * A continuous CJK run becomes its overlapping bigrams; a run of one character
 * stays as that character. Latin/digit runs stay whole words and are lowercased.
 * Whitespace and punctuation only separate runs and never reach the index.
 *
 * @param text Arbitrary user or memory text.
 * @returns Tokens in source order.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  let cjkRun: string[] = []
  let word = ''

  const flushCjk = (): void => {
    for (let index = 0; index + 1 < cjkRun.length; index += 1) {
      tokens.push(cjkRun[index] + cjkRun[index + 1])
    }
    if (cjkRun.length === 1) tokens.push(cjkRun[0])
    cjkRun = []
  }

  const flushWord = (): void => {
    if (word !== '') tokens.push(word.toLowerCase())
    word = ''
  }

  for (const character of text) {
    const codePoint = character.codePointAt(0)
    if (codePoint === undefined) continue
    if (isCjkCodePoint(codePoint)) {
      flushWord()
      cjkRun.push(character)
    } else if (WORD_CHARACTER.test(character)) {
      flushCjk()
      word += character
    } else {
      flushCjk()
      flushWord()
    }
  }
  flushCjk()
  flushWord()
  return tokens
}

/**
 * CJK-aware bigram tokenization rendered as the space-joined string stored in
 * `memories.search_text`.
 *
 * @param text Arbitrary user or memory text.
 * @returns Space-joined tokens, or `''` when the text has none.
 */
export function cjkBigram(text: string): string {
  return tokenize(text).join(' ')
}
