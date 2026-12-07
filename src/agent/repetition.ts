// Now and then a model writes its whole answer, then starts over and writes it again in the
// same reply. This finds the line where the answer restarts and keeps only the first copy.
//
// "Restarts" means: from some line on, the rest of the text opens like the answer did (similar
// first line), uses mostly the same words as everything before it, and mentions no new numbers
// (order numbers, dates, prices). That last check keeps answers like "Your order ORD-1001 ...
// Your order ORD-1002 ..." intact: they look alike but are about different things. Both copies
// must be a real answer (at least MIN_WORDS words), so short repeated phrases are left alone.

const MIN_WORDS = 30;
const OPENING_SIMILARITY = 0.5; // first line of the copy vs first line of the answer
const BODY_SIMILARITY = 0.6; // words of the copy vs words of the answer
const SAME_NUMBERS = 0.8; // share of the copy's numbers that already appear in the answer

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

function numbers(words: Set<string>): string[] {
  return [...words].filter((word) => /\d/.test(word));
}

// Share of distinct words the two texts have in common (Jaccard similarity, 0..1).
function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  const total = a.size + b.size - shared;
  return total === 0 ? 0 : shared / total;
}

export function removeRepeatedAnswer(text: string): { text: string; repeated: boolean } {
  const lines = text.split('\n');
  const openingIndex = lines.findIndex((line) => line.trim() !== '');
  if (openingIndex === -1) return { text, repeated: false };
  const opening = words(lines[openingIndex]!);

  for (let i = openingIndex + 1; i < lines.length; i++) {
    if (similarity(words(lines[i]!), opening) < OPENING_SIMILARITY) continue;

    const first = lines.slice(0, i).join('\n');
    const second = lines.slice(i).join('\n');
    const firstWords = words(first);
    const secondWords = words(second);
    if (firstWords.size < MIN_WORDS || secondWords.size < MIN_WORDS) continue;

    if (similarity(firstWords, secondWords) < BODY_SIMILARITY) continue;

    const secondNumbers = numbers(secondWords);
    const known = secondNumbers.filter((n) => firstWords.has(n)).length;
    if (secondNumbers.length > 0 && known / secondNumbers.length < SAME_NUMBERS) continue;

    return { text: first.trimEnd(), repeated: true };
  }
  return { text, repeated: false };
}
