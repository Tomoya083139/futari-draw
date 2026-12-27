// Japanese text normalization, Guess matching, and Shiritori chain evaluation

const SMALL_TO_LARGE_KANA: Record<string, string> = {
  ぁ: 'あ',
  ぃ: 'い',
  ぅ: 'う',
  ぇ: 'え',
  ぉ: 'お',
  ゃ: 'や',
  ゅ: 'ゆ',
  ょ: 'よ',
  っ: 'つ',
  ゎ: 'わ',
};

const VOWEL_ROW_MAP: Record<string, string> = {
  あ: 'あ', か: 'あ', さ: 'あ', た: 'あ', な: 'あ', は: 'あ', ま: 'あ', や: 'あ', ら: 'あ', わ: 'あ',
  が: 'あ', ざ: 'あ', だ: 'あ', ば: 'あ', ぱ: 'あ', ぁ: 'あ', ゃ: 'あ', ゎ: 'あ',
  い: 'い', き: 'い', し: 'い', ち: 'い', に: 'い', ひ: 'い', み: 'い', り: 'い',
  ぎ: 'い', じ: 'い', ぢ: 'い', び: 'い', ぴ: 'い', ぃ: 'い',
  う: 'う', く: 'う', す: 'う', つ: 'う', ぬ: 'う', ふ: 'う', む: 'う', ゆ: 'う', る: 'う',
  ぐ: 'う', ず: 'う', づ: 'う', ぶ: 'う', ぷ: 'う', ぅ: 'う', ゅ: 'う', っ: 'う',
  え: 'え', け: 'え', せ: 'え', て: 'え', ね: 'え', へ: 'え', め: 'え', れ: 'え',
  げ: 'え', ぜ: 'え', で: 'え', べ: 'え', ぺ: 'え', ぇ: 'え',
  お: 'お', こ: 'お', そ: 'お', と: 'お', の: 'お', ほ: 'お', も: 'お', よ: 'お', ろ: 'お', を: 'お',
  ご: 'お', ぞ: 'お', ど: 'お', ぼ: 'お', ぽ: 'お', ぉ: 'お', ょ: 'お',
};

/** Convert Katakana to Hiragana, normalize spaces and ASCII width */
export function normalizeJapanese(input: string): string {
  return input
    .trim()
    .replace(/[\s　・!！?？。、,.「」『』()（）]/g, '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[\u30A1-\u30F6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

export function checkGuessMatch(guess: string, targetWord: string, reading: string, aliases: string[]): boolean {
  const normGuess = normalizeJapanese(guess);
  if (!normGuess) return false;

  const candidates = [targetWord, reading, ...aliases].map(normalizeJapanese).filter(Boolean);
  return candidates.includes(normGuess);
}

/** Returns the effective first kana for shiritori matching */
export function getFirstKana(raw: string): string {
  const norm = normalizeJapanese(raw);
  if (!norm) return '';
  const first = norm[0];
  return SMALL_TO_LARGE_KANA[first] ?? first;
}

/** Returns the effective ending kana(s) for shiritori matching (handles ー and small kana) */
export function getLastKanaCandidates(raw: string): string[] {
  const norm = normalizeJapanese(raw);
  if (!norm) return [];

  const last = norm[norm.length - 1];
  if (last === 'ー' && norm.length >= 2) {
    const prev = norm[norm.length - 2];
    const prevNormalized = SMALL_TO_LARGE_KANA[prev] ?? prev;
    const vowel = VOWEL_ROW_MAP[prev];
    // Accept either the preceding kana (common casual rule: カレー -> れ) or its vowel (え)
    return Array.from(new Set([prevNormalized, ...(vowel ? [vowel] : [])]));
  }

  return [SMALL_TO_LARGE_KANA[last] ?? last];
}

export interface ShiritoriLinkCheck {
  connected: boolean;
  endedWithN: boolean;
  missingWord: boolean;
  expectedStart: string[];
  actualStart: string;
}

export function evaluateShiritoriChain(words: string[]): {
  checks: ShiritoriLinkCheck[];
  streak: number;
  totalLinks: number;
} {
  const checks: ShiritoriLinkCheck[] = [];
  let streak = 0;
  let broken = false;

  for (let i = 0; i < words.length; i++) {
    const curr = normalizeJapanese(words[i]);
    const missingWord = !curr || curr === '?' || curr === '？';
    const endedWithN = !missingWord && curr.endsWith('ん');

    if (i === 0) {
      const ok = !missingWord && !endedWithN;
      checks.push({
        connected: ok,
        endedWithN,
        missingWord,
        expectedStart: [],
        actualStart: getFirstKana(curr),
      });
      if (ok) streak = 1;
      else broken = true;
      continue;
    }

    const prev = normalizeJapanese(words[i - 1]);
    const expected = getLastKanaCandidates(prev);
    const actual = getFirstKana(curr);
    const connected = !missingWord && expected.length > 0 && expected.includes(actual) && !endedWithN;

    checks.push({
      connected,
      endedWithN,
      missingWord,
      expectedStart: expected,
      actualStart: actual,
    });

    if (!broken && connected) {
      streak++;
    } else {
      broken = true;
    }
  }

  return {
    checks,
    streak,
    totalLinks: Math.max(0, words.length - 1),
  };
}
