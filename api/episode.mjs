// Episode links: the iPhone's Podcasts app keeps its downloads to itself, so the Podcast
// page takes the episode's share link instead. This function, which runs on Vercel,
//   ?link=<Apple Podcasts or RSS link>  -> JSON with the show and its episodes' audio links
//   ?audio=<audio link>&start=&end=      -> that part of the audio file
// Browsers can't read most podcast hosts' files directly, so the audio comes through here
// in pieces under Vercel's 4.5 MB response limit. Nothing is stored, and no keys are used.

const LOOKUP_URL = 'https://itunes.apple.com/lookup';
const MAX_PIECE_BYTES = 4 * 1048576;
const MAX_EPISODES = 200;
const MAX_LISTED = 50;
const TIMEOUT_MS = 20000;
const USER_AGENT = 'Mozilla/5.0 (compatible; GeminiLiveTranslator/1.0; podcast episode fetch)';

// Only public web addresses, so this can't be used to reach anything private
function publicUrl(text) {
    let url;
    try {
        url = new URL(String(text || '').trim());
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
    // Raw IP addresses aren't needed for podcasts and could point inside a network
    if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return null;
    return url;
}

const get = (url, options = {}) => fetch(url, {
    redirect: 'follow',
    ...options,
    headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS)
});

// -----------------------------------------------------------------------------
// Links -> episodes
// -----------------------------------------------------------------------------
function decodeXml(text) {
    return String(text || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&amp;/g, '&')
        .trim();
}

function tag(xml, name) {
    const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
    return match ? decodeXml(match[1]) : '';
}

function durationSeconds(text) {
    if (!text) return 0;
    const parts = String(text).split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return 0;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

async function readFeed(feedUrl) {
    const response = await get(feedUrl);
    if (!response.ok) throw new Error(`The show's feed answered ${response.status}`);
    const xml = await response.text();
    const channel = xml.split(/<item[\s>]/i)[0];
    const episodes = xml.split(/<item[\s>]/i).slice(1, MAX_EPISODES + 1).map(item => {
        const enclosure = item.match(/<enclosure\b[^>]*\burl\s*=\s*["']([^"']+)["'][^>]*>/i);
        const date = tag(item, 'pubDate');
        return {
            title: tag(item, 'title'),
            audioUrl: enclosure ? decodeXml(enclosure[1]) : '',
            date: date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : '',
            seconds: durationSeconds(tag(item, 'itunes:duration'))
        };
    }).filter(episode => episode.audioUrl);
    return { show: tag(channel, 'title'), episodes };
}

// Apple's own page holds the episode title, used to find an older episode in the feed
async function applePageTitle(url) {
    try {
        const html = await (await get(url)).text();
        const match = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
        return match ? decodeXml(match[1]) : '';
    } catch {
        return '';
    }
}

const sameTitle = (a, b) => a.toLowerCase().replace(/\W+/g, '') === b.toLowerCase().replace(/\W+/g, '');

async function resolveApple(url) {
    const showId = url.pathname.match(/id(\d+)/)?.[1];
    if (!showId) throw new Error('That Apple Podcasts link has no show ID in it.');
    const episodeId = url.searchParams.get('i');
    const country = url.pathname.match(/^\/([a-z]{2})\//i)?.[1] || 'us';

    const lookup = new URL(LOOKUP_URL);
    lookup.search = new URLSearchParams({ id: showId, entity: 'podcastEpisode', limit: String(MAX_EPISODES), country }).toString();
    const response = await get(lookup);
    if (!response.ok) throw new Error(`Apple's directory answered ${response.status}`);
    const results = (await response.json()).results || [];
    const show = results.find(r => r.kind === 'podcast' || r.wrapperType === 'track');
    if (!show) throw new Error("Apple's directory doesn't list this show.");

    let episodes = results.filter(r => r.wrapperType === 'podcastEpisode' && r.episodeUrl).map(r => ({
        id: String(r.trackId),
        title: r.trackName || '',
        audioUrl: r.episodeUrl,
        date: r.releaseDate || '',
        seconds: Math.round((r.trackTimeMillis || 0) / 1000)
    }));
    let picked = episodeId ? episodes.find(e => e.id === episodeId) : null;

    // Apple lists only recent episodes; an older one is looked up in the show's own feed
    if (episodeId && !picked && show.feedUrl) {
        const title = await applePageTitle(url);
        const feed = await readFeed(show.feedUrl);
        picked = title ? feed.episodes.find(e => sameTitle(e.title, title)) : null;
        if (!episodes.length) episodes = feed.episodes;
    }
    if (!episodes.length && show.feedUrl) episodes = (await readFeed(show.feedUrl)).episodes;
    if (!episodes.length) throw new Error('No playable episodes were found. Subscriber-only shows have no public audio.');
    if (episodeId && !picked) throw new Error("This episode wasn't found among the show's public episodes. It may be for subscribers only.");

    return { show: show.collectionName || show.trackName || '', episodes: picked ? [picked] : episodes.slice(0, MAX_LISTED) };
}

// Web pages of podcast apps such as 小宇宙 (xiaoyuzhoufm.com) carry the episode data in the
// page itself: the page's JSON is searched for anything with an audio link and a title
function findEpisodesInJson(node, found = [], depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12 || found.length >= MAX_LISTED) return found;
    if (Array.isArray(node)) {
        node.forEach(item => findEpisodesInJson(item, found, depth + 1));
        return found;
    }
    const audio = node.enclosure?.url || node.mediaUrl || node.audioUrl || node.audio_url
        || (typeof node.contentUrl === 'string' && /\.(m4a|mp3|aac)/i.test(node.contentUrl) ? node.contentUrl : '');
    if (audio && typeof audio === 'string' && node.title) {
        if (!found.some(e => e.audioUrl === audio)) {
            const date = node.pubDate || node.datePublished || node.createdAt || '';
            found.push({
                title: String(node.title),
                audioUrl: audio,
                date: date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : '',
                seconds: Number(node.duration) || 0,
                show: node.podcast?.title || node.partOfSeries?.name || ''
            });
        }
    }
    Object.values(node).forEach(value => findEpisodesInJson(value, found, depth + 1));
    return found;
}

function readWebPage(html, url) {
    const blocks = [...html.matchAll(/<script[^>]*(?:__NEXT_DATA__|application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/gi)];
    let episodes = [];
    for (const [, text] of blocks) {
        try {
            episodes = findEpisodesInJson(JSON.parse(text), episodes);
        } catch { /* not JSON */ }
    }
    const meta = name => html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']+)["']`, 'i'))?.[1];
    const pageTitle = decodeXml(meta('og:title') || tag(html, 'title'));
    // An episode page: the episode itself first
    const ogAudio = meta('og:audio') || meta('og:audio:url');
    if (ogAudio && !episodes.some(e => e.audioUrl === decodeXml(ogAudio))) {
        episodes.unshift({ title: pageTitle, audioUrl: decodeXml(ogAudio), date: '', seconds: 0, show: '' });
    }
    if (!episodes.length) {
        const loose = html.match(/https?:\/\/[^"'\s<>]+?\.(?:m4a|mp3|aac)(?:\?[^"'\s<>]*)?/i);
        if (loose) episodes.push({ title: pageTitle, audioUrl: loose[0].replace(/\\u002F/g, '/'), date: '', seconds: 0, show: '' });
    }
    if (/\/episode\//.test(url.pathname) && episodes.length) {
        const own = episodes.find(e => pageTitle.includes(e.title) || e.title.includes(pageTitle.split(/[-|｜]/)[0].trim())) || episodes[0];
        episodes = [own];
    }
    const show = episodes.find(e => e.show)?.show || pageTitle;
    return { show, episodes: episodes.map(({ show: _, ...e }) => e) };
}

async function resolveLink(url) {
    if (url.hostname.endsWith('podcasts.apple.com') || url.hostname.endsWith('itunes.apple.com')) return resolveApple(url);
    // Otherwise it should be the show's RSS feed, or the audio file itself
    const response = await get(url, { headers: { Range: 'bytes=0-1023' } });
    const type = response.headers.get('content-type') || '';
    if (/audio|octet-stream/i.test(type) || /\.(mp3|m4a|aac|wav|ogg|opus)(\?|$)/i.test(url.pathname)) {
        response.body?.cancel();
        const name = decodeURIComponent(url.pathname.split('/').pop() || 'Episode');
        return { show: url.hostname, episodes: [{ title: name, audioUrl: url.href, date: '', seconds: 0 }] };
    }
    response.body?.cancel();
    const page = await (await get(url)).text();
    // An RSS feed, or else a podcast app's web page
    if (/<rss[\s>]|<feed[\s>]|<channel[\s>]/i.test(page.slice(0, 2000))) {
        const feed = await readFeed(url);
        return { ...feed, episodes: feed.episodes.slice(0, MAX_LISTED) };
    }
    const found = readWebPage(page, url);
    if (!found.episodes.length) throw new Error("No episode audio was found on that page. Try the show's Apple Podcasts link instead.");
    return found;
}

// -----------------------------------------------------------------------------
// Audio pieces
// -----------------------------------------------------------------------------
async function sendPiece(url, start, end, res) {
    const last = Math.min(end, start + MAX_PIECE_BYTES - 1);
    const response = await get(url, { headers: { Range: `bytes=${start}-${last}` } });
    if (!response.ok) throw Object.assign(new Error(`The podcast host answered ${response.status}`), { status: 502 });
    const type = response.headers.get('content-type') || 'audio/mpeg';
    if (/text\/html/i.test(type)) throw Object.assign(new Error("That link isn't an audio file."), { status: 415 });

    let total = null;
    let body;
    if (response.status === 206) {
        total = Number((response.headers.get('content-range') || '').split('/')[1]) || null;
        body = Buffer.from(await response.arrayBuffer());
    } else {
        // A host that ignores ranges sends the whole file; only the asked-for part is passed on
        total = Number(response.headers.get('content-length')) || null;
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        while (received <= last) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.length;
        }
        reader.cancel();
        const all = Buffer.concat(chunks);
        if (!total && received < last) total = all.length;
        body = all.subarray(start, last + 1);
    }
    res.setHeader('Content-Type', type);
    res.setHeader('X-Total-Bytes', total ? String(total) : '');
    res.setHeader('Access-Control-Expose-Headers', 'X-Total-Bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(body);
}

export default async function handler(req, res) {
    try {
        if (req.query.audio) {
            const url = publicUrl(req.query.audio);
            const start = Math.max(0, parseInt(req.query.start, 10) || 0);
            const end = Number.isFinite(parseInt(req.query.end, 10)) ? parseInt(req.query.end, 10) : start + MAX_PIECE_BYTES - 1;
            if (!url || end < start) return res.status(400).json({ error: 'That audio link is not valid.' });
            return await sendPiece(url, start, end, res);
        }
        const url = publicUrl(req.query.link);
        if (!url) return res.status(400).json({ error: 'Paste a full link that starts with https://' });
        const result = await resolveLink(url);
        res.setHeader('Cache-Control', 'public, max-age=600');
        return res.status(200).json(result);
    } catch (err) {
        const message = err.name === 'TimeoutError' ? 'The podcast site took too long to answer.' : err.message;
        return res.status(err.status || 502).json({ error: message || 'Something went wrong.' });
    }
}
