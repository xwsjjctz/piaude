// Offsets refer to the original string, even when case folding expands a character.
export interface Hit {
  text: string;
  marks: number[];
  score: number;
}

function offsets(text: string, folded: string, positions: number[]) {
  if (text.length === folded.length || !positions.length) return positions;
  const result: number[] = [];
  let original = 0,
    lower = 0,
    next = 0;
  for (const char of text) {
    lower += char.toLowerCase().length;
    while (positions[next] < lower) {
      result.push(original);
      next++;
    }
    if (next === positions.length) break;
    original += char.length;
  }
  return result;
}

function match(text: string, words: string[]) {
  const folded = text.toLowerCase();
  const positions = new Set<number>();
  let score = 0;
  for (const word of words) {
    let start = folded.indexOf(word);
    if (start >= 0) {
      score += 100 + (folded === word ? 60 : 0);
      let i = start;
      for (const char of word) {
        positions.add(i);
        i += char.length;
      }
    } else {
      let end = 0;
      for (const char of word) {
        const at = folded.indexOf(char, end);
        if (at < 0) return;
        if (start < 0) start = at;
        positions.add(at);
        end = at + char.length;
      }
      score += 50 - Math.min(45, end - start - word.length);
    }
    if (start === 0) score += 25;
    else if (/[\s/!_.-]/.test(folded[start - 1])) score += 15;
  }
  return {
    text,
    marks: offsets(
      text,
      folded,
      [...positions].sort((a, b) => a - b),
    ),
    score,
  };
}

// Caller provides newest first. Stable sorting preserves recency on ties.
export function searchHistory(entries: string[], query: string): Hit[] {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const hits: Hit[] = [];
  for (const text of entries) {
    if (!words.length) hits.push({ text, marks: [], score: 0 });
    else {
      const hit = match(text, words);
      if (hit) hits.push(hit);
    }
  }
  return hits.sort((a, b) => b.score - a.score);
}

// Keep long inputs cheap to render and center the snippet near the first match.
export function snippet(hit: Hit, width: number, highlight: (s: string) => string, multiline = false) {
  const { text, marks } = hit;
  let start = Math.max(0, (marks[0] ?? 0) - Math.floor(width / 5));
  if (start && /[\udc00-\udfff]/.test(text[start])) start--;
  const end = Math.min(text.length, start + width * (multiline ? 8 : 2));
  let out = start ? "…" : "",
    index = start,
    next = 0;
  for (const char of text.slice(start, end)) {
    const visible =
      multiline && char === "\n" ? char : char.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
    while (marks[next] < index) next++;
    out += marks[next] === index ? highlight(visible) : visible;
    index += char.length;
  }
  return out + (end < text.length ? "…" : "");
}
