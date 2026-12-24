/**
 * Uzbek-aware typo-tolerant (fuzzy) search helper.
 * Handles:
 * - Latin <-> Cyrillic Uzbek transliteration
 * - Apostrophe / o‘ / g‘ / x-h / double-letter normalization
 * - Damerau-Levenshtein edit distance for typos (e.g. "krasofka" -> "krossovka", "parfum" -> "parfyum", "kiymla" -> "kiyimlar")
 */

const CYR_TO_LAT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "j", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "x", ц: "s", ч: "ch", ш: "sh", щ: "sh",
  ъ: "", ы: "i", ь: "", э: "e", ю: "yu", я: "ya", ў: "o", қ: "q", ғ: "g", ҳ: "h",
};

export function normalizeUzbekText(raw: string): string {
  const lower = String(raw || "").toLowerCase();
  let translit = "";
  for (const ch of lower) {
    translit += CYR_TO_LAT[ch] !== undefined ? CYR_TO_LAT[ch] : ch;
  }
  return translit
    .replace(/['’‘ʻ`´"]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function phoneticFold(word: string): string {
  return word
    .replace(/h/g, "x")
    .replace(/q/g, "k")
    .replace(/(.)\1+/g, "$1")
    .replace(/o/g, "a");
}

export function damerauLevenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[la][lb];
}

/**
 * Returns similarity score in [0..100]. 0 means no match.
 * Exact substring = 100, strong prefix = 85+, typo match = 45..80.
 */
export function fuzzyScore(query: string, ...haystacks: Array<string | null | undefined>): number {
  const nq = normalizeUzbekText(query);
  if (!nq) return 100;
  const text = normalizeUzbekText(haystacks.filter(Boolean).join(" "));
  if (!text) return 0;

  if (text.includes(nq)) {
    return text.startsWith(nq) ? 100 : 92;
  }

  const qTokens = nq.split(" ").filter(Boolean);
  const hTokens = text.split(" ").filter(Boolean);
  if (!qTokens.length || !hTokens.length) return 0;

  let totalScore = 0;
  for (const qt of qTokens) {
    const qFold = phoneticFold(qt);
    let best = 0;

    for (const ht of hTokens) {
      if (ht === qt) {
        best = Math.max(best, 100);
        break;
      }
      if (ht.startsWith(qt) || qt.startsWith(ht)) {
        const ratio = Math.min(qt.length, ht.length) / Math.max(qt.length, ht.length);
        if (ratio >= 0.55 || qt.length >= 3) {
          best = Math.max(best, Math.round(78 + ratio * 16));
          continue;
        }
      }
      if (ht.includes(qt)) {
        best = Math.max(best, 82);
        continue;
      }

      const maxDist = qt.length <= 3 ? 1 : qt.length <= 6 ? 2 : 3;
      const dist = damerauLevenshtein(qt, ht);
      if (dist <= maxDist) {
        const sim = 1 - dist / Math.max(qt.length, ht.length);
        if (sim >= 0.45) {
          best = Math.max(best, Math.round(45 + sim * 40));
        }
      }

      // Also check prefix of longer haystack word against typo query (e.g., "krasof" vs "krossovka")
      if (ht.length > qt.length && qt.length >= 4) {
        const pref = ht.slice(0, qt.length + 1);
        const pDist = damerauLevenshtein(qt, pref);
        if (pDist <= Math.min(2, maxDist)) {
          const sim = 1 - pDist / pref.length;
          best = Math.max(best, Math.round(48 + sim * 34));
        }
      }

      // Phonetic fold fallback ("krasofka" vs "krossovka", "parfum" vs "parfyum", "xudik" vs "hudik")
      const hFold = phoneticFold(ht);
      if (qFold.length >= 3 && hFold.length >= 3) {
        if (hFold.includes(qFold)) {
          best = Math.max(best, 76);
        } else {
          const fDist = damerauLevenshtein(qFold, hFold);
          if (fDist <= (qFold.length <= 5 ? 1 : 2)) {
            const sim = 1 - fDist / Math.max(qFold.length, hFold.length);
            if (sim >= 0.5) best = Math.max(best, Math.round(46 + sim * 34));
          }
        }
      }
    }

    if (best < 42) return 0;
    totalScore += best;
  }

  return Math.round(totalScore / qTokens.length);
}
