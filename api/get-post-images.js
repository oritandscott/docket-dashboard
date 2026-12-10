import { generateImage, higgsfieldConfigured, usageSince } from './_higgsfield.js';

export const config = { maxDuration: 300 };

// Called by the Blog Drafts panel's "Manage Images" view.
//
// Also handles the image swap (POST), merged in here (rather than its own
// api/swap-image.js) to stay under Vercel Hobby's 12-serverless-function
// cap -- this repo was already sitting at exactly 12. GET = list a post's
// images, POST = swap a placeholder image for a real one the user pasted in.

async function handleList(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const postId = req.query.postId;
  if (!postId) {
    return res.status(400).json({ error: 'postId query parameter is required.' });
  }

  const wpRes = await fetch(
    `${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/post-images?postId=${encodeURIComponent(postId)}`,
    { headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET } }
  );

  if (!wpRes.ok) {
    const errText = await wpRes.text();
    return res.status(502).json({ error: 'Could not reach WordPress', detail: errText });
  }

  const data = await wpRes.json();
  return res.status(200).json(data);
}

async function handleSwap(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET) {
  const { postId, oldSrc, newSrc } = req.body || {};
  if (!postId || !oldSrc || !newSrc) {
    return res.status(400).json({ error: 'postId, oldSrc, and newSrc are required.' });
  }

  const wpRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/swap-image`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Docket-Secret': DOCKET_SHARED_SECRET,
    },
    body: JSON.stringify({ postId, oldSrc, newSrc }),
  });

  if (!wpRes.ok) {
    const errText = await wpRes.text();
    return res.status(502).json({ error: 'WordPress rejected the swap', detail: errText });
  }

  const data = await wpRes.json();
  return res.status(200).json(data);
}

// ---------- Higgsfield images (Ghostwriter v2) ----------
// Every placeholder in a draft (placehold.co, with its description in the
// text= param) is replaced by a fresh Higgsfield image that WordPress copies
// into its own Media Library (Higgsfield links expire). The hero image also
// becomes the post's featured image.

function wpBase(url) { return url.replace(/\/$/, ''); }

function describePlaceholder(src) {
  const m = /[?&]text=([^&"]+)/.exec(src || '');
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch (e) { return m[1].replace(/\+/g, ' '); }
}

async function wpGetImages(WP_SITE_URL, SECRET, postId) {
  const r = await fetch(`${wpBase(WP_SITE_URL)}/wp-json/docket/v1/post-images?postId=${encodeURIComponent(postId)}`,
    { headers: { 'X-Docket-Secret': SECRET } });
  if (!r.ok) throw new Error(`WordPress would not list the images (${r.status})`);
  return r.json();
}

// Fills the placeholders of one post until the time budget runs out.
async function fillPost(WP_SITE_URL, SECRET, postId, deadline) {
  const data = await wpGetImages(WP_SITE_URL, SECRET, postId);
  const placeholders = (data.images || []).filter((i) => i.isPlaceholder);
  const done = [], failed = [];
  for (const img of placeholders) {
    if (Date.now() > deadline - 70000) break; // leave room for one image + upload
    const desc = describePlaceholder(img.src) || data.title || 'Phoenix Arizona home lifestyle';
    const hero = /placehold\.co\/1200x/i.test(img.src);
    try {
      const gen = await generateImage(desc, { aspect: hero ? '16:9' : '3:2', resolution: hero ? '1080p' : '720p', timeoutMs: 55000 });
      const r = await fetch(`${wpBase(WP_SITE_URL)}/wp-json/docket/v1/sideload-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Docket-Secret': SECRET },
        body: JSON.stringify({ postId: Number(postId), url: gen.url, alt: desc, oldSrc: img.src, featured: hero }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.success) throw new Error(out.message || out.error || `WordPress upload failed (${r.status})`);
      done.push({ description: desc, url: out.url, featured: hero, seconds: gen.seconds });
    } catch (e) {
      failed.push({ description: desc, error: String(e.message || e) });
    }
  }
  const left = placeholders.length - done.length;
  return { postId: Number(postId), title: data.title, filled: done.length, remaining: left, done, failed };
}

async function handleFill(req, res, WP_SITE_URL, SECRET) {
  if (!higgsfieldConfigured()) return res.status(400).json({ error: 'Higgsfield is not set up in Vercel (HF_API_KEY).' });
  const { postId } = req.body || {};
  if (!postId) return res.status(400).json({ error: 'postId is required.' });
  const result = await fillPost(WP_SITE_URL, SECRET, postId, Date.now() + 280000);
  return res.status(200).json(result);
}

// Scheduled run (see vercel.json): fill placeholders in every waiting draft.
async function handleAutoImages(req, res, WP_SITE_URL, SECRET) {
  if (process.env.CRON_SECRET && req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!higgsfieldConfigured()) return res.status(200).json({ skipped: 'Higgsfield not configured' });
  const deadline = Date.now() + 280000;
  const lr = await fetch(`${wpBase(WP_SITE_URL)}/wp-json/docket/v1/list-drafts`, { headers: { 'X-Docket-Secret': SECRET } });
  if (!lr.ok) return res.status(502).json({ error: 'Could not reach WordPress' });
  const { drafts = [] } = await lr.json();
  const results = [];
  for (const d of drafts) {
    if (Date.now() > deadline - 70000) break;
    const r = await fillPost(WP_SITE_URL, SECRET, d.id, deadline);
    if (r.filled || r.failed.length) results.push(r);
  }
  return res.status(200).json({ results });
}

export default async function handler(req, res) {
  try {
    // One-off Higgsfield test (behind the dashboard password): open
    // /api/get-post-images?higgsfieldTest=1 while logged in to the Docket.
    if (req.method === 'GET' && req.query.higgsfieldTest) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (!higgsfieldConfigured()) {
        return res.status(200).send('<p style="font-family:sans-serif">HF_API_KEY is not set in Vercel yet (or the site has not redeployed since it was added).</p>');
      }
      try {
        const img = await generateImage('A happy couple relaxing on a backyard patio at golden hour with desert mountains and palm trees in the distance', { aspect: '16:9', resolution: '1080p' });
        return res.status(200).send(`<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0B0B0C;color:#ECECEC;font-family:sans-serif;padding:24px">
<h2 style="color:#C9A15D;font-family:Georgia,serif;font-style:italic">Sara's Higgsfield test image</h2>
<p>Ready in ${img.seconds} seconds. Request ${img.requestId}.${img.expiresAt ? ' Link expires ' + img.expiresAt + '.' : ''}</p>
<img src="${img.url}" style="max-width:100%;border-radius:8px"></body>`);
      } catch (e) {
        return res.status(200).send(`<p style="font-family:sans-serif">Higgsfield test failed: ${String(e.message).replace(/</g,'&lt;')}</p>`);
      }
    }
    const WP_SITE_URL = process.env.WP_SITE_URL;
    const DOCKET_SHARED_SECRET = process.env.DOCKET_SHARED_SECRET;

    if (!WP_SITE_URL || !DOCKET_SHARED_SECRET) {
      return res.status(500).json({ error: 'Missing one or more required environment variables.' });
    }

    if (req.method === 'GET' && req.query.hfBalance) {
      // Starting balance comes from Vercel env HF_TOPUP_USD + HF_TOPUP_DATE
      // (Higgsfield has no balance endpoint); spend comes from /models/usage.
      if (!higgsfieldConfigured()) return res.status(200).json({ configured: false });
      const topUp = parseFloat(process.env.HF_TOPUP_USD || '');
      const since = process.env.HF_TOPUP_DATE || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      try {
        const u = await usageSince(since);
        return res.status(200).json({ configured: true, since, spentUsd: u.spentUsd, images: u.images,
          balanceUsd: isFinite(topUp) ? Math.max(0, topUp - u.spentUsd) : null });
      } catch (e) {
        return res.status(200).json({ configured: true, error: String(e.message || e) });
      }
    }
    if (req.method === 'GET' && req.query.autoImages) {
      return await handleAutoImages(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'GET') {
      return await handleList(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST' && req.body && req.body.action === 'higgsfield') {
      return await handleFill(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    if (req.method === 'POST') {
      return await handleSwap(req, res, WP_SITE_URL, DOCKET_SHARED_SECRET);
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
