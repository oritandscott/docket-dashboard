// Higgsfield image generation for Ghostwriter (Sara's blog posts). Redeployed Dec 10 to pick up HF_API_KEY.
// Uses the single HF_API_KEY from Vercel, or the older two-part
// HF_API_KEY_ID + HF_API_KEY_SECRET. Never logs the key.

const BASE = 'https://api.higgsfield.ai';
const MODEL_PATH = '/higgsfield-ai/soul/v2/standard';

// House style added to every image prompt: generic lifestyle scenes only,
// never a real listing, real address or identifiable real person.
// Orit & Scott (2026-12-18): images should be bolder and more provocative,
// scroll-stopping rather than calm stock photos.
const STYLE = 'Bold, scroll-stopping photorealistic editorial photograph, Phoenix Arizona setting, dramatic composition ' +
  'and lighting, rich high-contrast color, strong emotion or tension that tells the story at a glance, ' +
  'glamorous and sensational where it fits, always tasteful, never explicit or revealing, ' +
  'no text, no logos, no watermarks, no recognizable real people or real addresses';

function authHeaders(scheme) {
  const single = process.env.HF_API_KEY;
  const id = process.env.HF_API_KEY_ID;
  const secret = process.env.HF_API_KEY_SECRET;
  // A single key may be saved as HF_API_KEY or (as Orit & Scott did) HF_API_KEY_ID.
  const cred = single || (id && secret ? `${id}:${secret}` : (id || ''));
  if (!cred) return null;
  return { Authorization: `${scheme} ${cred}`, 'Content-Type': 'application/json', Accept: 'application/json' };
}

export function higgsfieldConfigured() {
  return !!authHeaders('Key');
}

async function submit(body) {
  // Higgsfield's docs show "Authorization: Key <credentials>"; fall back to
  // Bearer once in case a single-key account expects that instead.
  for (const scheme of ['Key', 'Bearer']) {
    const headers = authHeaders(scheme);
    const r = await fetch(BASE + MODEL_PATH, { method: 'POST', headers, body: JSON.stringify(body) });
    if (r.status === 401 || r.status === 403) {
      if (scheme === 'Key') continue;
    }
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) { /* keep text for the error */ }
    if (!r.ok) throw new Error(`Higgsfield refused the request (${r.status}): ${text.slice(0, 300)}`);
    return { data, scheme };
  }
  throw new Error('Higgsfield did not accept the API key (check HF_API_KEY in Vercel).');
}

// Generates one image and waits for it. Returns { url, requestId, seconds }.
export async function generateImage(description, { aspect = '16:9', resolution = '1080p', timeoutMs = 50000 } = {}) {
  const started = Date.now();
  const prompt = `${description}. ${STYLE}.`;
  const { data, scheme } = await submit({ prompt, aspect_ratio: aspect, resolution, batch_size: 1, enhance_prompt: true });
  const requestId = data.request_id;
  const statusUrl = data.status_url || `${BASE}/requests/${requestId}/status`;
  const headers = authHeaders(scheme);
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2500));
    const s = await fetch(statusUrl, { headers });
    if (!s.ok) continue;
    const st = await s.json();
    if (st.status === 'completed') {
      const url = st.images && st.images[0] && st.images[0].url;
      if (!url) throw new Error('Higgsfield finished but returned no image.');
      return { url, requestId, seconds: Math.round((Date.now() - started) / 1000), expiresAt: st.expires_at || null };
    }
    if (['failed', 'nsfw', 'canceled'].includes(st.status)) {
      throw new Error(`Higgsfield image ${st.status}${st.error ? ': ' + st.error : ''}`);
    }
  }
  throw new Error(`Higgsfield image not ready after ${Math.round(timeoutMs / 1000)}s (request ${requestId}).`);
}

// Spend so far (Higgsfield has no balance endpoint; /models/usage reports
// completed generations, at most 31 days per request).
export async function usageSince(startIso) {
  const h = authHeaders('Key');
  if (!h) return null;
  let total = 0, count = 0;
  let start = new Date(startIso);
  const now = new Date();
  for (let guard = 0; start < now && guard < 14; guard++) {
    const end = new Date(Math.min(now.getTime(), start.getTime() + 30 * 86400000));
    const q = new URLSearchParams({ start: start.toISOString(), end: end.toISOString(), timeframe: 'day', limit: '100' });
    const r = await fetch(`${BASE}/models/usage?${q}`, { headers: h });
    if (!r.ok) throw new Error(`Higgsfield usage not available (${r.status})`);
    const d = await r.json();
    for (const b of d.time_series || []) for (const x of b.results || []) { total += Number(x.cost) || 0; count += Number(x.quantity) || 0; }
    start = end;
  }
  return { spentUsd: total, images: count };
}
