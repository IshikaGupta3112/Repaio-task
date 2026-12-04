// Reciprocal Rank Fusion (RRF): merges several ranked lists into one.
// An item's score is the sum of 1 / (k + rank) over every list it appears in, so items that rank
// well in BOTH the vector list and the keyword list rise to the top. It only uses positions, so we
// never have to compare a cosine similarity with a keyword rank (they're on different scales).
// k = 60 is the value from the original paper; it stops the #1 item from dominating.
export function reciprocalRankFusion(rankedLists: string[][], k = 60): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return scores;
}

// Turns a question into a Postgres full-text query that matches ANY of its words
// ("how long does shipping take" -> "how | long | does | shipping | take").
// Postgres drops stop words like "how" and "does" and stems the rest ("shipping" -> "ship").
// Only letters and digits are kept, so user input can't inject tsquery syntax.
export function toKeywordQuery(text: string): string | null {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 1);
  const unique = [...new Set(words)].slice(0, 30);
  return unique.length > 0 ? unique.join(' | ') : null;
}
