import { terms } from './search.js';

/**
 * Which places answer to what was typed, best first.
 *
 * The same rule as every other search in this app — every word has to be
 * there somewhere — applied to a place's name, its translation, the other
 * words people use for it, and the heading it sits under. So "stock count",
 * "stocktake" and "count shelf" all find the same screen, and so does the
 * Arabic on its tile.
 *
 * Ranked, because "sales" is on four labels and in a dozen keyword lists and
 * the one called *Sales* should be at the top. A name that starts with what
 * was typed beats a name that contains it, which beats a keyword, which beats
 * a heading: the closer the match is to the word on the screen, the more
 * likely it is the screen that was meant.
 *
 * `t` translates a label; passed in rather than imported so this can be run
 * where there is no React, which is where its tests live.
 */
export function rankPlaces(places, query, t = (s) => s, limit = 8) {
  const words = terms(query);
  if (words.length === 0) return [];
  const whole = words.join(' ');

  const scored = [];
  places.forEach((place, index) => {
    const label = String(place.label).toLowerCase();
    const shown = String(t(place.label)).toLowerCase();
    const keywords = String(place.keywords || '').toLowerCase();
    const group = `${String(place.group || '')} ${String(t(place.group || ''))}`.toLowerCase();
    const names = shown === label ? [label] : [shown, label];

    let score = 0;
    for (const word of words) {
      const inName = names.some((n) => n.includes(word));
      const inKeywords = keywords.includes(word);
      const inGroup = group.includes(word);
      if (!inName && !inKeywords && !inGroup) return;
      if (names.some((n) => n.split(/\s+/).some((part) => part.startsWith(word)))) score += 80;
      else if (inName) score += 60;
      else if (keywords.split(/\s+/).some((part) => part.startsWith(word))) score += 40;
      else if (inKeywords) score += 30;
      else score += 10;
    }
    /* The whole phrase at the start of the name is the strongest sign of all. */
    if (names.some((n) => n.startsWith(whole))) score += 100;
    scored.push({ place, score, length: shown.length, index });
  });

  scored.sort((a, b) => b.score - a.score || a.length - b.length || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.place);
}
