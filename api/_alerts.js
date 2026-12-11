// Instant alerts (Dana) -- one loud email per new Book-A-Call entry, per
// new YouTube comment and per new Sarah Maslowski (Moving to Georgia) video,
// so nothing waits for the 7:35 AM digest.
//
// Called as /api/machine-status?job=alerts by .github/workflows/alerts.yml
// (every 30 minutes, free GitHub Actions; no Claude, no AI tokens). Any other
// plain HTTP scheduler (e.g. cron-job.org every 10-15 min) can call it too.
// Auth: header x-docket-secret must equal ALERTS_SECRET (Vercel env var; same
// value is the GitHub Actions secret ALERTS_SECRET).
//
// READ-ONLY toward YouTube and the form: never replies or contacts anyone.
// It only emails the team inboxes (same Resend setup as the digest).
//
// Remembers what it already alerted on in data/alert-state.json (ids from the
// last 3 days). It only writes that file on the first run or when something
// new was sent, and vercel.json skips deployments for data-only commits. A
// skipped or late run never loses an alert: each run looks back 48 hours and
// sends anything not yet in the state file.

import { loadBookACall, loadYouTube, sendViaResend, esc, fmt, BOOKACALL_FORM_ID, DASHBOARD_URL } from './_digest.js';

const REPO = 'oritandscott/docket-dashboard';
const BRANCH = 'main';
const STATE_PATH = 'data/alert-state.json';
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const KEEP_MS = 72 * 60 * 60 * 1000;
const MAX_PER_RUN = 15; // safety valve against a flood
// Separate sender from the digest (needs a domain verified in Resend), so
// Orit & Scott can make ONLY alerts a loud VIP. Unset = digest's sender.
// Topic watch (Orit & Scott, 2026-12-11): Sarah Maslowski's "Moving to
// Georgia" channel picks great topics. A new long-form video gets its own
// alert so Dana can offer a Phoenix version. Public RSS feed, no API key.
const SARAH_CHANNEL_ID = 'UCXF5moLtqo_Bzv7c4OH_zRQ';

async function loadSarah(win) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${SARAH_CHANNEL_ID}`);
  if (!r.ok) throw new Error(`YouTube feed answered ${r.status}`);
  const xml = await r.text();
  const pick = (e, re) => ((e.match(re) || [])[1] || '').trim();
  const unxml = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const entries = xml.split('<entry>').slice(1).map((e) => ({
    id: pick(e, /<yt:videoId>([^<]+)</),
    title: unxml(pick(e, /<title>([^<]*)</)),
    at: pick(e, /<published>([^<]+)</),
  })).filter((v) => v.id && v.at && new Date(v.at) >= win.start && new Date(v.at) < win.end);
  // Skip Shorts: /shorts/<id> answers 200 for a Short and redirects otherwise.
  const videos = [];
  for (const v of entries) {
    let isShort = false;
    try { isShort = (await fetch(`https://www.youtube.com/shorts/${v.id}`, { method: 'HEAD', redirect: 'manual' })).status === 200; } catch (_) {}
    if (!isShort) videos.push(v);
  }
  return { videos };
}

const send = (email) => sendViaResend({ ...email, from: process.env.ALERTS_FROM || undefined });
// Sarah topic emails are NOT leads, so they come from a different, quiet
// sender (not a VIP): only real leads and comments get the big alarm.
const TOPICS_FROM = process.env.TOPICS_FROM || 'Dana Topic Watch <topics@send.oasisarizonaliving.com>';
const sendQuiet = (email) => sendViaResend({ ...email, from: TOPICS_FROM });

function gh() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

async function readState() {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${STATE_PATH}?ref=${BRANCH}`, { headers: gh() });
  if (r.status === 404) return { sha: null, seen: {}, firstRun: true };
  if (!r.ok) throw new Error(`GitHub answered ${r.status} reading ${STATE_PATH}`);
  const j = await r.json();
  const state = JSON.parse(Buffer.from(j.content, 'base64').toString('utf-8'));
  return { sha: j.sha, seen: state.seen || {}, firstRun: false };
}

async function writeState(seen, sha, note) {
  const body = {
    message: `Alerts: ${note}`,
    content: Buffer.from(JSON.stringify({ seen }, null, 2) + '\n').toString('base64'),
    branch: BRANCH,
    ...(sha ? { sha } : {}),
  };
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${STATE_PATH}`, { method: 'PUT', headers: gh(), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`GitHub answered ${r.status} saving ${STATE_PATH}`);
}

const wrap = (inner) => `<div style="background:#f6f4ef;padding:18px 10px;"><div style="max-width:620px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;font-family:Arial,sans-serif;color:#2b2b2b;">${inner}</div></div>`;
const button = (href, text, color) => `<a href="${esc(href)}" style="display:inline-block;margin:14px 0 4px;padding:14px 22px;background:${color};color:#fff;font:700 17px Arial,sans-serif;text-decoration:none;border-radius:8px;">${esc(text)}</a>`;
const row = (label, value) => `<tr><td style="padding:6px 10px 6px 0;color:#6b7280;font-size:15px;vertical-align:top;white-space:nowrap;">${esc(label)}</td><td style="padding:6px 0;font-size:17px;font-weight:600;">${esc(value)}</td></tr>`;

function bookingEmail(e) {
  const nameField = e.fields.find((f) => /name/i.test(f.label) && f.value);
  const who = nameField ? nameField.value : (e.email || 'Someone');
  const rows = e.fields.filter((f) => f.value).map((f) => row(f.label, f.value)).join('') + (e.email ? row('Email', e.email) : '');
  const when = fmt(new Date(e.at), { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const html = wrap(`
    <div style="background:#ee1c25;color:#fff;padding:26px 22px;text-align:center;">
      <div style="font:900 34px/1.1 Arial,sans-serif;letter-spacing:.02em;">🚨 NEW BOOK-A-CALL 🚨</div>
      <div style="font:700 20px Arial,sans-serif;margin-top:10px;">${esc(who)} wants to talk with you</div>
      <div style="font:15px Arial,sans-serif;margin-top:6px;opacity:.9;">Submitted ${esc(when)} (Arizona time)</div>
    </div>
    <div style="padding:20px 22px;">
      <table style="border-collapse:collapse;width:100%;">${rows}</table>
      <p style="font-size:16px;line-height:1.5;margin:16px 0 0;">Reach out today while they're excited. A quick personal call or text goes a long way.</p>
      ${button(`https://docs.google.com/forms/d/${BOOKACALL_FORM_ID}/edit#responses`, 'Open the Book-A-Call responses', '#ee1c25')}
    </div>`);
  return { subject: `🚨🚨 NEW BOOK-A-CALL: ${who} wants a call 🚨🚨`, html };
}

function commentEmail(c, cm) {
  const watch = `https://www.youtube.com/watch?v=${cm.videoId}&lc=${cm.id}`;
  const when = fmt(new Date(cm.at), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const html = wrap(`
    <div style="background:#101F35;color:#fff;padding:22px;">
      <div style="font:900 26px/1.15 Arial,sans-serif;">💬 New YouTube comment</div>
      <div style="font:600 15px Arial,sans-serif;margin-top:6px;color:#f2c14e;">${esc(c.label)}${cm.videoTitle ? ` · on “${esc(cm.videoTitle)}”` : ''}</div>
    </div>
    <div style="padding:20px 22px;">
      <div style="font:700 17px Arial,sans-serif;">${esc(cm.author)}</div>
      <div style="margin:10px 0;padding:14px 16px;background:#f6f4ef;border-left:5px solid #b8862b;border-radius:6px;font:17px/1.5 Arial,sans-serif;">${esc(cm.text)}</div>
      <div style="color:#6b7280;font-size:13px;">${esc(when)} (Arizona time)</div>
      ${button(`${DASHBOARD_URL}/#${c.anchor}`, 'Reply in the Docket', '#b8862b')}
      <div style="font-size:14px;margin-top:8px;"><a href="${esc(watch)}" style="color:#1257e0;">Open the comment on YouTube</a></div>
    </div>`);
  const short = cm.text.length > 60 ? cm.text.slice(0, 60).trimEnd() + '…' : cm.text;
  return { subject: `💬 New YouTube comment from ${cm.author}: “${short}”`, html };
}

function sarahEmail(v) {
  const url = `https://www.youtube.com/watch?v=${v.id}`;
  const when = fmt(new Date(v.at), { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const html = wrap(`
    <div style="background:#b8862b;color:#fff;padding:24px 22px;text-align:center;">
      <div style="font:900 28px/1.15 Arial,sans-serif;">🎬 New topic from Sarah Maslowski</div>
      <div style="font:15px Arial,sans-serif;margin-top:6px;opacity:.95;">Moving to Georgia · posted ${esc(when)} (Arizona time)</div>
    </div>
    <div style="padding:20px 22px;">
      <div style="font:700 21px/1.3 Arial,sans-serif;">“${esc(v.title)}”</div>
      ${button(url, 'Watch her video', '#ee1c25')}
      <p style="font-size:16px;line-height:1.5;margin:16px 0 0;">Want a Phoenix version? Tell Dana in the DANA thread ("script it for Phoenix") and she'll build the blueprint with Arizona and Greater Phoenix context.</p>
    </div>`);
  return { subject: `New Sarah Maslowski topic: “${v.title}”`, html };
}

const settle = (p) => p.then((v) => ({ ok: true, ...v }), (e) => ({ ok: false, error: e.message || 'unknown error' }));

export async function runAlerts(req, res) {
  // Two ways in: the GitHub Actions button (x-docket-secret = ALERTS_SECRET),
  // or Vercel's own cron in vercel.json (every 15 min; same rule as the
  // digest: Bearer CRON_SECRET if set, else Vercel's cron user-agent).
  // GitHub's 30-minute schedule never fired, so Vercel cron is the timer.
  const secret = process.env.ALERTS_SECRET;
  const viaButton = !!secret && req.headers['x-docket-secret'] === secret;
  const cronSecret = process.env.CRON_SECRET;
  const viaCron = cronSecret
    ? req.headers['authorization'] === `Bearer ${cronSecret}`
    : String(req.headers['user-agent'] || '').startsWith('vercel-cron');
  if (!viaButton && !viaCron) return res.status(401).json({ error: 'Unauthorized' });
  if (viaCron && req.query && req.query.test) return res.status(400).json({ error: 'Test mode is for the button only' });
  res.setHeader('Cache-Control', 'no-store');

  try {
    const now = new Date();
    const win = { start: new Date(now.getTime() - LOOKBACK_MS), end: new Date(now.getTime() + 60 * 1000) };
    // Test mode (&test=1, from the workflow's "Run workflow" test box): sends
    // one sample booking alert and one sample comment alert, marked TEST, so
    // Orit & Scott can set up filters/VIP. Touches no real data or state.
    // &test=sarah sends only the quiet Sarah sample (no loud alerts).
    if (req.query && req.query.test === 'sarah') {
      const sv = sarahEmail({ id: 'test', title: 'TEST: Sample topic from Moving to Georgia', at: now.toISOString() });
      await sendQuiet({ ...sv, subject: `[TEST] ${sv.subject}` });
      return res.status(200).json({ ok: true, test: 'sarah', sent: 1 });
    }
    if (req.query && req.query.test === '1') {
      const at = now.toISOString();
      const b = bookingEmail({ at, email: '', fields: [{ label: 'Name', value: 'TEST Sample Buyer' }, { label: 'Message', value: 'This is a test alert from Dana. No action needed.' }] });
      const c = commentEmail({ label: 'Moving to Phoenix', anchor: 'comments-channel2' }, { id: 'test', videoId: 'test', author: '@TestViewer', text: 'TEST: This is a sample comment so you can set up your alerts.', at, videoTitle: 'Sample video' });
      await send({ ...b, subject: `[TEST] ${b.subject}` });
      await send({ ...c, subject: `[TEST] ${c.subject}` });
      const sv = sarahEmail({ id: 'test', title: 'TEST: Sample topic from Moving to Georgia', at });
      await sendQuiet({ ...sv, subject: `[TEST] ${sv.subject}` });
      return res.status(200).json({ ok: true, test: true, sent: 3 });
    }

    const [book, yt, sarah, st] = await Promise.all([settle(loadBookACall(win)), settle(loadYouTube(win)), settle(loadSarah(win)), readState()]);
    const { seen, firstRun } = st;

    const queue = [];
    if (book.ok) book.entries.forEach((e) => {
      const key = `form:${e.at}`;
      if (!seen[key]) queue.push({ key, at: e.at, booking: true, email: bookingEmail(e) });
    });
    if (yt.ok) yt.channels.filter((c) => c.ok).forEach((c) => c.comments.forEach((cm) => {
      const key = `yt:${cm.id}`;
      if (!seen[key]) queue.push({ key, at: cm.at, booking: false, email: commentEmail(c, cm) });
    }));
    if (sarah.ok) sarah.videos.forEach((v) => {
      const key = `sarah:${v.id}`;
      if (!seen[key]) queue.push({ key, at: v.at, booking: false, quiet: true, email: sarahEmail(v) });
    });
    // Bookings first, then oldest first.
    queue.sort((a, b) => (Number(b.booking) - Number(a.booking)) || (new Date(a.at) - new Date(b.at)));

    let sent = 0, failed = 0;
    for (const item of queue) {
      // First ever run: remember what's already there instead of re-sending
      // two days of items the digest already covered.
      if (firstRun) { seen[item.key] = item.at; continue; }
      if (sent >= MAX_PER_RUN) break;
      try { await (item.quiet ? sendQuiet : send)(item.email); seen[item.key] = item.at; sent += 1; }
      catch (_) { failed += 1; }
    }

    const cutoff = now.getTime() - KEEP_MS;
    Object.keys(seen).forEach((k) => { if (new Date(seen[k]).getTime() < cutoff) delete seen[k]; });
    if (firstRun || sent > 0) await writeState(seen, st.sha, firstRun ? 'first run baseline' : `${sent} sent`);

    return res.status(200).json({
      ok: true, firstRun, sent, failed, waiting: firstRun ? 0 : queue.length - sent,
      bookACall: book.ok ? 'ok' : book.error,
      sarah: sarah.ok ? 'ok' : sarah.error,
      youtube: yt.ok ? yt.channels.map((c) => `${c.label}: ${c.ok ? 'ok' : c.error}`).join('; ') : yt.error,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
