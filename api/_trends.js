// What people across the US are typing into Google right now, about real
// estate and about moving to Phoenix / Arizona. Uses Google's public
// autocomplete suggestions (ordered by how often people search them).
// Never throws: on any failure it returns whatever it collected.

const SEEDS = [
  // Relocation (the YouTube audience)
  'moving to phoenix', 'moving to arizona', 'living in phoenix', 'is phoenix a good place to live',
  'cost of living in phoenix', 'best places to live in arizona', 'best phoenix suburbs',
  'scottsdale vs', 'phoenix vs', 'retire in arizona',
  // Phoenix market
  'phoenix housing market', 'phoenix real estate', 'arizona home prices', 'arizona property tax',
  // US-wide real estate demand
  'housing market', 'mortgage rates', 'should i buy a house', 'should i sell my house',
  'first time home buyer', 'when is the best time to buy a house', 'how much house can i afford',
  'home prices',
];

async function suggest(q) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3500);
    const r = await fetch(
      `https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=us&q=${encodeURIComponent(q)}`,
      { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    clearTimeout(t);
    if (!r.ok) return [];
    const data = JSON.parse(await r.text());
    return Array.isArray(data[1]) ? data[1].filter((s) => typeof s === 'string') : [];
  } catch (e) {
    return [];
  }
}

export async function popularSearches() {
  const lists = await Promise.all(SEEDS.map(suggest));
  const out = [];
  SEEDS.forEach((seed, i) => {
    const items = lists[i].filter((s) => s.toLowerCase() !== seed).slice(0, 8);
    if (items.length) out.push({ seed, items });
  });
  return out;
}

export function searchesForPrompt(groups) {
  if (!groups || !groups.length) return '';
  return groups.map((g) => `"${g.seed}…" → ${g.items.map((s) => `"${s}"`).join(', ')}`).join('\n');
}
