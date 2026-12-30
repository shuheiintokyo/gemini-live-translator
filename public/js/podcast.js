// Podcast Subtitles: plays an episode file and shows live subtitles from Gemini
import { SUPPORTED_LANGUAGES, LIVE_MODELS, getLanguageByCode, getTranslationLanguageCode } from './config.js';
import { startElementCapture } from './audio.js';
import { connectGeminiLive, disconnectGeminiLive, isSessionActive } from './websocket.js';
import { decodeEpisode } from './episode-audio.js';
import { AUTO_TRANSLATION, FileSubtitlePipeline, fixSavedTranslations, TRANSLATION_MODELS, WHISPER_MODELS } from './file-subtitles.js';
import { deleteSavedSubtitles, loadSavedSubtitles, saveSubtitles, subtitleCacheKey } from './subtitle-cache.js';
import { downloadEpisode, resolveEpisodeLink } from './episode-link.js';
import { episodeId, listEpisodes, loadEpisode, saveEpisode } from './episode-store.js';

// Live Translate transcribes and translates continuously, which suits long talk
const SUBTITLE_MODEL = LIVE_MODELS.find(m => m.isTranslateModel);
const AUDIO_FILE = /\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i;
const MAX_TAG_BYTES = 8 * 1048576;
// A prepared line stays up this long after its end time, unless the next one starts
// Whisper's end times are often early, so a line stays up until the next one starts,
// as long as that's within this long after its end
const CUE_HOLD_SECONDS = 6;
// Playback waits until this much is prepared ahead, and pauses again if it gets this close
const START_BUFFER_SECONDS = 8;
const STALL_BUFFER_SECONDS = 1.5;
// After playback had to stop, it waits for more, so it doesn't stop again moments later
const RESUME_BUFFER_SECONDS = 15;
// Long sentences are cut into subtitle-sized lines, about two TV lines each
// (TV styles use roughly 42 Latin characters per line, fewer for Chinese or Japanese)
const MAX_LINE_LENGTH = { spaced: 84, unspaced: 32 };

const state = {
    apiKey: localStorage.getItem('gemini_api_key') || '',
    // Prepared mode transcribes with Groq; like the Gemini key, it's saved on this device only
    groqKey: localStorage.getItem('groq_api_key') || '',
    whisperModel: WHISPER_MODELS.some(m => m.id === localStorage.getItem('podcast_whisper_model'))
        ? localStorage.getItem('podcast_whisper_model') : WHISPER_MODELS[0].id,
    translationModel: TRANSLATION_MODELS.some(m => m.id === localStorage.getItem('podcast_translation_model'))
        ? localStorage.getItem('podcast_translation_model') : AUTO_TRANSLATION,
    targetLang: getLanguageByCode(localStorage.getItem('gemini_podcast_lang') || localStorage.getItem('gemini_source_lang') || 'EN-US'),
    detectedLang: null,
    episodes: [],
    currentUrl: null,
    episodeName: '',
    lines: [],
    buffers: { original: '', translation: '' },
    // Same size for both by default; Original or Translation makes that one large
    focus: ['original', 'translation'].includes(localStorage.getItem('podcast_text_size')) ? localStorage.getItem('podcast_text_size') : 'equal',
    // Prepared reads ahead of the player and times each line; Live follows the audio as it plays
    mode: localStorage.getItem('gemini_podcast_mode') === 'live' ? 'live' : 'prepared',
    episodeFile: null,
    samplesFile: null,
    samplesPromise: null,
    preparer: null,
    cues: [],
    shownCue: -1,
    // Each prepared line gets a lasting id, so its row can be found without redrawing the list
    nextCueId: 0,
    highlightedRow: null,
    // Playback is held, like video buffering, until subtitles catch up
    isBuffering: false,
    // True only while the person wants the episode playing; nothing starts it again after they pause
    wantPlaying: false,
    resumeBuffer: START_BUFFER_SECONDS,
    bufferStart: { original: 0, translation: 0 }
};

const audioEl = document.getElementById('episode-audio');
const $ = (id) => document.getElementById(id);

function showToast(message, type = 'info', icon = 'info') {
    const container = $('toast-container');
    const toast = document.createElement('div');
    toast.className = 'pointer-events-auto flex items-center gap-space-xs px-space-md py-2.5 rounded-2xl bg-surface-container-high/95 backdrop-blur-xl border border-white/[0.12] text-on-surface shadow-2xl font-body-sm text-body-sm max-w-sm';
    const iconEl = document.createElement('span');
    iconEl.className = `material-symbols-outlined text-[18px] ${type === 'error' ? 'text-error' : 'text-secondary'} font-bold`;
    iconEl.textContent = icon;
    const textEl = document.createElement('span');
    textEl.textContent = message;
    toast.append(iconEl, textEl);
    container.appendChild(toast);
    setTimeout(() => toast.remove(), type === 'error' ? 9000 : 3200);
}

// -----------------------------------------------------------------------------
// Episode titles from ID3 tags (Apple Podcasts names its files by ID only)
// -----------------------------------------------------------------------------
function decodeId3Text(bytes) {
    const encoding = bytes[0];
    const body = bytes.subarray(1);
    const label = { 0: 'latin1', 1: 'utf-16', 2: 'utf-16be', 3: 'utf-8' }[encoding] || 'latin1';
    return new TextDecoder(label).decode(body).replace(/\u0000/g, '').trim();
}

async function readEpisodeTags(file) {
    try {
        const header = new Uint8Array(await file.slice(0, 10).arrayBuffer());
        if (String.fromCharCode(header[0], header[1], header[2]) !== 'ID3') return {};
        const version = header[3];
        const tagSize = (header[6] << 21) | (header[7] << 14) | (header[8] << 7) | header[9];
        // Cover art can come before the title, so read the whole tag (capped for safety)
        const head = new Uint8Array(await file.slice(0, Math.min(10 + tagSize, MAX_TAG_BYTES)).arrayBuffer());
        const tags = {};
        let i = 10;
        while (i + 10 < Math.min(10 + tagSize, head.length)) {
            const id = String.fromCharCode(head[i], head[i + 1], head[i + 2], head[i + 3]);
            if (!/^[A-Z0-9]{4}$/.test(id)) break;
            // ID3v2.4 stores frame sizes as "syncsafe" 7-bit bytes, v2.3 as plain integers
            const size = version === 4
                ? (head[i + 4] << 21) | (head[i + 5] << 14) | (head[i + 6] << 7) | head[i + 7]
                : ((head[i + 4] << 24) | (head[i + 5] << 16) | (head[i + 6] << 8) | head[i + 7]) >>> 0;
            if (id === 'TIT2') tags.title = decodeId3Text(head.subarray(i + 10, i + 10 + size));
            if (id === 'TALB') tags.show = decodeId3Text(head.subarray(i + 10, i + 10 + size));
            i += 10 + size;
        }
        return tags;
    } catch {
        return {};
    }
}

async function loadEpisodes(fileList) {
    const files = [...fileList].filter(f => AUDIO_FILE.test(f.name));
    if (!files.length) {
        showToast("No audio files found there.", "error", "folder_off");
        return;
    }
    const episodes = await Promise.all(files.map(async (file) => {
        const tags = await readEpisodeTags(file);
        // Apple keeps most titles in its own library, so untagged files there only have an ID
        const isIdOnly = /^[0-9A-F]{8}-[0-9A-F-]{27}\./i.test(file.name);
        const fallback = isIdOnly ? `Untitled episode (${new Date(file.lastModified).toLocaleString()})` : file.name;
        return { file, title: tags.title || fallback, show: tags.show || '' };
    }));
    state.episodes = episodes.sort((a, b) => b.file.lastModified - a.file.lastModified);
    // The help has done its job once something is loaded
    $('podcast-help').open = false;
    renderEpisodes();
    if (state.episodes.length === 1) selectEpisode(state.episodes[0]);
}

// -----------------------------------------------------------------------------
// Episodes from a podcast link (the iPhone way in)
// -----------------------------------------------------------------------------
// iPhones and iPads can't pick folders, and the Podcasts app's downloads aren't in Files
const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function setLinkStatus(text) {
    $('link-status').textContent = text;
}

function linkEpisodeMeta(episode) {
    const date = episode.date ? new Date(episode.date).toLocaleDateString() : '';
    const length = episode.seconds ? `${Math.round(episode.seconds / 60)} min` : '';
    return [date, length].filter(Boolean).join(' · ');
}

async function openLinkEpisode(episode, show) {
    if (state.isFetchingLink) return;
    state.isFetchingLink = true;
    $('link-go-btn').disabled = true;
    try {
        setLinkStatus(`Getting "${episode.title}"…`);
        showActivity('Downloading the episode…');
        $('link-progress').classList.remove('hidden');
        $('link-progress-bar').style.width = '2%';
        const file = await downloadEpisode(episode, (received, total) => {
            const mb = (received / 1048576).toFixed(1);
            if (total) $('link-progress-bar').style.width = `${Math.max(2, Math.round((received / total) * 100))}%`;
            setLinkStatus(total
                ? `Getting the episode… ${Math.round((received / total) * 100)}% (${mb} of ${(total / 1048576).toFixed(1)} MB)`
                : `Getting the episode… ${mb} MB`);
            showActivity(total ? `Downloading · ${Math.round((received / total) * 100)}%` : `Downloading · ${mb} MB`);
        });
        setLinkStatus(`Ready: ${episode.title}`);
        $('link-results').innerHTML = '';
        addEpisode({ file, title: episode.title, show });
    } catch (err) {
        console.error('Episode download failed:', err);
        setLinkStatus(err.message || "The episode couldn't be fetched.");
        showToast("The episode couldn't be fetched", 'error', 'error');
    } finally {
        state.isFetchingLink = false;
        updateActivity();
        $('link-go-btn').disabled = false;
        $('link-progress').classList.add('hidden');
    }
}

function renderLinkResults(result) {
    const list = $('link-results');
    list.innerHTML = '';
    result.episodes.forEach(episode => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'flex flex-col items-start gap-0.5 p-space-sm rounded-xl text-left bg-surface-container-high/70 hover:bg-surface-variant border border-white/[0.04] cursor-pointer';
        const title = document.createElement('span');
        title.className = 'text-body-sm font-bold text-on-surface line-clamp-2';
        title.textContent = episode.title || 'Untitled episode';
        const meta = document.createElement('span');
        meta.className = 'text-[11px] text-on-surface-variant';
        meta.textContent = linkEpisodeMeta(episode);
        btn.append(title, meta);
        btn.addEventListener('click', () => openLinkEpisode(episode, result.show));
        list.appendChild(btn);
    });
}

async function openLink(event) {
    event?.preventDefault();
    const link = $('link-input').value.trim();
    if (!link) {
        setLinkStatus('Paste the link you copied in the Podcasts app first.');
        return;
    }
    if (state.isFetchingLink) return;
    $('link-results').innerHTML = '';
    setLinkStatus('Looking up the link…');
    try {
        const result = await resolveEpisodeLink(link);
        if (result.episodes.length === 1) {
            await openLinkEpisode(result.episodes[0], result.show);
        } else {
            setLinkStatus(`${result.show || 'This show'}: choose an episode.`);
            renderLinkResults(result);
        }
    } catch (err) {
        setLinkStatus(err.message);
    }
}

async function pasteLink() {
    try {
        $('link-input').value = (await navigator.clipboard.readText()).trim();
        if ($('link-input').value) openLink();
    } catch {
        // Clipboard reading can be refused; pasting by hand still works
        $('link-input').focus();
        setLinkStatus('Press and hold the box above, then tap Paste.');
    }
}

// A fetched episode joins the list and starts straight away
function addEpisode(episode) {
    state.episodes = [episode, ...state.episodes.filter(e => e.title !== episode.title || e.file.size !== episode.file.size)];
    $('podcast-help').open = false;
    renderEpisodes();
    selectEpisode(episode);
}

function renderEpisodes() {
    const list = $('episode-list');
    list.innerHTML = '';
    $('episode-empty').classList.toggle('hidden', state.episodes.length > 0);
    state.episodes.forEach(episode => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'flex flex-col items-start gap-0.5 p-space-sm rounded-xl text-left bg-surface-container-high/70 hover:bg-surface-variant border border-white/[0.04] cursor-pointer';
        const title = document.createElement('span');
        title.className = 'text-body-sm font-bold text-on-surface line-clamp-2';
        title.textContent = episode.title;
        const meta = document.createElement('span');
        meta.className = 'text-[11px] text-on-surface-variant';
        const date = new Date(episode.file.lastModified).toLocaleDateString();
        meta.textContent = [episode.show, date, `${Math.round(episode.file.size / 1048576)} MB`].filter(Boolean).join(' · ');
        btn.append(title, meta);
        btn.addEventListener('click', () => selectEpisode(episode));
        // Each episode can also open in its own tab, next to this one
        const row = document.createElement('div');
        row.className = 'episode-row';
        const newTab = document.createElement('a');
        newTab.className = 'episode-newtab';
        newTab.href = `/podcast?ep=${episode.id || episodeId(episode.file)}`;
        newTab.target = '_blank';
        newTab.title = 'Open in a new tab';
        newTab.setAttribute('aria-label', `Open ${episode.title} in a new tab`);
        newTab.innerHTML = '<span class="material-symbols-outlined text-[18px]">open_in_new</span>';
        row.append(btn, newTab);
        list.appendChild(row);
    });
}

function selectEpisode(episode) {
    disconnectGeminiLive();
    stopPrepared();
    if (state.currentUrl) URL.revokeObjectURL(state.currentUrl);
    state.currentUrl = URL.createObjectURL(episode.file);
    state.episodeFile = episode.file;
    state.episodeName = episode.title;
    audioEl.src = state.currentUrl;
    $('episode-title').textContent = episode.title;
    $('episode-show').textContent = episode.show || '';
    $('episode-picker').open = false;
    $('stage-episode-title').textContent = episode.show ? `${episode.title} · ${episode.show}` : episode.title;
    closePanel();
    $('stage-placeholder').textContent = 'Preparing the first lines in the background… press play any time.';
    applySpeed();
    setMediaSession(episode);
    clearTranscript();
    // This tab's address names its episode (/podcast?ep=…), so other tabs can show other
    // episodes and a reload reopens this one; the file is kept on this device
    episode.id = episode.id || episodeId(episode.file);
    history.replaceState(null, '', `/podcast?ep=${episode.id}`);
    document.title = `${episode.title} · Podcast Study`;
    if (!episode.restored) saveEpisode(episode).catch(err => console.warn('Episode not kept:', err));
    // Preparing starts straight away, so the first lines are ready by the time you press play
    if (state.mode === 'prepared') startPrepared();
    else setStatus('Press play to start subtitles. They follow the audio a few seconds behind.');
}

// -----------------------------------------------------------------------------
// Subtitles
// -----------------------------------------------------------------------------
// A real problem shows only as a small warning mark; tapping it shows the details
function reportIssue(text) {
    $('issue-text').textContent = text;
    $('issue-btn').hidden = false;
    setStatus('Subtitles stopped. Tap the warning mark for why.');
}

function clearIssue() {
    $('issue-btn').hidden = true;
    $('issue-pop').hidden = true;
    $('issue-btn').setAttribute('aria-expanded', 'false');
}

// A small chip at the top of the subtitle area says what is going on behind the scenes:
// downloading, preparing (with %), a short pause, finished, or what's needed to start
let activityDoneTimer = null;
let activityShownDone = '';
function showActivity(text, kind = 'working') {
    const chip = $('activity');
    chip.hidden = !text;
    chip.className = `activity is-${kind}`;
    $('activity-text').textContent = text || '';
}

function updateActivity() {
    if (state.isFetchingLink) return; // the download writes its own progress
    if (!$('issue-btn').hidden) return showActivity('');
    if (state.mode !== 'prepared' || !state.episodeFile) return showActivity('');
    if (!state.apiKey) return showActivity('Add your Gemini key to start', 'needs');
    const preparer = state.preparer;
    if (!preparer) return showActivity(state.isStartingPrepared ? 'Getting ready…' : '');
    const total = preparer.duration || 0;
    const done = preparer.ranges.reduce((sum, [a, b]) => sum + (b - a), 0);
    let pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const finished = /ready for the whole/i.test(state.preparerStatus || '') || (total && pct >= 100);
    if (finished) {
        // Shown for a few seconds, then out of the way
        const key = state.episodeFile?.name || 'x';
        if (activityShownDone === key) return;
        showActivity('Subtitles ready for the whole episode ✓', 'done');
        clearTimeout(activityDoneTimer);
        activityDoneTimer = setTimeout(() => { activityShownDone = key; showActivity(''); }, 4000);
        return;
    }
    activityShownDone = '';
    const status = state.preparerStatus || '';
    // Says which step is running right now, in plain words
    let m;
    const fromStatus = status.match(/(\d+)% done/);
    if (fromStatus) pct = Math.max(pct, Number(fromStatus[1]));
    if ((m = status.match(/Continuing in (\d+) s/))) return showActivity(`Short pause, continuing in ${m[1]} s · ${pct}% done`);
    if (/Reading the episode/i.test(status) || !total) return showActivity('Reading the audio file…');
    if ((m = status.match(/listening to ([\d:]+)–([\d:]+)/))) return showActivity(`Gemini is writing the script for ${m[1]}–${m[2]} · ${pct}% done`);
    if ((m = status.match(/Transcribing ([\d:]+)–([\d:]+)/))) return showActivity(`Writing down ${m[1]}–${m[2]} · ${pct}% done`);
    if ((m = status.match(/Translating (\d+) lines/))) return showActivity(`Translating ${m[1]} lines · ${pct}% done`);
    if (/takes over/i.test(status)) return showActivity(`Switching to Gemini · ${pct}% done`);
    showActivity(`Preparing subtitles · ${pct}% done`);
}

function setStatus(text) {
    $('sub-status').textContent = text;
    const working = /…|Getting|Reading|listening|Transcribing|Translating|ready as soon|starts as soon/i.test(text);
    const problem = /stopped|refused|needed|without subtitles/i.test(text);
    $('status-dot').className = `status-dot ${problem ? 'is-problem' : working ? 'is-working' : state.cues.length ? 'is-ready' : ''}`;
}

function formatTime(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Splits finished sentences off the stream; the unfinished rest stays buffered
function takeSentences(text) {
    const done = [];
    let rest = text;
    let match;
    while ((match = /[.!?](?=\s)|[。！？]/.exec(rest))) {
        const end = match.index + 1;
        const sentence = rest.slice(0, end).trim();
        if (sentence) done.push(sentence);
        rest = rest.slice(end);
    }
    const isSpaced = /\s/.test(rest.trim());
    const limit = isSpaced ? MAX_LINE_LENGTH.spaced : MAX_LINE_LENGTH.unspaced;
    while (rest.trim().length > limit) {
        // Prefer a comma as the break, then a space, so lines split where people pause
        const head = rest.slice(0, limit);
        const comma = Math.max(head.lastIndexOf(','), head.lastIndexOf('，'), head.lastIndexOf('、'));
        const space = head.lastIndexOf(' ');
        const cut = comma > limit / 3 ? comma + 1 : (isSpaced && space > 0 ? space : limit);
        done.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut);
    }
    return { done, rest };
}

function addLine(kind, text, time) {
    state.lines.push({ kind, text, time });
    const row = document.createElement('div');
    row.className = kind === 'original'
        ? 'grid grid-cols-[3rem_1fr] gap-2.5 px-3 pt-3 cue-original'
        : 'grid grid-cols-[3rem_1fr] gap-2.5 px-3 pb-3 cue-translation tr-text border-b border-white/[0.04]';
    const timeEl = document.createElement('span');
    timeEl.className = 'cue-time';
    timeEl.textContent = kind === 'original' ? formatTime(time) : '';
    const textEl = document.createElement('span');
    textEl.textContent = text;
    row.append(timeEl, textEl);
    $('transcript-rows').appendChild(row);
    $('transcript-empty').classList.add('hidden');
}

function onSubtitleText(kind, text) {
    if (!state.buffers[kind].trim()) state.bufferStart[kind] = audioEl.currentTime;
    state.buffers[kind] += text;
    const { done, rest } = takeSentences(state.buffers[kind]);
    done.forEach(sentence => addLine(kind, sentence, state.bufferStart[kind]));
    if (done.length) state.bufferStart[kind] = audioEl.currentTime;
    state.buffers[kind] = rest;

    // Roll-up: a finished line moves up and fades while the next one grows below it
    const id = kind === 'original' ? 'sub-original' : 'sub-translation';
    if (done.length) $(`${id}-prev`).textContent = done.at(-1);
    $(id).textContent = rest.trim();
}

function applyFocus() {
    localStorage.setItem('podcast_text_size', state.focus);
    $('sub-original-block').classList.toggle('is-focus', state.focus === 'original');
    $('sub-translation-block').classList.toggle('is-focus', state.focus === 'translation');
    ['sub-original-block', 'sub-translation-block'].forEach(id => $(id).classList.toggle('is-equal', state.focus === 'equal'));
    document.querySelectorAll('.btn-focus-pill').forEach(btn => {
        const isSelected = btn.getAttribute('data-focus') === state.focus;
        btn.setAttribute('aria-checked', String(isSelected));
        btn.setAttribute('role', 'radio');
        btn.className = `btn-focus-pill px-3 py-2 rounded-lg text-label-sm transition-all cursor-pointer ${isSelected
            ? 'bg-primary-container text-on-primary-container font-bold'
            : 'text-on-surface-variant hover:text-on-surface'}`;
    });
}

function flushSubtitleBuffers() {
    ['original', 'translation'].forEach(kind => {
        const text = state.buffers[kind].trim();
        const id = kind === 'original' ? 'sub-original' : 'sub-translation';
        if (text) {
            addLine(kind, text, state.bufferStart[kind]);
            $(`${id}-prev`).textContent = text;
            $(id).textContent = '';
        }
        state.buffers[kind] = '';
    });
}

// Live Translate reports codes like "ko-KR"; Whisper may report names like "korean"
function applyDetectedLanguage(code) {
    const lower = code.toLowerCase();
    const primary = lower.split('-')[0];
    const match = SUPPORTED_LANGUAGES.find(lang => getTranslationLanguageCode(lang).split('-')[0].toLowerCase() === primary)
        || (lower.length > 3 && SUPPORTED_LANGUAGES.find(lang => lang.name.toLowerCase().startsWith(lower)));
    const name = match ? match.name : code;
    if (state.detectedLang === name) return;
    state.detectedLang = name;
    if (state.mode === 'prepared') showPreparedStatus();
    else setStatus(`Speech detected: ${name}. Subtitles in ${state.targetLang.name}.`);
}

function clearTranscript() {
    state.lines = [];
    state.cues = [];
    state.highlightedRow = null;
    state.shownCue = -1;
    state.buffers = { original: '', translation: '' };
    state.detectedLang = null;
    $('transcript-rows').innerHTML = '';
    $('transcript-empty').classList.remove('hidden');
    ['sub-original', 'sub-original-prev', 'sub-reading', 'sub-translation', 'sub-translation-prev'].forEach(id => { $(id).textContent = ''; });
    document.querySelector('.stage')?.classList.remove('has-line');
    study.lastIndex = null;
    study.loopCue = null;
    updateStudyButtons();
    updateSavedCount();
}

// Keeps the screen on while subtitles run, since a sleeping phone stops the audio.
// Older browsers have no Wake Lock, so this is best effort
let wakeLock = null;

async function updateWakeLock() {
    const wanted = !audioEl.paused && document.visibilityState === 'visible';
    if (wanted && !wakeLock && 'wakeLock' in navigator) {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => { wakeLock = null; });
        } catch (err) {
            console.warn("Could not keep the screen on:", err.name);
        }
    } else if (!wanted && wakeLock) {
        wakeLock.release();
        wakeLock = null;
    }
}

// Both modes read the same decoded copy of the episode, so it's decoded only once
function getEpisodeSamples() {
    if (state.samplesFile !== state.episodeFile) {
        state.samplesFile = state.episodeFile;
        state.samplesPromise = decodeEpisode(state.episodeFile);
    }
    return state.samplesPromise;
}

// -----------------------------------------------------------------------------
// Prepared mode: timed lines from Gemini, shown as the player reaches them
// -----------------------------------------------------------------------------
async function startPrepared({ forget = false } = {}) {
    clearIssue();
    stopPrepared();
    state.isStartingPrepared = true;
    try {
        await beginPrepared(forget);
    } finally {
        state.isStartingPrepared = false;
    }
}

async function beginPrepared(forget) {
    clearTranscript();
    if (!state.episodeFile) return;
    if (!state.apiKey) {
        setStatus('Add your Gemini key in Settings → API keys to get subtitles.');
        $('stage-placeholder').textContent = 'Add your Gemini key in Settings → API keys to get subtitles.';
        openKeySettings();
        updateActivity();
        return;
    }

    // Anything prepared before for this episode and language is reused, not requested again
    // Lines made with other models are kept separately, so switching never mixes them
    const spoken = spokenLanguage();
    const cacheKey = subtitleCacheKey(state.episodeFile, state.targetLang, (state.groqKey && spoken !== 'Cantonese' ? `whisper:${state.whisperModel}:${state.translationModel}` : `gemini-listen:${state.translationModel}`) + (spoken ? `:${spoken}` : ''));
    const startedFor = state.episodeFile;
    if (forget) await deleteSavedSubtitles(cacheKey);
    const saved = forget ? null : await loadSavedSubtitles(cacheKey);
    if (state.episodeFile !== startedFor || state.mode !== 'prepared' || state.preparer) return;
    if (saved?.cues?.length) {
        state.cues = saved.cues;
        renderPreparedTranscript();
        renderPreparedAt(audioEl.currentTime, true);
        // Lines saved with a translation in the wrong language are put right quietly
        if (state.apiKey) {
            fixSavedTranslations(state.apiKey, state.cues, state.targetLang.name, state.translationModel, (batch) => {
                if (state.episodeFile !== startedFor) return;
                batch.forEach(cue => {
                    const row = $('transcript-rows').querySelector(`[data-cue="${cue.id}"] .cue-translation`);
                    if (row) row.textContent = cue.translation;
                });
                state.shownCue = null;
                renderPreparedAt(audioEl.currentTime, true);
                saveSubtitles(cacheKey, { cues: state.cues, ranges: state.preparer?.ranges || saved.ranges });
            });
        }
    }

    $('processing-time').textContent = '';
    const preparer = new FileSubtitlePipeline({
        groqKey: state.groqKey,
        geminiKey: state.apiKey,
        whisperModel: state.whisperModel,
        translationModel: state.translationModel,
        onTiming: (text) => { if (state.preparer === preparer) $('processing-time').textContent = text; },
        loadSamples: getEpisodeSamples,
        targetLang: state.targetLang,
        spokenLanguage: spoken,
        savedRanges: saved?.ranges || [],
        knownDuration: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
        onDone: () => {
            if (state.preparer !== preparer) return;
            state.samplesFile = null;
            state.samplesPromise = null;
        },
        getPlayhead: () => audioEl.currentTime,
        onCues: (cues) => {
            if (state.preparer !== preparer) return;
            insertCues(cues.filter(c => c.original || c.translation));
            saveSubtitles(cacheKey, { cues: state.cues, ranges: preparer.ranges });
            updateActivity();
            renderPreparedAt(audioEl.currentTime);
            resumeIfBuffered();
        },
        onLanguage: (code) => { if (state.preparer === preparer) applyDetectedLanguage(code); },
        onStatus: (text) => {
            if (state.preparer !== preparer) return;
            state.preparerStatus = text;
            showPreparedStatus();
            updateActivity();
        },
        onError: (text) => {
            if (state.preparer !== preparer) return;
            reportIssue(text);
        }
    });
    state.preparer = preparer;
    preparer.run();
}

function stopPrepared() {
    state.preparer?.stop();
    state.preparer = null;
    state.isBuffering = false;
    clearInterval(state.bufferTimer);
    state.preparerStatus = '';
}

function showPreparedStatus() {
    const speech = state.detectedLang ? `Speech: ${state.detectedLang}. ` : '';
    const waiting = state.isBuffering ? 'Playback starts as soon as the next subtitles are ready. ' : '';
    setStatus(`${speech}${waiting}${state.preparerStatus || ''}`.trim());
}

// The audio only plays once the lines for it are ready, so subtitles never lag behind.
// With "keep playing" on, it plays on and the script says which part is still being written.
function hasBufferAhead(margin) {
    if (localStorage.getItem('podcast_play_through') === 'on') return true;
    return state.preparer && state.preparer.bufferedAhead(audioEl.currentTime) >= margin;
}

function holdForSubtitles(afterStall = false) {
    state.isBuffering = true;
    // Saved subtitles need no new answer from Gemini, so readiness is also checked on a timer
    clearInterval(state.bufferTimer);
    state.bufferTimer = setInterval(resumeIfBuffered, 500);
    state.resumeBuffer = afterStall ? RESUME_BUFFER_SECONDS : START_BUFFER_SECONDS;
    audioEl.pause();
    showPreparedStatus();
}

function resumeIfBuffered() {
    if (!state.isBuffering || !state.wantPlaying || !hasBufferAhead(state.resumeBuffer)) return;
    state.isBuffering = false;
    clearInterval(state.bufferTimer);
    showPreparedStatus();
    audioEl.play().catch(() => setStatus('Subtitles are ready. Press play to continue.'));
}

function cueIndexAt(seconds) {
    let index = -1;
    for (let i = 0; i < state.cues.length && state.cues[i].start <= seconds; i++) index = i;
    return index;
}

// Only changes text that differs, so a line already on screen is never redrawn
// On a computer, long lines shrink to fit the subtitle screen instead of overlapping
let fitPending = false;
function fitStage() {
    fitPending = false;
    const box = document.querySelector('.stage-lines');
    if (!box || window.matchMedia('(max-width: 1023px)').matches) return;
    let fit = 1;
    box.style.setProperty('--fit', '1');
    box.classList.remove('no-prev');
    if (box.scrollHeight <= box.clientHeight + 2) return;
    box.classList.add('no-prev');
    while (box.scrollHeight > box.clientHeight + 2 && fit > 0.4) {
        fit = Math.round((fit - 0.06) * 100) / 100;
        box.style.setProperty('--fit', String(fit));
    }
}

function scheduleFit() {
    if (fitPending) return;
    fitPending = true;
    requestAnimationFrame(fitStage);
}

function setText(element, text) {
    if (element.textContent === text) return;
    element.textContent = text;
    if (element.closest('.stage-lines')) scheduleFit();
}

// True when the playhead is in a part whose script hasn't been written yet
function inScriptGap(seconds) {
    const preparer = state.preparer;
    return Boolean(preparer && preparer.duration && preparer.bufferedAhead(seconds) <= 0);
}

function showScriptGap(seconds) {
    const key = `gap-${Math.round(seconds)}`;
    if (key === state.shownCue) return;
    state.shownCue = key;
    $('script-gap-time').textContent = formatTime(seconds);
    const playThrough = localStorage.getItem('podcast_play_through') === 'on';
    $('script-gap-text').textContent = playThrough
        ? 'Still writing the script for this part. The audio keeps playing; lines appear when ready.'
        : 'Writing the script for this part. The audio waits here and starts by itself.';
    $('script-gap-mode').textContent = playThrough ? 'Wait for the script' : 'Keep playing';
    $('script-gap').classList.remove('hidden');
    document.querySelector('.stage').classList.add('has-line');
    setText($('sub-reading'), '');
    setText($('sub-original-prev'), '');
    setText($('sub-translation-prev'), '');
    setText($('sub-original'), `Writing the script from ${formatTime(seconds)}…`);
    setText($('sub-translation'), playThrough ? 'The audio keeps playing; lines appear when ready.' : 'The audio waits here and starts by itself when the lines are ready.');
    state.highlightedRow?.classList.remove('is-active');
    state.highlightedRow = null;
}

function renderPreparedAt(seconds, force = false) {
    if (inScriptGap(seconds)) return showScriptGap(seconds);
    $('script-gap').classList.add('hidden');
    const index = cueIndexAt(seconds);
    const cue = state.cues[index];
    const next = state.cues[index + 1];
    const isActive = cue && (seconds <= cue.end + CUE_HOLD_SECONDS || (next && seconds < next.start && seconds <= cue.end + CUE_HOLD_SECONDS * 2));
    const key = isActive ? cue.id : `after-${cue?.id}`;
    if (key === state.shownCue && !force) return;
    state.shownCue = key;

    // Same roll-up look as Live: the line before stays above, faded
    const previous = state.cues[isActive ? index - 1 : index];
    $('sub-translation').classList.remove('revealed');
    document.querySelector('.stage').classList.toggle('has-line', Boolean(isActive || previous));
    setText($('sub-reading'), isActive ? cue.reading || '' : '');
    setText($('sub-original'), isActive ? cue.original : '');
    setText($('sub-translation'), isActive ? cue.translation : '');
    setText($('sub-original-prev'), previous ? previous.original : '');
    setText($('sub-translation-prev'), previous ? previous.translation : '');

    // Only the old and new highlighted rows change
    const row = isActive ? $('transcript-rows').querySelector(`[data-cue="${cue.id}"]`) : null;
    if (state.highlightedRow !== row) {
        state.highlightedRow?.classList.remove('is-active');
        row?.classList.add('is-active');
        state.highlightedRow = row;
        followRow(row);
    }
}

function createCueRow(cue) {
    // Tapping a line jumps the episode there, which helps when studying a sentence
    const row = document.createElement('div');
    row.dataset.cue = String(cue.id);
    row.className = `cue-row${isSaved(cue) ? ' is-saved' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const timeEl = document.createElement('span');
    timeEl.className = 'cue-time';
    timeEl.textContent = formatTime(cue.start);
    const textEl = document.createElement('span');
    textEl.className = 'flex flex-col min-w-0';
    const reading = document.createElement('span');
    reading.className = 'cue-reading';
    reading.textContent = cue.reading || '';
    const original = document.createElement('span');
    original.className = 'cue-original';
    original.textContent = cue.original;
    const translation = document.createElement('span');
    translation.className = 'cue-translation tr-text';
    translation.textContent = cue.translation;
    textEl.append(reading, original, translation);
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cue-save';
    save.setAttribute('aria-label', 'Save this line');
    save.innerHTML = '<span class="material-symbols-outlined text-[20px]">bookmark</span>';
    save.addEventListener('click', (event) => {
        event.stopPropagation();
        row.classList.toggle('is-saved', toggleSaved(cue));
    });
    row.append(timeEl, textEl, save);
    row.addEventListener('click', (event) => {
        // With translations hidden, the first tap on one shows it instead of jumping
        if (document.body.classList.contains('hide-tr') && event.target === translation && !translation.classList.contains('revealed')) {
            translation.classList.add('revealed');
            return;
        }
        seekToCue(cue);
    });
    return row;
}

// Draws the whole list once, when saved subtitles are loaded
function renderPreparedTranscript() {
    const rows = $('transcript-rows');
    state.highlightedRow = null;
    // Saved lines carry numbers from the visit that wrote them; numbering them again here
    // keeps them from clashing with new lines, which would highlight the wrong row
    state.cues.forEach(cue => { cue.id = state.nextCueId++; });
    rows.replaceChildren(...state.cues.map(createCueRow));
    $('transcript-empty').classList.toggle('hidden', state.cues.length > 0);
}

// New lines are slotted into place one by one; rows already on screen are left alone.
// The first line you can see is kept at the same spot on screen, so lines added above
// it don't push what you're reading down the page
function insertCues(newCues) {
    const rows = $('transcript-rows');
    const anchor = [...rows.children].find(row => row.offsetTop + row.offsetHeight > rows.scrollTop);
    const anchorTop = anchor?.offsetTop;

    newCues.forEach(cue => {
        cue.id = state.nextCueId++;
        let at = state.cues.findIndex(existing => existing.start > cue.start);
        if (at === -1) at = state.cues.length;
        state.cues.splice(at, 0, cue);
        rows.insertBefore(createCueRow(cue), rows.children[at] || null);
    });

    if (anchor) {
        const shift = anchor.offsetTop - anchorTop;
        if (shift) rows.scrollTop += shift;
    }
    $('transcript-empty').classList.toggle('hidden', state.cues.length > 0);
}

// Checks the playhead every frame while playing, so a line appears the moment it starts
function followPlayhead() {
    if (state.mode !== 'prepared' || audioEl.paused) return;
    if (!hasBufferAhead(STALL_BUFFER_SECONDS)) {
        holdForSubtitles(true);
        return;
    }
    renderPreparedAt(audioEl.currentTime);
    keepLongLineInView();
    studyTick();
    requestAnimationFrame(followPlayhead);
}

// On a phone, a line taller than the script box scrolls slowly as it is spoken, so the
// part being said (and its translation at the bottom) comes into view by the end
function keepLongLineInView() {
    const row = state.highlightedRow;
    const box = $('transcript-rows');
    if (!row || !study.follow || Date.now() - study.lastUserScroll < 6000) return;
    if (!window.matchMedia('(max-width: 1023px)').matches || row.offsetHeight <= box.clientHeight - 16) return;
    const cue = state.cues.find(item => String(item.id) === row.dataset.cue);
    if (!cue) return;
    const length = Math.max(1, (cue.end || cue.start + 5) - cue.start);
    const progress = Math.min(1, Math.max(0, (audioEl.currentTime - cue.start) / length));
    const top = row.offsetTop - 8 + (row.offsetHeight - box.clientHeight + 16) * progress;
    if (Math.abs(box.scrollTop - top) > 2) box.scrollTop = top;
}

// -----------------------------------------------------------------------------
// Live mode: Gemini session follows the player
// -----------------------------------------------------------------------------
function startSubtitles() {
    if (!state.apiKey) {
        audioEl.pause();
        setStatus('Add your Gemini API key on the Live page first: open Settings there, then come back.');
        showToast("No API key on this device yet.", "error", "key");
        return;
    }
    connectGeminiLive({
        apiKey: state.apiKey,
        model: SUBTITLE_MODEL.id,
        sourceLang: state.targetLang,
        targetLang: state.targetLang,
        playAudio: false,
        silenceWhilePlaying: false,
        listeningMessage: `Subtitles on, in ${state.targetLang.name}.`,
        startCapture: async (onChunk) => {
            setStatus('Reading the episode…');
            startElementCapture(audioEl, await getEpisodeSamples(), onChunk);
        },
        onStatusChange: (status) => {
            if (status === 'connecting') setStatus('Connecting to Gemini…');
            if (status === 'connected') setStatus(`Subtitles on, in ${state.targetLang.name}. They follow the audio a few seconds behind.`);
            if (status === 'disconnected') setStatus('Subtitles off. Press play to start them again.');
        },
        onInputText: (text, languageCode) => {
            if (languageCode) applyDetectedLanguage(languageCode);
            onSubtitleText('original', text);
        },
        onOutputText: (text) => onSubtitleText('translation', text),
        onTurnEnd: flushSubtitleBuffers,
        showToast
    });
}

function stopSubtitles() {
    flushSubtitleBuffers();
    disconnectGeminiLive();
}

// -----------------------------------------------------------------------------
// Transcript Export
// -----------------------------------------------------------------------------
function transcriptText() {
    if (state.mode === 'prepared') {
        return state.cues.map(cue => `[${formatTime(cue.start)}] ${cue.original}\n    ${cue.translation}`).join('\n');
    }
    return state.lines.map(line => line.kind === 'original' ? `[${formatTime(line.time)}] ${line.text}` : `    ${line.text}`).join('\n');
}

function hasTranscript() {
    return state.mode === 'prepared' ? state.cues.length > 0 : state.lines.length > 0;
}

function copyTranscript() {
    if (!hasTranscript()) {
        showToast("Nothing to copy yet.");
        return;
    }
    navigator.clipboard.writeText(transcriptText()).then(() => showToast("Transcript copied", "success", "content_copy"));
}

function downloadTranscript() {
    if (!hasTranscript()) {
        showToast("Nothing to export yet.");
        return;
    }
    const content = `# ${state.episodeName}\n\nSubtitles in ${state.targetLang.name}\n\n${transcriptText()}\n`;
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.episodeName.replace(/[^\w\- ]+/g, '').slice(0, 60) || 'podcast'}-subtitles.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

// -----------------------------------------------------------------------------
// Study controls: line by line, replay, loop, speed, saved lines, follow
// -----------------------------------------------------------------------------
const SPEEDS = [0.75, 0.9, 1, 1.25, 1.5];
const study = {
    speed: SPEEDS.includes(Number(localStorage.getItem('podcast_speed'))) ? Number(localStorage.getItem('podcast_speed')) : 1,
    follow: localStorage.getItem('podcast_follow') !== 'off',
    hideTranslation: localStorage.getItem('podcast_hide_translation') === 'on',
    autoPause: localStorage.getItem('podcast_auto_pause') === 'on',
    savedOnly: false,
    loopCue: null,
    lastIndex: null,
    lastUserScroll: 0,
    dragging: false,
    reading: localStorage.getItem('podcast_reading') === 'on'
};

// The language spoken in the episode: chosen in Settings, or Cantonese when the episode's
// title says so (粤语, 粵語, 廣東話). Empty means Gemini or Whisper work it out
function spokenLanguage() {
    const choice = localStorage.getItem('podcast_spoken') || 'auto';
    if (choice !== 'auto') return choice;
    const current = state.episodes.find(e => e.file === state.episodeFile);
    const words = `${current?.title || ''} ${current?.show || ''}`;
    return /粤语|粵語|廣東話|广东话|广府话|cantonese/i.test(words) ? 'Cantonese' : '';
}

function openPanel() {
    document.body.classList.add('panel-open');
}

function closePanel() {
    document.body.classList.remove('panel-open');
}

function applySpeed() {
    audioEl.defaultPlaybackRate = study.speed;
    audioEl.playbackRate = study.speed;
    audioEl.preservesPitch = true;
    $('dock-speed').textContent = `${study.speed}×`;
}

function cycleSpeed() {
    study.speed = SPEEDS[(SPEEDS.indexOf(study.speed) + 1) % SPEEDS.length];
    localStorage.setItem('podcast_speed', String(study.speed));
    applySpeed();
}

function seekToCue(cue) {
    if (!cue) return;
    if (study.loopCue && study.loopCue !== cue) study.loopCue = cue;
    audioEl.currentTime = Math.max(0, cue.start - 0.05);
    study.lastIndex = state.cues.indexOf(cue);
    if (audioEl.paused) { state.wantPlaying = true; audioEl.play().catch(() => {}); }
    updateStudyButtons();
}

function currentCue() {
    return state.cues[cueIndexAt(audioEl.currentTime + 0.05)] || null;
}

function previousLine() {
    const index = cueIndexAt(audioEl.currentTime + 0.05);
    const cue = state.cues[index];
    // Early in a line, back goes to the line before; later, to this line's start
    const target = cue && audioEl.currentTime - cue.start > 1.5 ? cue : state.cues[Math.max(0, index - 1)];
    if (target) seekToCue(target);
    else audioEl.currentTime = Math.max(0, audioEl.currentTime - 5);
}

function nextLine() {
    const next = state.cues[cueIndexAt(audioEl.currentTime + 0.05) + 1];
    if (next) seekToCue(next);
    else audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 5);
}

// Back or forward 10 seconds, like a video player. Pressing again keeps going from where the
// last press landed, even while the audio is still catching up
let skipTarget = null;
let skipTimer = null;
function skipBy(seconds) {
    if (!audioEl.src) return;
    const from = skipTarget ?? audioEl.currentTime;
    const end = Number.isFinite(audioEl.duration) ? audioEl.duration : from + seconds;
    skipTarget = Math.min(Math.max(0, from + seconds), Math.max(0, end - 0.25));
    study.loopCue = null;
    audioEl.currentTime = skipTarget;
    updateStudyButtons();
    clearTimeout(skipTimer);
    skipTimer = setTimeout(() => { skipTarget = null; }, 700);
}

function replayLine() {
    const cue = currentCue();
    if (cue) seekToCue(cue);
    else audioEl.currentTime = Math.max(0, audioEl.currentTime - 5);
}

function toggleLoop() {
    study.loopCue = study.loopCue ? null : currentCue();
    if (study.loopCue && audioEl.paused) seekToCue(study.loopCue);
    updateStudyButtons();
}

// Runs as the episode plays: keeps a looped line going, or pauses after each line
function studyTick() {
    if (state.mode !== 'prepared' || audioEl.paused || !state.cues.length) return;
    const t = audioEl.currentTime;
    if (study.loopCue) {
        const index = state.cues.indexOf(study.loopCue);
        const next = state.cues[index + 1];
        const end = Math.max(study.loopCue.end || 0, next ? Math.min(next.start, study.loopCue.start + 30) : 0) || study.loopCue.start + 5;
        if (t >= end || t < study.loopCue.start - 1) audioEl.currentTime = study.loopCue.start;
        return;
    }
    const index = cueIndexAt(t);
    if (study.autoPause && study.lastIndex !== null && index === study.lastIndex + 1) {
        state.wantPlaying = false;
        audioEl.pause();
        audioEl.currentTime = state.cues[index].start;
        setStatus('Paused after the line (auto-pause is on). Press play for the next line, or tap the last button on the right to turn auto-pause off.');
    }
    study.lastIndex = index;
}

function updateStudyButtons() {
    $('dock-loop').setAttribute('aria-pressed', String(Boolean(study.loopCue)));
    $('dock-autopause').setAttribute('aria-pressed', String(study.autoPause));
    $('study-follow').setAttribute('aria-pressed', String(study.follow));
    $('study-hide').setAttribute('aria-pressed', String(study.hideTranslation));
    $('study-saved').setAttribute('aria-pressed', String(study.savedOnly));
    document.body.classList.toggle('hide-tr', study.hideTranslation);
    $('transcript-rows').classList.toggle('saved-only', study.savedOnly);
}

// Keeps the line being spoken in view inside the script box only; the page itself never
// moves. Following waits a few seconds after you scroll the box yourself
function followRow(row) {
    if (!row || !study.follow || Date.now() - study.lastUserScroll < 6000) return;
    const box = $('transcript-rows');
    if (!box.clientHeight) return;
    // On a phone the current line always sits in the middle, like a shadowing app
    if (window.matchMedia('(max-width: 1023px)').matches) {
        // A line too tall for the box starts at its top instead of being cut off at both ends
        const top = row.offsetHeight > box.clientHeight - 16 ? row.offsetTop - 8 : row.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
        box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        return;
    }
    const top = row.offsetTop;
    if (top >= box.scrollTop + 8 && top + row.offsetHeight <= box.scrollTop + box.clientHeight - 8) return;
    box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: 'smooth' });
}

// Saved lines are kept on this device per episode, by their time in the episode
function savedKey() {
    const file = state.episodeFile;
    return file ? `${file.name}|${file.size}` : '';
}

function savedTimes() {
    try {
        return JSON.parse(localStorage.getItem('podcast_saved_lines') || '{}')[savedKey()] || [];
    } catch {
        return [];
    }
}

function isSaved(cue) {
    return savedTimes().includes(Number(cue.start.toFixed(1)));
}

function toggleSaved(cue) {
    let all = {};
    try { all = JSON.parse(localStorage.getItem('podcast_saved_lines') || '{}'); } catch { /* starts fresh */ }
    const time = Number(cue.start.toFixed(1));
    const list = new Set(all[savedKey()] || []);
    const saved = !list.has(time);
    if (saved) list.add(time); else list.delete(time);
    all[savedKey()] = [...list];
    localStorage.setItem('podcast_saved_lines', JSON.stringify(all));
    updateSavedCount();
    return saved;
}

function updateSavedCount() {
    const count = savedTimes().length;
    $('saved-count').textContent = count ? String(count) : '';
}

// The dock follows the player; it is checked twice a second, which also catches buffering
function updateDock() {
    const duration = Number.isFinite(audioEl.duration) ? audioEl.duration : 0;
    if (!study.dragging) {
        $('dock-progress').max = String(duration || 0);
        $('dock-progress').value = String(audioEl.currentTime || 0);
    }
    $('dock-time').textContent = formatTime(study.dragging ? Number($('dock-progress').value) : audioEl.currentTime || 0);
    $('dock-duration').textContent = formatTime(duration);
    const shown = study.dragging ? Number($('dock-progress').value) : audioEl.currentTime || 0;
    $('dock-progress').style.setProperty('--played', `${duration ? (shown / duration) * 100 : 0}%`);
    // Playing, or waiting for subtitles before playing: the button offers Pause either way
    const waiting = state.isBuffering && audioEl.paused;
    const playing = !audioEl.paused || waiting;
    $('dock-play').classList.toggle('is-waiting', waiting);
    $('dock-play-icon').textContent = playing ? 'pause' : 'play_arrow';
    $('dock-play').setAttribute('aria-label', playing ? 'Pause' : 'Play');

    updateActivity();
    const preparer = state.preparer;
    const bar = $('prepare-progress-bar');
    if (state.mode === 'prepared' && preparer?.duration) {
        const done = preparer.ranges.reduce((sum, [a, b]) => sum + (b - a), 0);
        bar.style.width = `${Math.min(100, Math.round((done / preparer.duration) * 100))}%`;
    } else if (!preparer) {
        bar.style.width = '0';
    }
}

function setMediaSession(episode) {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: episode.title, artist: episode.show || 'Podcast Study' });
    // The lock screen's skip buttons move by line
    try {
        navigator.mediaSession.setActionHandler('play', () => { if (audioEl.paused) $('dock-play').click(); });
        navigator.mediaSession.setActionHandler('pause', () => { if (!audioEl.paused || state.isBuffering) $('dock-play').click(); });
        navigator.mediaSession.setActionHandler('previoustrack', previousLine);
        navigator.mediaSession.setActionHandler('nexttrack', nextLine);
        try {
            navigator.mediaSession.setActionHandler('seekbackward', (d) => skipBy(-(d.seekOffset || 10)));
            navigator.mediaSession.setActionHandler('seekforward', (d) => skipBy(d.seekOffset || 10));
        } catch { /* not offered on this device */ }
    } catch { /* not every browser has these */ }
}

function updateSettingsSummary() {
    const keys = state.apiKey ? (state.groqKey ? 'Gemini + Groq' : 'Gemini') : 'no key';
    $('settings-summary').textContent = `${state.targetLang.flag} ${state.targetLang.name} · ${state.mode === 'prepared' ? 'Prepared' : 'Live'} · ${keys}`;
    $('stage-lang').textContent = `${state.targetLang.flag} ${state.targetLang.name.replace(/\s*\(.*\)/, '')}`;
    $('keys-badge').innerHTML = state.apiKey
        ? '<span class="text-[#7ee2a8]">Saved</span>'
        : '<span class="text-error">Needed</span>';
}

function openKeySettings() {
    $('settings-panel').open = true;
    $('api-keys').open = true;
    openPanel();
    setTimeout(() => $('api-keys').scrollIntoView({ behavior: 'smooth', block: 'center' }), 250);
}

function setupIssue() {
    // Tapping the chip when a key is missing goes straight to where it's entered
    $('activity').addEventListener('click', () => {
        if ($('activity').classList.contains('is-needs')) openKeySettings();
    });
    const btn = $('issue-btn');
    const pop = $('issue-pop');
    btn.addEventListener('click', (event) => {
        event.stopPropagation();
        pop.hidden = !pop.hidden;
        btn.setAttribute('aria-expanded', String(!pop.hidden));
    });
    document.addEventListener('click', (event) => {
        if (!pop.hidden && !event.target.closest('.issue-wrap')) {
            pop.hidden = true;
            btn.setAttribute('aria-expanded', 'false');
        }
    });
}

function setupStudy() {
    setupIssue();
    applySpeed();
    updateStudyButtons();
    updateSavedCount();
    updateSettingsSummary();
    $('dock-play').addEventListener('click', () => {
        // While waiting for subtitles the episode counts as playing, so this button pauses it
        if (audioEl.paused && !state.isBuffering) {
            if (!audioEl.src) {
                $('episode-picker').open = true;
                openPanel();
                return;
            }
            state.wantPlaying = true;
            audioEl.play().catch(() => {});
        } else {
            // A pause by hand also stops waiting for subtitles
            state.wantPlaying = false;
            state.isBuffering = false;
            clearInterval(state.bufferTimer);
            audioEl.pause();
            setStatus('Paused. Press play to continue.');
        }
        updateDock();
    });
    // A clicked button lets go of the keyboard, so Space can't press it a second time
    document.addEventListener('click', (event) => event.target.closest('button')?.blur());
    $('dock-prev').addEventListener('click', previousLine);
    $('dock-next').addEventListener('click', nextLine);
    $('dock-back10').addEventListener('click', () => skipBy(-10));
    $('dock-fwd10').addEventListener('click', () => skipBy(10));
    $('dock-loop').addEventListener('click', toggleLoop);
    $('dock-speed').addEventListener('click', cycleSpeed);
    $('dock-autopause').addEventListener('click', () => {
        study.autoPause = !study.autoPause;
        localStorage.setItem('podcast_auto_pause', study.autoPause ? 'on' : 'off');
        study.lastIndex = cueIndexAt(audioEl.currentTime);
        updateStudyButtons();
        showToast(study.autoPause ? 'Pauses after each line' : 'Plays straight through', 'info', 'pause_presentation');
    });
    $('study-follow').addEventListener('click', () => {
        study.follow = !study.follow;
        localStorage.setItem('podcast_follow', study.follow ? 'on' : 'off');
        study.lastUserScroll = 0;
        updateStudyButtons();
        followRow(state.highlightedRow);
    });
    $('study-hide').addEventListener('click', () => {
        study.hideTranslation = !study.hideTranslation;
        localStorage.setItem('podcast_hide_translation', study.hideTranslation ? 'on' : 'off');
        document.querySelectorAll('.tr-text.revealed').forEach(el => el.classList.remove('revealed'));
        updateStudyButtons();
    });
    $('study-saved').addEventListener('click', () => {
        study.savedOnly = !study.savedOnly;
        updateStudyButtons();
    });
    // With translations hidden, tapping the subtitle shows it
    $('sub-translation-block').addEventListener('click', () => $('sub-translation').classList.add('revealed'));

    const progress = $('dock-progress');
    progress.addEventListener('input', () => { study.dragging = true; updateDock(); });
    progress.addEventListener('change', () => {
        study.dragging = false;
        audioEl.currentTime = Number(progress.value);
    });
    audioEl.addEventListener('loadedmetadata', () => { applySpeed(); updateDock(); });
    ['play', 'pause', 'timeupdate', 'durationchange'].forEach(type => audioEl.addEventListener(type, updateDock));
    setInterval(updateDock, 500);

    // A scroll by hand pauses following for a few seconds
    ['touchmove', 'wheel'].forEach(type => $('transcript-rows').addEventListener(type, () => { study.lastUserScroll = Date.now(); }, { passive: true }));

    $('open-settings').addEventListener('click', () => (document.body.classList.contains('panel-open') ? closePanel() : openPanel()));
    $('close-panel').addEventListener('click', closePanel);
    $('panel-backdrop').addEventListener('click', closePanel);
    $('stage-episode').addEventListener('click', openPanel);
    $('stage-lang').addEventListener('click', () => {
        openPanel();
        $('target-lang-select').focus();
    });
    window.addEventListener('resize', scheduleFit);
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closePanel(); });

    const spokenSelect = $('spoken-lang-select');
    spokenSelect.value = localStorage.getItem('podcast_spoken') || 'auto';
    spokenSelect.addEventListener('change', () => {
        localStorage.setItem('podcast_spoken', spokenSelect.value);
        // The episode is prepared again in the chosen language
        if (state.episodeFile && state.mode === 'prepared') startPrepared();
    });

    // Pronunciation above lines in languages not written in Latin letters
    const applyReading = () => {
        document.body.classList.toggle('no-reading', !study.reading);
        document.querySelectorAll('.btn-reading-pill').forEach(btn => {
            const isSelected = (btn.dataset.reading === 'on') === study.reading;
            btn.setAttribute('aria-checked', String(isSelected));
            btn.className = `btn-reading-pill px-3 py-2 rounded-lg text-label-sm transition-all cursor-pointer ${isSelected
                ? 'bg-primary-container text-on-primary-container font-bold'
                : 'text-on-surface-variant hover:text-on-surface'}`;
        });
    };
    document.querySelectorAll('.btn-reading-pill').forEach(btn => btn.addEventListener('click', () => {
        study.reading = btn.dataset.reading === 'on';
        localStorage.setItem('podcast_reading', study.reading ? 'on' : 'off');
        applyReading();
    }));
    applyReading();
    // The menu closes after a choice
    document.querySelectorAll('.more-menu-panel button').forEach(btn => btn.addEventListener('click', () => btn.closest('details').open = false));

    // Space, arrows and R for studying on a Mac
    document.addEventListener('keydown', (event) => {
        if (event.target.closest('input, select, textarea')) return;
        if (event.code === 'Space') { event.preventDefault(); $('dock-play').click(); }
        else if (event.key === 'ArrowLeft') previousLine();
        else if (event.key === 'ArrowRight') nextLine();
        else if (event.key === 'j' || event.key === 'J') skipBy(-10);
        else if (event.key === 'l' || event.key === 'L') skipBy(10);
        else if (event.key === 'r' || event.key === 'R') replayLine();
        else if (event.key === 'o' || event.key === 'O') toggleLoop();
    });
}

// The episode opened last time comes back after a reload, without downloading again
async function restoreLastEpisode() {
    if (state.episodes.length) return;
    // Episodes kept on this device are listed in the panel; the one named in the address
    // (?ep=…) opens in this tab. A plain /podcast opens a fresh screen.
    const wanted = new URLSearchParams(location.search).get('ep');
    try {
        const saved = await listEpisodes();
        saved.forEach(e => { e.restored = true; });
        if (!state.episodes.length) state.episodes = saved;
        renderEpisodes();
        const episode = wanted && (saved.find(e => e.id === wanted) || await loadEpisode(wanted));
        if (episode) {
            episode.restored = true;
            selectEpisode(episode);
            setStatus('Episode reopened. Press play to continue.');
        } else {
            if (wanted) history.replaceState(null, '', '/podcast');
            openPanel();
        }
    } catch (err) {
        console.warn('Saved episodes not reopened:', err);
        if (!state.episodes.length) openPanel();
    }
}

// -----------------------------------------------------------------------------
// Initialization
// -----------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
    const select = $('target-lang-select');
    SUPPORTED_LANGUAGES.forEach(lang => select.add(new Option(`${lang.flag} ${lang.name}`, lang.code)));
    select.value = state.targetLang.code;
    select.addEventListener('change', () => {
        state.targetLang = getLanguageByCode(select.value);
        localStorage.setItem('gemini_podcast_lang', state.targetLang.code);
        updateSettingsSummary();
        if (state.mode === 'prepared') startPrepared();
        else if (isSessionActive()) startSubtitles();
    });

    $('folder-input').addEventListener('change', (e) => loadEpisodes(e.target.files));
    $('file-input').addEventListener('change', (e) => loadEpisodes(e.target.files));
    $('link-form').addEventListener('submit', openLink);
    $('link-paste-btn').addEventListener('click', pasteLink);
    if (isAppleMobile) {
        // Folders can't be chosen on iPhone, so only the single-file button is left
        $('folder-button').classList.add('hidden');
        $('file-buttons').classList.replace('grid-cols-2', 'grid-cols-1');
    }
    const whisperSelect = $('whisper-model-select');
    WHISPER_MODELS.forEach(model => whisperSelect.add(new Option(model.label, model.id)));
    whisperSelect.value = state.whisperModel;
    const translationSelect = $('translation-model-select');
    translationSelect.add(new Option('Automatic · fastest available', AUTO_TRANSLATION));
    TRANSLATION_MODELS.forEach(model => translationSelect.add(new Option(model.label, model.id)));
    translationSelect.value = state.translationModel;
    // A new choice starts preparation again; lines made earlier with each choice stay saved
    const onModelChange = () => {
        state.whisperModel = whisperSelect.value;
        state.translationModel = translationSelect.value;
        localStorage.setItem('podcast_whisper_model', state.whisperModel);
        localStorage.setItem('podcast_translation_model', state.translationModel);
        if (state.mode === 'prepared' && state.episodeFile) startPrepared();
    };
    whisperSelect.addEventListener('change', onModelChange);
    translationSelect.addEventListener('change', onModelChange);

    $('groq-key-input').value = state.groqKey;
    $('gemini-key-input').value = state.apiKey;
    if (!state.apiKey) $('api-keys').open = true;
    $('save-keys-btn').addEventListener('click', () => {
        state.groqKey = $('groq-key-input').value.trim();
        state.apiKey = $('gemini-key-input').value.trim();
        localStorage.setItem('groq_api_key', state.groqKey);
        localStorage.setItem('gemini_api_key', state.apiKey);
        if (state.apiKey) $('api-keys').open = false;
        showToast("Keys saved on this device", "success", "key");
        applyMode();
        if (state.mode === 'prepared' && state.episodeFile) startPrepared();
    });

    $('copy-path-btn').addEventListener('click', () => {
        navigator.clipboard.writeText($('podcasts-path').textContent).then(() => showToast("Path copied", "success", "content_copy"));
    });

    // Only one Podcast Study tab plays at a time: starting one pauses the others, so a
    // forgotten tab can't keep talking after you press pause here
    const tabId = Math.random().toString(36).slice(2);
    let tabs = null;
    try { tabs = new BroadcastChannel('podcast-study-player'); } catch { /* older browser */ }
    tabs?.addEventListener('message', (event) => {
        if (event.data?.type === 'playing' && event.data.tab !== tabId && (!audioEl.paused || state.isBuffering)) {
            state.wantPlaying = false;
            state.isBuffering = false;
            clearInterval(state.bufferTimer);
            audioEl.pause();
            setStatus('Paused because another Podcast Study tab started playing.');
            updateDock();
        }
    });

    audioEl.addEventListener('play', () => {
        // Anything that starts the audio without the person asking (a late subtitle answer,
        // a media key the page didn't handle) is stopped at once
        if (!state.wantPlaying) { audioEl.pause(); return; }
        tabs?.postMessage({ type: 'playing', tab: tabId });
        if (state.mode === 'live' && !isSessionActive()) startSubtitles();
        if (state.mode === 'prepared') {
            // Without both keys nothing can be prepared, so the episode just plays and says why
            if (!state.apiKey) {
                state.isBuffering = false;
                setStatus('Playing without subtitles: add your Gemini key in Settings → API keys.');
                $('settings-panel').open = true;
                $('api-keys').open = true;
                openPanel();
                return;
            }
            if (!state.preparer && !state.isStartingPrepared) startPrepared();
            if (hasBufferAhead(START_BUFFER_SECONDS)) {
                state.isBuffering = false;
                showPreparedStatus();
                followPlayhead();
            } else {
                holdForSubtitles();
            }
        }
    });
    // Screen redraws slow down or stop when the window isn't in front, but the player's
    // time updates keep coming, so they move the subtitles along too
    audioEl.addEventListener('timeupdate', () => {
        if (state.mode === 'prepared') {
            renderPreparedAt(audioEl.currentTime);
            studyTick();
        }
    });
    $('script-gap-mode').addEventListener('click', () => {
        const on = localStorage.getItem('podcast_play_through') !== 'on';
        localStorage.setItem('podcast_play_through', on ? 'on' : 'off');
        state.shownCue = null;
        renderPreparedAt(audioEl.currentTime, true);
        if (on && state.isBuffering) resumeIfBuffered();
    });
    audioEl.addEventListener('seeked', () => {
        if (state.mode !== 'prepared') return;
        // Jumped past the written script while playing: wait there until its lines are ready
        if (!audioEl.paused && state.preparer && !hasBufferAhead(STALL_BUFFER_SECONDS)) holdForSubtitles();
        renderPreparedAt(audioEl.currentTime, true);
        study.lastIndex = cueIndexAt(audioEl.currentTime);
        resumeIfBuffered();
    });
    audioEl.addEventListener('ended', () => { state.wantPlaying = false; });
    audioEl.addEventListener('ended', () => { if (state.mode === 'live') stopSubtitles(); });
    ['play', 'pause', 'ended'].forEach(type => audioEl.addEventListener(type, updateWakeLock));
    document.addEventListener('visibilitychange', updateWakeLock);

    document.querySelectorAll('.btn-focus-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            state.focus = btn.getAttribute('data-focus');
            applyFocus();
        });
    });
    applyFocus();

    $('btn-copy-log').addEventListener('click', copyTranscript);
    $('btn-export-md').addEventListener('click', downloadTranscript);
    // Clearing in Prepared mode starts the preparation over, since lines are kept by time
    $('btn-clear-log').addEventListener('click', () => (state.mode === 'prepared' ? startPrepared({ forget: true }) : clearTranscript()));

    document.querySelectorAll('.btn-mode-pill').forEach(btn => {
        btn.addEventListener('click', () => selectMode(btn.getAttribute('data-mode')));
    });
    applyMode();
    setupStudy();
    restoreLastEpisode();
});

function applyMode() {
    localStorage.setItem('gemini_podcast_mode', state.mode);
    $('prepared-models').classList.toggle('hidden', state.mode !== 'prepared');
    document.querySelectorAll('.btn-mode-pill').forEach(btn => {
        const isSelected = btn.getAttribute('data-mode') === state.mode;
        btn.setAttribute('aria-checked', String(isSelected));
        btn.className = `btn-mode-pill px-3 py-2 rounded-lg text-label-sm transition-all cursor-pointer ${isSelected
            ? 'bg-primary-container text-on-primary-container font-bold'
            : 'text-on-surface-variant hover:text-on-surface'}`;
    });
    if ($('settings-summary')) updateSettingsSummary();
    // Without a Groq key, Gemini does the listening too, so the Whisper choice doesn't apply
    const whisperSelect = $('whisper-model-select');
    whisperSelect.disabled = !state.groqKey;
    whisperSelect.title = state.groqKey ? '' : 'Add a Groq key to use Whisper';
    whisperSelect.classList.toggle('opacity-50', !state.groqKey);
    $('mode-hint').textContent = state.mode !== 'prepared'
        ? 'Live (the old method): streams the audio to the Gemini Live API as it plays, a few seconds behind. Uses your own key from the Live page.'
        : state.groqKey
        ? 'Prepared: Groq Whisper transcribes the file with timestamps, then Gemini translates each line. Much faster than real time, and each line appears as it is spoken.'
        : 'Prepared: Gemini listens to the episode a few minutes ahead, writes each line with its time and translates it. Press play; the first lines take about half a minute. (Whisper is off until you add a Groq key.)';
}

function selectMode(mode) {
    if (mode === state.mode) return;
    stopSubtitles();
    stopPrepared();
    state.mode = mode;
    applyMode();
    clearTranscript();
    if (state.mode === 'prepared') startPrepared();
    else if (!audioEl.paused) startSubtitles();
    else setStatus('Press play to start subtitles. They follow the audio a few seconds behind.');
}
