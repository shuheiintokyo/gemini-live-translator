// Episodes kept on this device (IndexedDB), each with its own id. The id goes in the page
// address (/podcast?ep=…), so every tab can show a different episode, a reload reopens
// that tab's episode without downloading, and the recent ones are listed in the panel.
const DB_NAME = 'podcast-episode-store';
const STORE = 'episodes';
const KEEP = 6; // big audio files, so only the most recent few stay

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 2);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (db.objectStoreNames.contains('last')) db.deleteObjectStore('last');
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function withStore(mode, action) {
    const db = await openDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(STORE, mode);
            const request = action(transaction.objectStore(STORE));
            transaction.oncomplete = () => resolve(request?.result);
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

// The same file always gets the same short id
export function episodeId(file) {
    const text = `${file.name}|${file.size}|${file.lastModified}`;
    let hash = 5381;
    for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return hash.toString(36);
}

function toEpisode(record) {
    const file = new File([record.blob], record.name, { type: record.type, lastModified: record.lastModified });
    return { id: record.id, file, title: record.title, show: record.show, savedAt: record.savedAt };
}

// The file's name and date are stored beside it, because they decide which saved
// subtitles belong to it
export async function saveEpisode(episode) {
    const { file } = episode;
    const id = episodeId(file);
    const record = {
        id,
        blob: file.slice(0, file.size, file.type),
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
        title: episode.title,
        show: episode.show || '',
        savedAt: Date.now()
    };
    await withStore('readwrite', store => store.put(record));
    // Older episodes beyond the newest few are removed to keep the device tidy
    const all = (await listEpisodes()).sort((a, b) => b.savedAt - a.savedAt);
    const extra = all.slice(KEEP);
    if (extra.length) await withStore('readwrite', store => { extra.forEach(e => store.delete(e.id)); return null; });
    return id;
}

export async function loadEpisode(id) {
    const record = await withStore('readonly', store => store.get(id));
    return record?.blob ? toEpisode(record) : null;
}

export async function listEpisodes() {
    const records = (await withStore('readonly', store => store.getAll())) || [];
    return records.filter(r => r.blob).map(toEpisode).sort((a, b) => b.savedAt - a.savedAt);
}
