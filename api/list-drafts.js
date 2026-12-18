export const config = { maxDuration: 300 };

// Called by the dashboard's "Blog Drafts" panel. Talks to the Docket Blog
// Bridge WordPress plugin using a shared secret header instead of the
// standard Authorization header (which is being stripped on this host).
//
// Also handles Dismiss (POST), merged in here (rather than its own
// api/dismiss-draft.js) to stay under Vercel Hobby's 12-serverless-function
// cap -- this repo was already sitting at exactly 12. GET = list drafts,
// POST = dismiss one (moves it to WP Trash, never a permanent delete).

async function handleList(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const wpRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/list-drafts`, {
    headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET },
  });

  if (!wpRes.ok) {
    const errText = await wpRes.text();
    return res.status(502).json({ error: 'Could not reach WordPress', detail: errText });
  }

  const data = await wpRes.json();
  return res.status(200).json(data);
}

// Preview a draft inside the Docket (no WordPress login needed). Asks the
// Bridge plugin's get-draft route for the post's title, featured image and
// rendered content.
async function handlePreview(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const postId = Number(req.query.preview);
  if (!postId) return res.status(400).json({ error: 'preview must be a post id.' });
  const wpRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/get-draft?postId=${postId}`, {
    headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET },
  });
  const data = await wpRes.json().catch(() => ({}));
  if (wpRes.status === 404 && data.code === 'rest_no_route') {
    return res.status(501).json({ error: 'The WordPress plugin needs its preview update first.' });
  }
  if (!wpRes.ok) return res.status(502).json({ error: data.message || 'Could not load this draft from WordPress.' });
  return res.status(200).json(data);
}

async function handleDismiss(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const { postId } = req.body || {};
  if (!postId) {
    return res.status(400).json({ error: 'postId is required.' });
  }

  const wpRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/trash-draft`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Docket-Secret': DOCKET_SHARED_SECRET,
    },
    body: JSON.stringify({ postId }),
  });

  if (!wpRes.ok) {
    const errText = await wpRes.text();
    return res.status(502).json({ error: 'WordPress rejected the trash request', detail: errText });
  }

  const data = await wpRes.json();
  return res.status(200).json({ success: true, ...data });
}

// One-tap Publish. Refuses while any placeholder image is still in the post,
// so a half-finished post never goes live.
async function handlePublish(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const { postId } = req.body || {};
  if (!postId) return res.status(400).json({ error: 'postId is required.' });
  const base = WP_SITE_URL.replace(/\/$/, '');
  const imgRes = await fetch(`${base}/wp-json/docket/v1/post-images?postId=${encodeURIComponent(postId)}`,
    { headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET } });
  if (imgRes.ok) {
    const imgs = await imgRes.json();
    const left = (imgs.images || []).filter((i) => i.isPlaceholder).length;
    if (left) return res.status(409).json({ error: `This post still has ${left} placeholder image${left > 1 ? 's' : ''}. Make the images first.` });
  }
  const wpRes = await fetch(`${base}/wp-json/docket/v1/publish-draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Docket-Secret': DOCKET_SHARED_SECRET },
    body: JSON.stringify({ postId: Number(postId) }),
  });
  const data = await wpRes.json().catch(() => ({}));
  if (!wpRes.ok) return res.status(502).json({ error: data.message || 'WordPress would not publish this post.' });
  return res.status(200).json({ success: true, ...data });
}

// Sara reviews the waiting drafts: keep & refresh, or skip. Advice only --
// nothing changes in WordPress from this.
async function handleReview(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const out = await reviewCore(WP_SITE_URL, DOCKET_SHARED_SECRET);
  if (out.error) return res.status(502).json(out);
  return res.status(200).json(out);
}

async function reviewCore(WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { error: 'ANTHROPIC_API_KEY is not set.' };
  const base = WP_SITE_URL.replace(/\/$/, '');
  const dr = await fetch(`${base}/wp-json/docket/v1/list-drafts`, { headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET } });
  if (!dr.ok) return { error: 'Could not reach WordPress' };
  const drafts = (await dr.json()).drafts || [];
  let published = [];
  try {
    const pr = await fetch(`${base}/wp-json/wp/v2/posts?per_page=60&status=publish&_fields=title`);
    if (pr.ok) published = (await pr.json()).map((p) => (p.title && p.title.rendered) || '').filter(Boolean);
  } catch (e) {}
  if (!drafts.length) return { reviews: [], total: 0 };
  const today = new Date().toISOString().slice(0, 10);
  const prompt = `You are Sara, blog editor for Orit & Scott (The Oasis Team, Keller Williams Realty Phoenix). Their blog's goal is bringing in NEW CLIENTS through Google search, especially people planning to move to Phoenix / Arizona, plus Phoenix-area buyers and sellers. Today is ${today}.

Review each unpublished draft below and decide:
- "refresh": the topic is still worth publishing (evergreen or still timely, good client intent, not a duplicate of a published post). It will be rewritten with current facts and new paid images, so be selective.
- "skip": dated news, weak client intent, or duplicates a published post.
Be strict about duplicates: many drafts are the same weekly market-update story with different numbers. Among drafts that cover the same core subject, keep at most ONE (the strongest angle) and skip the rest, saying which draft it duplicates. Keep only drafts you would genuinely be proud to publish for bringing in new clients.

Published posts:\n${published.map((t) => '- ' + t).join('\n') || '(none)'}

Drafts:\n${drafts.map((d) => `#${d.id} (${String(d.date).slice(0, 10)}) ${d.title} -- ${String(d.excerpt || '').slice(0, 220)}`).join('\n')}

Call the save_review tool once, with one entry for EVERY draft listed (${drafts.length} in all).`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-5', max_tokens: 6000,
      tools: [{ name: 'save_review', description: 'Save the verdict for every draft.',
        input_schema: { type: 'object', required: ['reviews'], properties: { reviews: { type: 'array', items: {
          type: 'object', required: ['id', 'verdict', 'reason'],
          properties: { id: { type: 'integer' }, verdict: { type: 'string', enum: ['refresh', 'skip'] }, reason: { type: 'string' } } } } } } }],
      tool_choice: { type: 'tool', name: 'save_review' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!r.ok) return { error: 'Sara could not review right now.', detail: (await r.text()).slice(0, 300) };
  const d = await r.json();
  const use = (d.content || []).find((b) => b.type === 'tool_use');
  const reviews = (use && use.input && Array.isArray(use.input.reviews)) ? use.input.reviews : [];
  if (!reviews.length) return { error: 'Sara\'s review came back empty. Try again.' };
  const known = new Set(drafts.map((x) => Number(x.id)));
  return { reviews: reviews.filter((x) => known.has(Number(x.id))), total: drafts.length };
}

// Sara cleans up on her own: reviews, moves every "skip" to the WordPress
// Trash (restorable for 30 days), then reviews the next batch (WordPress
// lists 20 at a time) until nothing more to skip. No images are made here.
async function handleCleanup(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const base = WP_SITE_URL.replace(/\/$/, '');
  const started = Date.now();
  const keep = {}, skipped = [];
  for (let round = 0; round < 6 && Date.now() - started < 200000; round++) {
    const out = await reviewCore(WP_SITE_URL, DOCKET_SHARED_SECRET);
    if (out.error) { if (round === 0) return res.status(502).json(out); break; }
    const skips = out.reviews.filter((r) => r.verdict === 'skip');
    out.reviews.filter((r) => r.verdict === 'refresh').forEach((r) => { keep[r.id] = r; });
    if (!skips.length) break;
    for (const r of skips) {
      const t = await fetch(`${base}/wp-json/docket/v1/trash-draft`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Docket-Secret': DOCKET_SHARED_SECRET },
        body: JSON.stringify({ postId: Number(r.id) }),
      });
      if (t.ok) skipped.push(r);
    }
  }
  return res.status(200).json({ kept: Object.values(keep), skipped });
}

export default async function handler(req, res) {
  try {
    const WP_SITE_URL = process.env.WP_SITE_URL;
    const DOCKET_SHARED_SECRET = process.env.DOCKET_SHARED_SECRET;

    if (!WP_SITE_URL || !DOCKET_SHARED_SECRET) {
      return res.status(500).json({ error: 'Missing one or more required environment variables.' });
    }

    if (req.method === 'GET' && req.query && req.query.preview) {
      return await handlePreview(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'GET') {
      return await handleList(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST' && req.body && req.body.action === 'cleanup') {
      return await handleCleanup(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST' && req.body && req.body.action === 'review') {
      return await handleReview(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST' && req.body && req.body.action === 'publish') {
      return await handlePublish(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST') {
      return await handleDismiss(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
