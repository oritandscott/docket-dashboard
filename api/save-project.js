// Backs two things on the dashboard, merged into one function to stay under
// Vercel Hobby's 12-serverless-function cap:
//
// 1. The "Master Project List" panel -- Orit/Scott's running list of every
//    automation, idea, and to-do for this dashboard, plus which machine each
//    one runs on (Oasis Mini / MacBook Pro / cloud) and any redundancy notes.
//    Upserts/deletes one entry in data/projects.json. Body: { resource:
//    'project', id?, title, notes?, kind ('automation'|'idea'), status
//    ('idea'|'planned'|'in-progress'|'running'|'blocked'|'needs-check'|'done'),
//    machine ('mini'|'macbook'|'cloud'|'unassigned'), redundancyNote?,
//    waitingOn? }.
//
// 2. The Thursday Weekender panel's "This weekend's open house" field --
//    a single record (not a list), full-replace. Body: { resource:
//    'openhouse', address?, date?, time?, notes? }.
//
// 3. The Prospecting panel's shared call list (data/prospects.json) --
//    people for Scott to call: manual adds, open house sign-ins (pasted in
//    bulk), and past clients picked from the anniversary suggestions.
//    Body: { resource: 'prospect', id?, name, phone?, email?, source
//    ('manual'|'openhouse'|'pastclient'), reason?, notes?, status
//    ('to-call'|'follow-up'|'done'), sourceId?, logCall? } -- or
//    { resource: 'prospect', bulk: [ {name, phone?, email?, ...}, ... ] } to
//    add many at once (skips anyone already on the list by email/phone/name).
//    DELETE { resource: 'prospect', id } removes one.
//
// 4. The Prospecting panel's Hot List (data/hotlist.json) -- the handful of
//    people closest to buying or selling right now. Body: { resource:
//    'hotlist', id?, name, phone?, email?, type ('buyer'|'seller'|'both'),
//    source (see HOT_SOURCES), tier ('hot'|'medium'|'long'), notes?,
//    commandUrl?, logCall? }. Three lists share this file, told apart by
//    tier: the Hot List, Watchlist Medium Term and Watchlist Long Term.
//    Priority order within a list is the order of the array; changing a
//    contact's tier moves them to the bottom of the new list. Reorder with
//    { resource: 'hotlist', reorder: { tier, ids: [...] } }.
//    DELETE { resource: 'hotlist', id } removes one.
//
// 5. The "Notes for Claude" inbox, shared by the Prospecting notes box and
//    the Linear Escrow Tracker's command box (topic: 'tracker'). Originally
//    the Prospecting panel's "Notes for Claude" inbox
//    (data/prospecting-inbox.json) -- typed or dictated notes about who
//    should be added to the lists, for Claude to read and act on in a
//    session. Body: { resource: 'inbox', text } adds one; { resource:
//    'inbox', id, status ('new'|'done') } updates one; DELETE { id } removes.
//
// Same storage pattern as save-anniversary.js / save-video-link.js -- this
// app has no database, the JSON file in the repo IS the store, and a commit
// here triggers a normal Vercel redeploy. Browser-callable, no shared secret
// required (this dashboard has no login) -- the GITHUB_TOKEN that actually
// authorizes the write stays server-side.

const REPO = 'oritandscott/docket-dashboard';
const BRANCH = 'main';

const FILES = {
  project: 'data/projects.json',
  openhouse: 'data/open-house.json',
  prospect: 'data/prospects.json',
  hotlist: 'data/hotlist.json',
  inbox: 'data/prospecting-inbox.json',
  // Navigator App panel: ids of CLOSED Navigators Orit & Scott dismissed
  // from the panel (the Navigator itself is never deleted).
  navdismiss: 'data/nav-dismissed.json',
  // Events panel RSVPs, edited by hand on the dashboard (see handleEvents).
  events: 'data/events.json',
  // Emily's Google review tracker: { resource: 'reviews', id, status, note? }
  reviews: 'data/reviews.json',
  // Linear Escrow Tracker's ON DECK list: { resource: 'ondeck', id, level?
  // ('hot'|'warm'|'cool'), followUp? ('YYYY-MM-DD', or '' to clear) }.
  ondeck: 'data/on-deck.json',
};

// Events panel: add or edit one guest's RSVP by hand -- how they answered
// (text, email, call...), what they said, how many are coming. Body:
// { resource: 'events', eventId, guest: { id?, name, status, source, says,
// note, count, phone, email, replied, pie? } }; DELETE { resource: 'events', eventId, guestId }.
// Hand edits are flagged pageSync so the inbox routine copies them onto the
// RSVP page the Oasis Mini keeps up to date (and doesn't overwrite them).
const EV_STATUS = ['yes', 'maybe', 'no', 'unsub'];
function guestSlug(name) {
  return String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'guest';
}
async function handleEvents(req, res, ghHeaders) {
  const { parsed, contentsUrl, sha } = await readJsonFile(ghHeaders, FILES.events);
  const body = req.body || {};
  const ev = (parsed.events || []).find((e) => e.id === body.eventId);
  if (!ev) return res.status(404).json({ error: 'No event with that id.' });
  ev.guests = Array.isArray(ev.guests) ? ev.guests : [];
  const now = new Date().toISOString();
  if (req.method === 'DELETE') {
    const g = ev.guests.find((x) => x.id === body.guestId);
    if (!g) return res.status(404).json({ error: 'No guest with that id.' });
    ev.guests = ev.guests.filter((x) => x !== g);
    ev.removed = [...(ev.removed || []).filter((x) => x !== g.id), g.id];
    await writeJsonFile(ghHeaders, contentsUrl, sha, parsed, `Events: remove ${g.name}`);
    return res.status(200).json({ ok: true, event: ev });
  }
  const b = body.guest || {};
  const name = str(b.name, 120);
  if (!name) return res.status(400).json({ error: 'Name cannot be blank.' });
  const status = EV_STATUS.includes(b.status) ? b.status : 'maybe';
  const n = b.count === '' || b.count == null ? null : Number(b.count);
  let g = b.id ? ev.guests.find((x) => x.id === b.id) : null;
  const isNew = !g;
  if (isNew) {
    let id = guestSlug(name.split(/\s*&\s*/)[0]);
    while (ev.guests.some((x) => x.id === id)) id += '-2';
    g = { id, date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Phoenix' }) };
    ev.guests.push(g);
    ev.removed = (ev.removed || []).filter((x) => x !== id);
  }
  Object.assign(g, {
    name,
    status,
    source: str(b.source, 40) || g.source || 'Text',
    says: str(b.says, 1000),
    note: str(b.note, 300),
    count: Number.isFinite(n) && n >= 0 ? n : null,
    phone: str(b.phone, 40),
    email: str(b.email, 120),
    replied: !!b.replied,
    ...(b.pie !== undefined ? { pie: ['Pumpkin', 'Apple'].includes(b.pie) ? b.pie : null } : {}),
    editedAt: now,
    pageSync: true,
  });
  await writeJsonFile(ghHeaders, contentsUrl, sha, parsed, `Events: ${isNew ? 'add' : 'update'} ${name} (${status})`);
  return res.status(200).json({ ok: true, event: ev, guest: g });
}

async function handleInbox(req, res, ghHeaders) {
  const { parsed, contentsUrl, sha } = await readJsonFile(ghHeaders, FILES.inbox);
  const current = Array.isArray(parsed) ? parsed : [];
  const body = req.body || {};
  const now = new Date().toISOString();
  if (req.method === 'DELETE' || body.id) {
    const idx = current.findIndex(n => n.id === body.id);
    if (idx === -1) return res.status(404).json({ error: 'Note not found.' });
    if (req.method === 'DELETE') {
      current.splice(idx, 1);
      await writeJsonFile(ghHeaders, contentsUrl, sha, current, 'Prospecting inbox: remove note');
      return res.status(200).json({ ok: true });
    }
    // A reply from Orit & Scott on an existing note: add it to the note's
    // conversation and send it back to Claude (status 'new').
    if (body.message !== undefined) {
      const text = str(body.message, 4000);
      if (!text) return res.status(400).json({ error: 'The reply is empty.' });
      const n = current[idx];
      const thread = Array.isArray(n.thread) ? n.thread.slice() : [];
      // Keep Claude's latest answer in the conversation before the new reply.
      if (n.reply && !thread.some(m => m.from === 'claude' && m.text === n.reply)) {
        thread.push({ from: 'claude', text: n.reply, at: n.updatedAt || now });
      }
      thread.push({ from: 'you', text, at: now });
      current[idx] = Object.assign({}, n, { thread, status: 'new', updatedAt: now });
      await writeJsonFile(ghHeaders, contentsUrl, sha, current, 'Prospecting inbox: reply to Claude');
      return res.status(200).json({ ok: true, record: current[idx] });
    }
    if (!['new', 'done'].includes(body.status)) return res.status(400).json({ error: "status must be 'new' or 'done'." });
    current[idx] = Object.assign({}, current[idx], { status: body.status, updatedAt: now });
    await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Prospecting inbox: mark ${body.status}`);
    return res.status(200).json({ ok: true, record: current[idx] });
  }
  const text = str(body.text, 8000);
  if (!text) return res.status(400).json({ error: 'The note is empty.' });
  const record = {
    id: 'note-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    text,
    // 'tracker' = a Linear Escrow Tracker command (update Navigator + the
    // Google Sheet); anything else is a Prospecting note.
    topic: body.topic === 'tracker' ? 'tracker' : 'prospecting',
    dictated: !!body.dictated,
    status: 'new',
    createdAt: now,
    updatedAt: now,
  };
  current.unshift(record);
  await writeJsonFile(ghHeaders, contentsUrl, sha, current, record.topic === 'tracker' ? 'Tracker command: new' : 'Prospecting inbox: new note');
  return res.status(200).json({ ok: true, record });
}

const HOT_TYPES = ['buyer', 'seller', 'both'];
const HOT_TIERS = ['hot', 'medium', 'long'];
const TEXT_CHANNELS = ['voice', 'imessage', 'whatsapp'];
const HOT_SOURCES = ['referral', 'pastclient', 'youtube', 'online', 'openhouse', 'sphere', 'other'];

async function handleHotlist(req, res, ghHeaders) {
  const { parsed, contentsUrl, sha } = await readJsonFile(ghHeaders, FILES.hotlist);
  const current = Array.isArray(parsed) ? parsed : [];
  const body = req.body || {};
  const now = new Date().toISOString();

  if (req.method === 'DELETE') {
    if (!body.id) return res.status(400).json({ error: 'Missing required field: id.' });
    const idx = current.findIndex(p => p.id === body.id);
    if (idx === -1) return res.status(404).json({ error: 'Not on the Hot List.' });
    const [removed] = current.splice(idx, 1);
    await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Hot List: remove ${removed.name}`);
    return res.status(200).json({ ok: true });
  }

  if (body.reorder) {
    const tier = body.reorder.tier;
    const ids = Array.isArray(body.reorder.ids) ? body.reorder.ids : null;
    if (!HOT_TIERS.includes(tier) || !ids) return res.status(400).json({ error: 'reorder needs a tier and an ids array.' });
    const inTier = current.filter(p => (p.tier || 'hot') === tier);
    const byId = new Map(inTier.map(p => [p.id, p]));
    const ordered = ids.map(id => byId.get(id)).filter(Boolean);
    inTier.forEach(p => { if (!ids.includes(p.id)) ordered.push(p); });
    const rest = current.filter(p => (p.tier || 'hot') !== tier);
    const updated = rest.concat(ordered);
    await writeJsonFile(ghHeaders, contentsUrl, sha, updated, `Prospecting: reorder ${tier} list`);
    return res.status(200).json({ ok: true, records: updated });
  }

  const idx = body.id ? current.findIndex(p => p.id === body.id) : -1;
  if (body.id && idx === -1) return res.status(404).json({ error: 'Not on the Hot List.' });
  const existing = idx !== -1 ? current[idx] : null;
  if (!existing && current.some(p => prospectKey(p) === prospectKey(body))) {
    return res.status(409).json({ error: `${str(body.name)} is already on one of your prospecting lists.` });
  }
  const pick = (k, max) => (body[k] !== undefined ? str(body[k], max) : existing ? existing[k] || '' : '');
  const commandUrl = pick('commandUrl', 500);
  if (commandUrl && !/^https:\/\//i.test(commandUrl)) {
    return res.status(400).json({ error: 'The Command link must start with https://' });
  }
  const record = {
    id: existing ? existing.id : 'hot-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name: pick('name', 120),
    phone: pick('phone', 40),
    email: pick('email', 160),
    type: HOT_TYPES.includes(body.type) ? body.type : existing ? existing.type : 'buyer',
    source: HOT_SOURCES.includes(body.source) ? body.source : existing ? existing.source : 'other',
    tier: HOT_TIERS.includes(body.tier) ? body.tier : existing ? existing.tier || 'hot' : 'hot',
    notes: pick('notes', 8000),
    // Which app this contact is usually messaged on (the Message button follows it).
    textChannel: TEXT_CHANNELS.includes(body.textChannel) ? body.textChannel : existing && TEXT_CHANNELS.includes(existing.textChannel) ? existing.textChannel : 'voice',
    // true = a phone/email Orit & Scott looked up themselves rather than one
    // the person gave them (pink on the sign-in sheet); shown in bright pink.
    phoneFound: typeof body.phoneFound === 'boolean' ? body.phoneFound : existing ? !!existing.phoneFound : false,
    emailFound: typeof body.emailFound === 'boolean' ? body.emailFound : existing ? !!existing.emailFound : false,
    commandUrl,
    // Call notes already copied into the Command contact by the Oasis Mini
    // (api/_cmdnotes.js). Records from before this existed start with their
    // current notes counted as copied, so only new notes go to Command.
    cmdNotesSynced: existing ? (existing.cmdNotesSynced !== undefined ? existing.cmdNotesSynced : existing.notes || '') : '',
    cmdNotesAt: existing ? existing.cmdNotesAt || null : null,
    cmdNotesResult: existing ? existing.cmdNotesResult || '' : '',
    callCount: (existing ? existing.callCount || 0 : 0) + (body.logCall ? 1 : 0),
    lastCalledAt: body.logCall ? now : existing ? existing.lastCalledAt || null : null,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
  if (!record.name) return res.status(400).json({ error: 'Name cannot be blank.' });
  if (existing && (existing.tier || 'hot') !== record.tier) {
    // Moved to another list: goes to the bottom of that list.
    current.splice(idx, 1);
    current.push(record);
  } else if (existing) {
    current[idx] = record;
  } else {
    current.push(record);
  }
  await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Prospecting: ${existing ? 'update' : 'add'} ${record.name} (${record.tier})`);
  return res.status(200).json({ ok: true, record });
}

const PROSPECT_SOURCES = ['manual', 'openhouse', 'pastclient'];
// 'dismissed' = a past-client suggestion Orit & Scott chose not to call this
// year; hidden from the call list, and keeps the suggestion from coming back.
const PROSPECT_STATUSES = ['to-call', 'follow-up', 'done', 'dismissed'];

function str(v, max = 500) {
  return (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
}

function prospectKey(p) {
  const email = str(p.email).toLowerCase();
  if (email) return 'e:' + email;
  const phone = str(p.phone).replace(/\D/g, '');
  if (phone.length >= 7) return 'p:' + phone.slice(-10);
  return 'n:' + str(p.name).toLowerCase();
}

function buildProspect(input, existing, now) {
  const src = PROSPECT_SOURCES.includes(input.source) ? input.source : (existing ? existing.source : 'manual');
  const status = PROSPECT_STATUSES.includes(input.status) ? input.status : (existing && existing.status !== 'dismissed' ? existing.status : 'to-call');
  const pick = (k, max) => (input[k] !== undefined ? str(input[k], max) : existing ? existing[k] || '' : '');
  const record = {
    id: existing ? existing.id : 'pros-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name: pick('name', 120),
    phone: pick('phone', 40),
    email: pick('email', 160),
    source: src,
    reason: pick('reason', 300),
    notes: pick('notes', 2000),
    sourceId: pick('sourceId', 120),
    textChannel: TEXT_CHANNELS.includes(input.textChannel) ? input.textChannel : existing && TEXT_CHANNELS.includes(existing.textChannel) ? existing.textChannel : 'voice',
    status,
    callCount: existing ? existing.callCount || 0 : 0,
    lastCalledAt: existing ? existing.lastCalledAt || null : null,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
  if (input.logCall) {
    record.callCount += 1;
    record.lastCalledAt = now;
  }
  return record;
}

async function handleProspect(req, res, ghHeaders) {
  const { parsed, contentsUrl, sha } = await readJsonFile(ghHeaders, FILES.prospect);
  const current = Array.isArray(parsed) ? parsed : [];
  const body = req.body || {};
  const now = new Date().toISOString();

  if (req.method === 'DELETE') {
    if (!body.id) return res.status(400).json({ error: 'Missing required field: id.' });
    const idx = current.findIndex(p => p.id === body.id);
    if (idx === -1) return res.status(404).json({ error: 'Prospect not found.' });
    const [removed] = current.splice(idx, 1);
    await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Remove prospect: ${removed.name}`);
    return res.status(200).json({ ok: true });
  }

  if (body.reorder && Array.isArray(body.reorder.ids)) {
    const ids = body.reorder.ids;
    const byId = new Map(current.map(p => [p.id, p]));
    const ordered = ids.map(id => byId.get(id)).filter(Boolean);
    current.forEach(p => { if (!ids.includes(p.id)) ordered.push(p); });
    await writeJsonFile(ghHeaders, contentsUrl, sha, ordered, 'Call list: reorder');
    return res.status(200).json({ ok: true });
  }

  if (Array.isArray(body.bulk)) {
    const seen = new Set(current.map(prospectKey));
    const added = [];
    let skipped = 0;
    body.bulk.slice(0, 200).forEach((item) => {
      if (!item || !str(item.name)) { skipped++; return; }
      const key = prospectKey(item);
      if (seen.has(key)) { skipped++; return; }
      seen.add(key);
      const rec = buildProspect(item, null, now);
      current.push(rec);
      added.push(rec);
    });
    if (added.length) {
      await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Add ${added.length} prospect${added.length === 1 ? '' : 's'}`);
    }
    return res.status(200).json({ ok: true, added, skipped });
  }

  if (!str(body.name) && !body.id) {
    return res.status(400).json({ error: 'Missing required field: name.' });
  }
  let idx = body.id ? current.findIndex(p => p.id === body.id) : -1;
  if (body.id && idx === -1) return res.status(404).json({ error: 'Prospect not found.' });
  // A suggestion dismissed in an earlier year can be added (or dismissed) again.
  if (idx === -1) idx = current.findIndex(p => p.status === 'dismissed' && prospectKey(p) === prospectKey(body));
  const existing = idx !== -1 ? current[idx] : null;
  if (!existing && current.some(p => prospectKey(p) === prospectKey(body))) {
    return res.status(409).json({ error: `${str(body.name)} is already on the call list.` });
  }
  const record = buildProspect(body, existing, now);
  if (!record.name) return res.status(400).json({ error: 'Name cannot be blank.' });
  if (existing) current[idx] = record; else current.push(record);
  const verb = !existing ? 'Add' : body.logCall ? 'Log call:' : 'Update';
  await writeJsonFile(ghHeaders, contentsUrl, sha, current, `${verb} prospect ${record.name}`);
  return res.status(200).json({ ok: true, record });
}

// ON DECK (possible clients): Orit & Scott move a row between Hot / Warm /
// Cool and set or clear a follow-up date. Due follow-ups show in the
// morning digest's "Team needs you" (api/_digest.js).
const OD_LEVELS = ['hot', 'warm', 'cool'];
async function handleOnDeck(req, res, ghHeaders) {
  const { parsed, contentsUrl, sha } = await readJsonFile(ghHeaders, FILES.ondeck);
  const list = Array.isArray(parsed) ? parsed : [];
  const body = req.body || {};
  const row = list.find((r) => r.id === body.id);
  if (!row) return res.status(404).json({ error: 'Not on the On Deck list.' });
  const changes = [];
  if (body.level !== undefined) {
    if (!OD_LEVELS.includes(body.level)) return res.status(400).json({ error: "level must be 'hot', 'warm' or 'cool'." });
    row.level = body.level;
    changes.push(body.level);
  }
  if (body.followUp !== undefined) {
    const f = String(body.followUp || '');
    if (f && !/^\d{4}-\d{2}-\d{2}$/.test(f)) return res.status(400).json({ error: 'followUp must be a date (YYYY-MM-DD) or empty.' });
    row.followUp = f;
    changes.push(f ? `follow up ${f}` : 'follow-up done');
  }
  if (!changes.length) return res.status(400).json({ error: 'Nothing to change.' });
  await writeJsonFile(ghHeaders, contentsUrl, sha, list, `On Deck: ${row.names} -> ${changes.join(', ')}`);
  return res.status(200).json({ ok: true, record: row });
}

function uid() {
  return 'proj-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

async function readJsonFile(ghHeaders, filePath) {
  const contentsUrl = `https://api.github.com/repos/${REPO}/contents/${filePath}`;
  const getRes = await fetch(`${contentsUrl}?ref=${BRANCH}`, { headers: ghHeaders });
  if (!getRes.ok) {
    const errText = await getRes.text();
    throw new Error(`Could not read ${filePath} from GitHub: ${errText}`);
  }
  const getData = await getRes.json();
  const parsed = JSON.parse(Buffer.from(getData.content, 'base64').toString('utf-8'));
  return { parsed, sha: getData.sha, contentsUrl };
}

async function writeJsonFile(ghHeaders, contentsUrl, sha, value, commitMessage) {
  const updatedContent = Buffer.from(JSON.stringify(value, null, 2) + '\n').toString('base64');
  const putRes = await fetch(contentsUrl, {
    method: 'PUT',
    headers: { ...ghHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: commitMessage, content: updatedContent, sha, branch: BRANCH }),
  });
  if (!putRes.ok) {
    const errText = await putRes.text();
    throw new Error(`Could not write to GitHub: ${errText}`);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
    if (!GITHUB_TOKEN) {
      return res.status(500).json({ error: 'Missing required environment variable: GITHUB_TOKEN.' });
    }
    const ghHeaders = {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    const resource = (req.body || {}).resource;
    if (!FILES[resource]) {
      return res.status(400).json({ error: "resource must be 'project', 'openhouse', 'prospect', 'hotlist', 'inbox', 'navdismiss', 'events', 'reviews' or 'ondeck'." });
    }
    const filePath = FILES[resource];

    if (resource === 'prospect') {
      return await handleProspect(req, res, ghHeaders);
    }
    if (resource === 'hotlist') {
      return await handleHotlist(req, res, ghHeaders);
    }
    if (resource === 'inbox') {
      return await handleInbox(req, res, ghHeaders);
    }
    if (resource === 'events') {
      return await handleEvents(req, res, ghHeaders);
    }
    if (resource === 'ondeck') {
      return await handleOnDeck(req, res, ghHeaders);
    }
    if (resource === 'reviews') {
      const { id, status, note, add } = req.body || {};
      const ok = ['to-ask', 'asked', 'followed-up', 'reviewed', 'skip'];
      if (add && add.name) {
        const { parsed, sha, contentsUrl } = await readJsonFile(ghHeaders, filePath);
        parsed.clients = parsed.clients || [];
        const name = str(add.name, 120);
        const newId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) + '-' + Date.now().toString(36).slice(-4);
        const c = { id: newId, name, greeting: str(add.greeting || '', 80), note: str(add.note || '', 300),
          promised: !!add.promised, priority: add.promised ? 1 : 2, status: 'to-ask', updatedAt: new Date().toISOString().slice(0, 10) };
        parsed.clients.push(c);
        await writeJsonFile(ghHeaders, contentsUrl, sha, parsed, 'Reviews: add a client');
        return res.status(200).json({ ok: true, client: c });
      }
      if (!id || !ok.includes(status)) return res.status(400).json({ error: 'id and a valid status are required.' });
      const { parsed, sha, contentsUrl } = await readJsonFile(ghHeaders, filePath);
      const c = (parsed.clients || []).find((x) => x.id === id);
      if (!c) return res.status(404).json({ error: 'No such client in the review tracker.' });
      c.status = status;
      c.updatedAt = new Date().toISOString().slice(0, 10);
      if (status === 'asked' && !c.askedAt) c.askedAt = c.updatedAt;
      if (typeof note === 'string') c.note = note.slice(0, 300);
      await writeJsonFile(ghHeaders, contentsUrl, sha, parsed, `Reviews: status -> ${status}`);
      return res.status(200).json({ ok: true, client: c });
    }
    if (resource === 'navdismiss') {
      const id = str((req.body || {}).id, 80);
      if (!id) return res.status(400).json({ error: 'Missing required field: id.' });
      const url = `https://api.github.com/repos/${REPO}/contents/${FILES.navdismiss}`;
      const got = await fetch(`${url}?ref=${BRANCH}`, { headers: ghHeaders });
      let list = [];
      let sha;
      if (got.ok) {
        const d = await got.json();
        sha = d.sha;
        list = JSON.parse(Buffer.from(d.content, 'base64').toString('utf-8'));
      } else if (got.status !== 404) {
        return res.status(502).json({ error: 'Could not read the dismissed list from GitHub' });
      }
      const undo = (req.body || {}).dismissed === false;
      list = list.filter((x) => x !== id);
      if (!undo) list.push(id);
      const put = await fetch(url, {
        method: 'PUT',
        headers: { ...ghHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: `Navigator panel: ${undo ? 'restore' : 'dismiss'} ${id}`, branch: BRANCH, ...(sha ? { sha } : {}), content: Buffer.from(JSON.stringify(list, null, 2) + '\n').toString('base64') }),
      });
      if (!put.ok) return res.status(502).json({ error: 'Could not save to GitHub' });
      return res.status(200).json({ ok: true, dismissed: list });
    }

    if (resource === 'openhouse') {
      if (req.method === 'DELETE') {
        return res.status(400).json({ error: 'openhouse does not support delete -- save an empty record instead.' });
      }
      const { address, date, time, notes } = req.body || {};
      const { contentsUrl, sha } = await readJsonFile(ghHeaders, filePath);
      const record = {
        address: address || '',
        date: date || '',
        time: time || '',
        notes: notes || '',
        updatedAt: new Date().toISOString(),
      };
      await writeJsonFile(ghHeaders, contentsUrl, sha, record, 'Update this weekend\'s open house');
      return res.status(200).json({ ok: true, record });
    }

    // resource === 'project'
    const { parsed: current, contentsUrl, sha } = await readJsonFile(ghHeaders, filePath);

    if (req.method === 'DELETE') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ error: 'Missing required field: id.' });
      const idx = current.findIndex(p => p.id === id);
      if (idx === -1) return res.status(404).json({ error: 'Project not found.' });
      const [removed] = current.splice(idx, 1);
      await writeJsonFile(ghHeaders, contentsUrl, sha, current, `Remove project: ${removed.title}`);
      return res.status(200).json({ ok: true });
    }

    const { id, title, notes, kind, status, machine, redundancyNote, waitingOn } = req.body || {};
    if (!title) {
      return res.status(400).json({ error: 'Missing required field: title.' });
    }
    const allowedKinds = ['automation', 'idea'];
    const allowedStatuses = ['idea', 'planned', 'in-progress', 'running', 'blocked', 'needs-check', 'done'];
    const allowedMachines = ['mini', 'macbook', 'cloud', 'unassigned'];
    const now = new Date().toISOString();

    const existingIndex = id ? current.findIndex(p => p.id === id) : -1;
    const existing = existingIndex !== -1 ? current[existingIndex] : null;

    const record = {
      id: id || uid(),
      title,
      notes: notes || '',
      kind: allowedKinds.includes(kind) ? kind : (existing ? existing.kind : 'idea'),
      status: allowedStatuses.includes(status) ? status : (existing ? existing.status : 'idea'),
      machine: allowedMachines.includes(machine) ? machine : (existing ? existing.machine : 'unassigned'),
      redundancyNote: redundancyNote !== undefined ? redundancyNote : (existing ? existing.redundancyNote : ''),
      waitingOn: waitingOn !== undefined ? waitingOn : (existing ? existing.waitingOn : ''),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };

    let commitMessage;
    if (existingIndex === -1) {
      current.push(record);
      commitMessage = `Add project: ${title}`;
    } else {
      current[existingIndex] = record;
      commitMessage = `Update project: ${title}`;
    }

    await writeJsonFile(ghHeaders, contentsUrl, sha, current, commitMessage);
    return res.status(200).json({ ok: true, record });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
