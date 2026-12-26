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
    return readJson(await fetch(`${API}?link=${encodeURIComponent(link)}`, { cache: "no-store" }));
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

async function fetchPiece(url, start) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const response = await fetch(`${API}?audio=${encodeURIComponent(url)}&start=${start}&end=${start + PIECE_BYTES - 1}`);
        if (response.ok) {
            return {
                data: await response.arrayBuffer(),
                total: Number(response.headers.get('X-Total-Bytes')) || 0,
                type: response.headers.get('content-type') || 'audio/mpeg'
            };
        }
        if (attempt === 2) await readJson(response);
        await new Promise(resolve => setTimeout(resolve, 800 * (attempt + 1)));
    }
}

// The first piece tells the file's size; the rest come four at a time, which is much
// quicker than one after another
const PARALLEL_PIECES = 4;

async function downloadInPieces(url, onProgress) {
    const first = await fetchPiece(url, 0);
    const total = first.total || (first.data.byteLength < PIECE_BYTES ? first.data.byteLength : 0);
    if (!total) return downloadOneByOne(url, first, onProgress);

    const starts = [];
    for (let start = first.data.byteLength; start < total; start += PIECE_BYTES) starts.push(start);
    const parts = new Array(starts.length);
    let received = first.data.byteLength;
    onProgress(received, total);
    let next = 0;
    const worker = async () => {
        while (next < starts.length) {
            const index = next++;
            const piece = await fetchPiece(url, starts[index]);
            parts[index] = piece.data;
            received += piece.data.byteLength;
            onProgress(received, total);
        }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_PIECES, starts.length) }, worker));
    return new Blob([first.data, ...parts], { type: first.type });
}

// A host that doesn't say the file's size is read piece by piece until it ends
async function downloadOneByOne(url, first, onProgress) {
    const parts = [first.data];
    let start = first.data.byteLength;
    while (first.data.byteLength && start % PIECE_BYTES === 0) {
        const piece = await fetchPiece(url, start);
        if (!piece.data.byteLength) break;
        parts.push(piece.data);
        start += piece.data.byteLength;
        onProgress(start, 0);
        if (piece.data.byteLength < PIECE_BYTES) break;
    }
    return new Blob(parts, { type: first.type });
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
