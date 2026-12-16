// Episode Links: turns a podcast share link into an episode file the page can play,
// for iPhones, where the Podcasts app's downloads can't be opened from Safari.
// The small function in api/episode.mjs finds the audio and passes it on in pieces
const API = '/api/episode';
const PIECE_BYTES = 4 * 1048576;

async function readJson(response) {
    let data = {};
    try {
        data = await response.json();
    } catch { /* the message below covers it */ }
    if (!response.ok) throw new Error(data.error || `The link couldn't be read (${response.status}).`);
    return data;
}

// The show and its episodes: one when the link is for an episode, recent ones for a show
export async function resolveEpisodeLink(link) {
    return readJson(await fetch(`${API}?link=${encodeURIComponent(link)}`));
}

function fileName(episode, type) {
    const extension = /mp4|m4a|aac/i.test(type) ? 'm4a' : 'mp3';
    const safe = (episode.title || 'episode').replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    return `${safe || 'episode'}.${extension}`;
}

// Some hosts let the browser read the file itself, which is quicker; most don't
async function downloadDirect(url, onProgress) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Host answered ${response.status}`);
    const total = Number(response.headers.get('content-length')) || 0;
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        onProgress(received, total);
    }
    return new Blob(chunks, { type: response.headers.get('content-type') || 'audio/mpeg' });
}

async function downloadInPieces(url, onProgress) {
    const parts = [];
    let start = 0;
    let total = Infinity;
    let type = 'audio/mpeg';
    while (start < total) {
        const response = await fetch(`${API}?audio=${encodeURIComponent(url)}&start=${start}&end=${start + PIECE_BYTES - 1}`);
        if (!response.ok) await readJson(response);
        const piece = await response.arrayBuffer();
        total = Number(response.headers.get('X-Total-Bytes')) || (piece.byteLength < PIECE_BYTES ? start + piece.byteLength : Infinity);
        type = response.headers.get('content-type') || type;
        if (!piece.byteLength) break;
        parts.push(piece);
        start += piece.byteLength;
        onProgress(start, Number.isFinite(total) ? total : 0);
    }
    return new Blob(parts, { type });
}

// The date is the file's time, so the same episode keeps its saved subtitles next time
export async function downloadEpisode(episode, onProgress = () => {}) {
    let blob;
    try {
        blob = await downloadDirect(episode.audioUrl, onProgress);
    } catch {
        blob = await downloadInPieces(episode.audioUrl, onProgress);
    }
    if (blob.size < 1024) throw new Error("The episode's audio came back empty.");
    const lastModified = Date.parse(episode.date) || Date.now();
    return new File([blob], fileName(episode, blob.type), { type: blob.type, lastModified });
}
