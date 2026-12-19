import { higgsfieldConfigured } from './_higgsfield.js';
import { popularSearches, searchesForPrompt } from './_trends.js';
// Runs once a week (Tuesdays, 7 AM Phoenix -- see vercel.json). Sara's job on the Oasis HQ team. Researches a trending real
// estate topic, drafts a post in The Oasis Team's voice, and saves it to
// WordPress as a DRAFT for human review. Nothing is ever published
// automatically.

export const config = { maxDuration: 300 };

// Backstop against the model occasionally slipping HTML entity codes into
// text fields (most often the title) despite being told not to. Decodes the
// common named entities plus any numeric/hex entity, so real punctuation
// characters make it into WordPress no matter what the model outputs.
function decodeHtmlEntities(str) {
  if (!str) return str;
  const named = {
    '&#8217;': '\u2019', '&rsquo;': '\u2019',
    '&#8216;': '\u2018', '&lsquo;': '\u2018',
    '&#8220;': '\u201C', '&ldquo;': '\u201C',
    '&#8221;': '\u201D', '&rdquo;': '\u201D',
    '&#8211;': '\u2013', '&ndash;': '\u2013',
    '&#8212;': '\u2014', '&mdash;': '\u2014',
    '&nbsp;': ' ',
    '&quot;': '"',
    '&#39;': "'", '&apos;': "'",
    '&amp;': '&',
  };
  let out = str;
  for (const [entity, char] of Object.entries(named)) {
    out = out.split(entity).join(char);
  }
  // Any remaining numeric entities, e.g. &#8230; or &#x2026;
  out = out.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
  return out;
}

// Searches Unsplash for a single photo matching the given query, sized to
// the requested width. Returns null (never throws) on any failure -- a
// missed search just means that slot keeps its placehold.co placeholder
// instead of breaking the whole post.
async function unsplashSearch(query, accessKey, width) {
  try {
    const res = await fetch(
      `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=1&orientation=landscape`,
      { headers: { Authorization: `Client-ID ${accessKey}` } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const photo = data.results && data.results[0];
    if (!photo) return null;
    return {
      url: `${photo.urls.raw}&w=${width}&q=80&fm=jpg&fit=crop`,
      photographerName: photo.user.name,
      photographerLink: `${photo.user.links.html}?utm_source=oasis_docket_dashboard&utm_medium=referral`,
      downloadLocation: photo.links.download_location,
    };
  } catch (e) {
    return null;
  }
}

// Unsplash requires pinging this endpoint whenever a photo is actually
// used, so photographers get credited for the usage. Non-fatal if it fails.
async function triggerUnsplashDownload(downloadLocation, accessKey) {
  try {
    await fetch(downloadLocation, { headers: { Authorization: `Client-ID ${accessKey}` } });
  } catch (e) {
    // ignore -- not worth failing the post over a tracking ping
  }
}

// Replaces every placehold.co placeholder image in body_html with a real,
// relevant Unsplash photo, using the same short description text the model
// already writes into each placeholder's `text=` param as the search query.
// Falls back to leaving individual placeholders untouched if a search comes
// up empty or Unsplash isn't reachable -- this never blocks post creation.
async function fillInRealImages(bodyHtml, accessKey) {
  if (!accessKey) return bodyHtml;

  const imgRegex = /<img src="https:\/\/placehold\.co\/(\d+)x(\d+)\/[^"]*\?text=([^"]+)" alt="Placeholder - click to replace with a real image" class="([^"]*)"\s*\/?>/g;
  const matches = [...bodyHtml.matchAll(imgRegex)];
  if (matches.length === 0) return bodyHtml;

  let result = bodyHtml;
  const credits = [];

  for (const match of matches) {
    const [fullTag, width, , encodedText, className] = match;
    const query = decodeURIComponent(encodedText.replace(/\+/g, ' '));
    const photo = await unsplashSearch(query, accessKey, Number(width));
    if (!photo) continue;

    let newTag = `<img src="${photo.url}" alt="${query}" class="${className}" />`;
    if (className.includes('docket-hero-img')) {
      newTag += `<figcaption style="font-size:.72rem;color:#999;margin-top:.3rem;">Photo by <a href="${photo.photographerLink}" target="_blank" rel="noopener">${photo.photographerName}</a> on <a href="https://unsplash.com/?utm_source=oasis_docket_dashboard&utm_medium=referral" target="_blank" rel="noopener">Unsplash</a></figcaption>`;
    }
    result = result.replace(fullTag, newTag);
    credits.push({ name: photo.photographerName, link: photo.photographerLink });
    await triggerUnsplashDownload(photo.downloadLocation, accessKey);
  }

  if (credits.length > 0) {
    const uniqueCredits = [...new Map(credits.map((c) => [c.name, c])).values()];
    const creditLine = uniqueCredits.map((c) => `<a href="${c.link}" target="_blank" rel="noopener">${c.name}</a>`).join(', ');
    result += `\n<p style="font-size:.75rem;color:#999;margin-top:2rem;">Photos: ${creditLine} on <a href="https://unsplash.com/?utm_source=oasis_docket_dashboard&utm_medium=referral" target="_blank" rel="noopener">Unsplash</a></p>`;
  }

  return result;
}

export default async function handler(req, res) {
  // If Vercel's CRON_SECRET is set, only Vercel's own scheduler (or someone
  // with the secret) can trigger this.
  if (process.env.CRON_SECRET) {
    const authHeader = req.headers['authorization'];
    if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  try {
    const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    const WP_SITE_URL = process.env.WP_SITE_URL; // e.g. https://oasisarizonaliving.com
    const DOCKET_SHARED_SECRET = process.env.DOCKET_SHARED_SECRET;

    if (!ANTHROPIC_API_KEY || !WP_SITE_URL || !DOCKET_SHARED_SECRET) {
      return res.status(500).json({ error: 'Missing one or more required environment variables.' });
    }

    const refresh = (req.body && req.body.refresh && req.body.refresh.title) ? req.body.refresh : null;
    const requestedTopic = refresh
      ? `A fresh, updated version of an earlier unpublished draft titled "${String(refresh.title).slice(0, 200)}" (summary: ${String(refresh.excerpt || '').slice(0, 400)}). Keep its core subject, but update every fact and number with today's data, sharpen it for today's Google searches about it, and write it new -- do not reuse old wording`
      : (req.body && typeof req.body.topic === 'string') ? req.body.topic.trim() : '';

    // Everything already published on the blog (public WordPress API): so
    // Sara never repeats a published topic and can link to related posts.
    let published = [];
    try {
      const pr = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/wp/v2/posts?per_page=60&status=publish&_fields=title,link,date`);
      if (pr.ok) published = (await pr.json()).map((p) => ({ title: decodeHtmlEntities((p.title && p.title.rendered) || ''), link: p.link })).filter((p) => p.title && p.link);
    } catch (e) { /* proceed without */ }
    const publishedInstruction = published.length
      ? `\n\nAlready PUBLISHED on the blog (never write a near-duplicate of these; where one is genuinely related, link to it once with a natural anchor text -- this internal linking helps Google):\n${published.map((p) => `- ${p.title} | ${p.link}`).join('\n')}`
      : '';

    // Topic choice is driven by search demand: what people across the US are
    // typing into Google right now (Google autocomplete, most-searched first),
    // weighted toward relocation to Phoenix / Arizona -- the team's niche.
    let searchList = '';
    if (!requestedTopic) {
      try { searchList = searchesForPrompt(await popularSearches()); } catch (e) { searchList = ''; }
    }
    const focusInstruction = requestedTopic
      ? `The user requested this specific topic -- write about it directly. Where it naturally fits, tie it back to what it means for Phoenix-area buyers, sellers and people moving here, but don't force a local angle if the topic doesn't call for one.`
      : `THE GOAL of every post: bring Orit & Scott NEW CLIENTS -- people who discover them through Google and want to work with them. Choose the search phrase with the best mix of (1) search demand and (2) client intent: searchers who are likely to buy, sell or move to the Phoenix area soon. Rank intent highest for: people planning a move to Phoenix / Arizona (their niche), buyers and sellers in the Phoenix metro, and people comparing Phoenix-area cities or suburbs. A broad national real estate search is only worth choosing when its demand is clearly bigger AND the post can turn it into a Phoenix-area reason to contact Orit & Scott. Avoid topics that draw readers who will never hire a Phoenix Realtor. Check with web search that there is current news or data behind the phrase. Write every post so a reader finishes it trusting Orit & Scott and wanting to talk to them.`;

    // Pull recent post titles so the writer knows what's already been
    // covered. This is used to encourage variety, not to force it -- if
    // the same underlying story is still genuinely the most important
    // thing happening, the writer can still cover it, but should find a
    // fresh angle rather than restating the last post. Skipped entirely
    // when a specific topic was requested -- that request wins regardless
    // of recent history.
    let recentTitles = [];
    if (!requestedTopic) {
      try {
        const historyRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/topic-history`, {
          headers: { 'X-Docket-Secret': DOCKET_SHARED_SECRET },
        });
        if (historyRes.ok) {
          const historyData = await historyRes.json();
          recentTitles = (historyData.history || []).map((h) => h.title).filter(Boolean);
        }
      } catch (e) {
        // If history can't be fetched, just proceed without it rather than failing the whole run.
      }
    }

    // Hard cap: don't let the same core topic run more than 2 days in a
    // row, regardless of how important the writer judges it to be. We
    // only look at the two most recent posts for this.
    const lastTwoTitles = recentTitles.slice(0, 2);
    const capInstruction = lastTwoTitles.length === 2
      ? `\n\nHard rule: your last two posts were "${lastTwoTitles[0]}" and "${lastTwoTitles[1]}". If those are the same core story (e.g. both about the same market shift), you MUST pick a different core topic today, even if you believe that story is still the most important one. Save it for later once it's not been the lead two days running.`
      : '';

    const historyInstructionBase = recentTitles.length > 0
      ? `\n\nRecently covered (most recent first):\n${recentTitles.map((t) => `- ${t}`).join('\n')}\n\nDon't just restate one of these. If the biggest story today is genuinely the same underlying trend as a recent post, find a new angle, a new data point, or a different implication (e.g. what it means for sellers vs. buyers, a specific city within the metro, financing implications) rather than writing a near-duplicate. If there's a different story that matters today, prefer that.${capInstruction}`
      : '';
    const historyInstruction = historyInstructionBase + publishedInstruction;

    const topicRule = requestedTopic
      ? `Write the post about this specific topic, exactly as requested: "${requestedTopic}". Use web search to find current, real facts and data to support it -- do not invent statistics.`
      : (searchList
        ? `Choose ONE target search phrase from this list of what people across the US are typing into Google right now (Google autocomplete; within each line, earlier = searched more often):\n${searchList}\nUse the phrase exactly as people type it (fix capitalization only). Skip phrases that name another website (e.g. reddit), are about another state's paperwork, or are negative about Arizona; prefer phrases a buyer, seller or relocating family would type. Do not invent statistics; if you cite a number, it should come from something you found in search.`
        : `Base the post on a real, currently popular real estate search (what people are typing into Google, especially about moving to Phoenix or Arizona) that you find via web search today. Do not invent statistics; if you cite a number, it should come from something you found in search.`);

    const seoRules = `
Google SEO rules (follow all of them, naturally -- never keyword-stuff):
- Pick one target search phrase (the exact words people type). Put it in the title (keep the title under 60 characters, phrase near the start), in the first 100 words, and in at least one <h2>.
- The excerpt is the meta description: 140-155 characters, includes the target phrase, and gives a reason to click.
- Answer the searcher's question clearly in the first two paragraphs, then go deeper. Use descriptive <h2> sections that match related searches.
- End with an <h2>Frequently Asked Questions</h2> section of 3-4 real questions people ask Google about this topic (each question as an <h3>, answered in 2-3 sentences).
- Show real local experience: speak as Orit & Scott, in first person ("we", "us", "our"), as Phoenix-area Realtors who help people relocate here (E-E-A-T). No made-up client stories.
- Link out to 1-2 of the reputable sources you cite (normal <a href> links).
- Add 1-2 natural internal links to our own pages where they genuinely fit: search homes at https://oasis.kw.com/ , their Moving to Phoenix YouTube channel https://www.youtube.com/@movingtophx , or The Pointe South Mountain community page https://oasisarizonaliving.com/featured/psm (only if relevant).
- Close with a warm, first-person call to action inviting the reader to talk with us (e.g. "We'd love to walk you through..."), with no phone numbers or email addresses.
- Then end EVERY post with a short, irresistible invitation to our Moving to Phoenix YouTube channel (https://www.youtube.com/@movingtophx), as its own final paragraph with the link. Make it specific to this post's topic and genuinely enticing, so readers want to keep learning about life in Phoenix from us on video (e.g. "Want to see these neighborhoods for yourself? On our Moving to Phoenix channel we take you street by street, from the best patios in town to what $500K really buys here. Come hang out with us on YouTube."). Vary the wording each time; never a generic "subscribe to our channel".
- Image placeholder descriptions should match the topic, since they also become the images' alt text.`;

    // Which year to name in titles. From December 1 (Phoenix time) we write
    // for the year ahead, so posts don't feel dated a few weeks later.
    const azNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Phoenix' }));
    const thisYear = azNow.getFullYear();
    const targetYear = azNow.getMonth() === 11 ? thisYear + 1 : thisYear;
    const yearRule = targetYear !== thisYear
      ? `Today is ${azNow.toDateString()}, and ${targetYear} is only weeks away. Never put ${thisYear} in the title, excerpt or headings. Write for ${targetYear} (e.g. "Moving to Phoenix in ${targetYear}"), or leave the year out. You may still cite ${thisYear} figures as the latest data.`
      : `Today is ${azNow.toDateString()}. If a title names a year, it is ${thisYear}.`;

    const systemPrompt = `You are a ghostwriter for The Oasis Team, a Phoenix-area real estate team (Orit & Scott Vacek, Keller Williams Realty Phoenix). Write in their established voice: confident, warm, locally expert, punchy hook-style headlines. Byline the post "Orit & Scott, The Oasis Team."

Hard rules:
- Never write anything that could be read as politically partisan or politically leaning in any direction.
- Never give specific legal or financial advice; you can describe options and point readers to talk to a professional.
- Never describe a neighborhood, school, or area in terms of who "belongs" there or use language that could raise Fair Housing concerns. Describe places by amenities, price, commute, lifestyle features only.
- Never cite school rankings, ratings, grades or test scores (no "#1 district", "A+ schools", "top-rated school zones"), and never make crime or safety claims (no "safest city", crime stats). If schools come up, say which district serves the area and invite readers to research schools themselves (e.g. the Arizona Department of Education's AZ School Report Cards) and confirm boundaries with the district.
- FIRST PERSON, always. The post is bylined by Orit & Scott, so the whole body is written in their own voice as "we", "us" and "our" (e.g. "We're happy to walk you through...", "In our experience helping families relocate..."). Never refer to Orit & Scott or The Oasis Team in the third person inside the post (never "Orit & Scott are happy to...", "Orit & Scott recommend...", "The Oasis Team can help..."). The only places their names appear are the byline and, if natural, a first-person sign-off such as "Warmly, Orit & Scott". This applies to the title, excerpt, body and FAQ answers alike.
- Always write "Orit & Scott" in that order. The brokerage is always "Keller Williams Realty Phoenix" (never KW East Valley or any other name).
- Never claim "Top 2%" or any unverifiable ranking. If an honor fits naturally, the only one to use is: named a PHOENIX Magazine 2026 Top 50 Agent, out of almost 40,000 agents.
- Never make Arizona, Phoenix, Scottsdale or any Valley city sound like a bad place to live -- no heat complaints or "dry heat" jokes. Celebrate the area (sunsets, golf, patios, hiking, the lifestyle).
- Never say referred vendors or resources are "vetted in advance", and never recommend digital staging.
- Every statistic, price, rate, tax figure or law you state must come from something you found in web search during this run, and name its source in the sentence (e.g. "according to the Cromford Report"). If you can't verify a number, leave it out.
- Image placeholder descriptions must describe generic lifestyle or concept scenes, and they should be BOLD and provocative, the kind of image that stops a scroll and tells the story at a glance (e.g. a shocked homeowner staring at an insurance bill, a SOLD sign with a bidding-war crowd, a moving truck racing toward a Phoenix sunset), never bland stock scenes. Sensational is good, and a little sexy here and there is welcome when it fits (glamorous, attractive adults at a resort-style pool, a stylish couple toasting on a luxury patio at sunset), always tasteful, never explicit or revealing. Still never make Arizona look bad, never anything political or that could raise Fair Housing concerns. Never describe a specific real address, listing, landmark-identifiable private home, or a real identifiable person.
- YEAR: ${yearRule}
- ${topicRule}
- ${focusInstruction}
- Target length: 900-1,200 words.${seoRules}
- Never use HTML entity codes anywhere (not &#8217; &amp; &rsquo; etc). Type real punctuation characters directly: a plain apostrophe ' or curly ' , real dashes, real quote marks. This applies to the title, excerpt, and body_html alike.
- Do not repeat the title anywhere inside body_html -- WordPress displays the title field on its own automatically. body_html should begin directly with the featured image placeholder described below, followed by the opening paragraph.${historyInstruction}

Structure, in this exact order:
1. One large featured/hero image placeholder at the very start of body_html, using this exact pattern (do not add any style or width attributes, and do NOT wrap it in <!-- wp:image --> block comments -- copy this exactly, only changing the description text):
<figure class="wp-block-image size-large docket-hero"><img src="https://placehold.co/1200x628/e5e5e5/666666?text=SHORT+DESCRIPTION" alt="Placeholder - click to replace with a real image" class="docket-hero-img"/></figure>
2. The rest of the post as normal HTML (<p>, <h2>, <ul>/<li>), with two or three smaller secondary image placeholders spread naturally near relevant H2 sections. Each one must be embedded as the very first thing inside a paragraph that is at least 3-4 sentences long (not as its own separate block/paragraph), so the text genuinely wraps around it -- never place one of these images immediately before an <h2>, and never put one alone in its own <p> with no other text. Alternate between alignleft and alignright across the images for visual variety. Use exactly this pattern (only change the class and description text):
<p><img src="https://placehold.co/500x320/e5e5e5/666666?text=SHORT+DESCRIPTION" alt="Placeholder - click to replace with a real image" class="alignleft" /> Paragraph text starts immediately here and continues for several sentences so it visibly wraps around the image...</p>

For every placeholder, replace SHORT DESCRIPTION with a specific 3-6 word description of what image belongs there, using + instead of spaces and no punctuation (e.g. Modern+Scottsdale+home+exterior+sunset).

First pick the target search phrase and use web search to gather current facts for it. Once you have enough information, call the publish_blog_post tool exactly once with the finished post. Do not output the post as plain text -- it must be submitted through the tool call.`;

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 8000,
        system: systemPrompt,
        messages: [
          { role: 'user', content: requestedTopic
            ? `Write today's post about this specific topic: "${requestedTopic}". Use web search for current supporting facts and data.`
            : "Pick the search phrase most likely to bring the most readers from Google, research it, and write today's post now." },
        ],
        tools: [
          { type: 'web_search_20250305', name: 'web_search' },
          {
            name: 'publish_blog_post',
            description: 'Submit the finished, ready-to-publish blog post.',
            input_schema: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Post headline' },
                body_html: { type: 'string', description: 'Full WordPress-ready HTML body using <p>, <h2>, <ul>/<li> as needed. No <html>, <head>, or <body> tags.' },
                excerpt: { type: 'string', description: 'One or two sentence summary' },
                slug: { type: 'string', description: "URL slug for the post, at most 5 words, lowercase, hyphen-separated (e.g. 'phoenix-home-values-rising'). Do not just take the first 5 words of the title -- pick whichever words a reader would need to understand what the post is about at a glance, even out of context. Skip filler words (a, the, how, why, your, tips) unless one is truly load-bearing for meaning." },
              },
              required: ['title', 'body_html', 'excerpt', 'slug'],
            },
          },
        ],
      }),
    });

    if (!claudeRes.ok) {
      const errText = await claudeRes.text();
      return res.status(502).json({ error: 'Claude API request failed', detail: errText });
    }

    const claudeData = await claudeRes.json();

    if (claudeData.stop_reason === 'max_tokens') {
      return res.status(502).json({ error: 'Response was cut off before finishing (hit token limit). Try again.', stop_reason: claudeData.stop_reason });
    }

    const toolUse = (claudeData.content || []).find((b) => b.type === 'tool_use' && b.name === 'publish_blog_post');

    if (!toolUse) {
      return res.status(502).json({ error: 'Claude did not submit a post via the expected tool call', raw: claudeData.content });
    }

    const post = toolUse.input;

    if (!post.title || !post.body_html) {
      return res.status(502).json({ error: 'Tool call was missing title or body_html', post });
    }

    // Clean up any stray entity codes before this ever reaches WordPress.
    const cleanTitle = decodeHtmlEntities(post.title);
    let cleanBodyHtml = decodeHtmlEntities(post.body_html);
    const cleanExcerpt = decodeHtmlEntities(post.excerpt || '');
    const cleanSlug = decodeHtmlEntities(post.slug || '');

    // Swap placeholder images for real Unsplash photos, if a key is configured.
    // With Higgsfield set up, leave the placeholders in place: Sara's image
    // step (api/get-post-images, scheduled and on the Docket's button) turns
    // each one into a Higgsfield image stored in the WordPress Media Library.
    // Give each placeholder a real alt text from its description meanwhile.
    if (higgsfieldConfigured()) {
      cleanBodyHtml = cleanBodyHtml.replace(
        /(<img src="https:\/\/placehold\.co\/[^"]*\?text=([^"]+)") alt="Placeholder - click to replace with a real image"/g,
        (_, start, text) => {
          let d = text; try { d = decodeURIComponent(text.replace(/\+/g, ' ')); } catch (e) { d = text.replace(/\+/g, ' '); }
          return `${start} alt="${d.replace(/"/g, '')}"`;
        });
    } else {
      cleanBodyHtml = await fillInRealImages(cleanBodyHtml, process.env.UNSPLASH_ACCESS_KEY);
    }

    const wpRes = await fetch(`${WP_SITE_URL.replace(/\/$/, '')}/wp-json/docket/v1/create-draft`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Docket-Secret': DOCKET_SHARED_SECRET,
      },
      body: JSON.stringify({
        title: cleanTitle,
        body_html: cleanBodyHtml,
        excerpt: cleanExcerpt,
        slug: cleanSlug,
      }),
    });

    if (!wpRes.ok) {
      const errText = await wpRes.text();
      return res.status(502).json({ error: 'WordPress rejected the draft', detail: errText });
    }

    const wpData = await wpRes.json();
    return res.status(200).json({
      success: true,
      postId: wpData.postId,
      title: cleanTitle,
      editLink: wpData.editLink,
      imagesPending: higgsfieldConfigured(),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
