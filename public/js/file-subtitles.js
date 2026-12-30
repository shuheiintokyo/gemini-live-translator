// File Subtitles: transcribes an episode file with Groq Whisper, then translates the
// lines with Gemini's regular API. The browser calls both directly with the keys saved
// on this device. Pieces are processed from where you're listening until the episode is done
import { SAMPLE_RATE, encodeWav, findQuietCut } from './episode-audio.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
// Choices shown on the Podcast page. Groq lists v3 with fewer errors (10.3% vs 12%)
// and turbo as faster and cheaper, and recommends turbo for multilingual use
export const WHISPER_MODELS = [
    { id: 'whisper-large-v3-turbo', label: 'Fast · Whisper v3 Turbo' },
    { id: 'whisper-large-v3', label: 'More accurate · Whisper v3' }
];
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// Fast first. Translating text needs little reasoning, so each uses its lowest thinking
// level; if one is overloaded or out of free quota, the next one is tried
export const TRANSLATION_MODELS = [
    { id: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', label: 'Gemini 3.5 Flash-Lite · fastest' },
    { id: 'gemini-3.6-flash', thinkingLevel: 'minimal', label: 'Gemini 3.6 Flash' },
    { id: 'gemini-3.8-flash', thinkingLevel: 'low', label: 'Gemini 3.8 Flash · newest' }
];
// "auto" tries the models above in order; any other value uses only that model
export const AUTO_TRANSLATION = 'auto';
const REQUEST_TIMEOUT_MS = 90000;
// Translating a few dozen lines normally takes seconds; a model that hangs longer is
// given up on so the next one is tried instead of waiting the full 90 s
const TRANSLATION_TIMEOUT_MS = 30000;

// About 4 minutes per piece: 16kHz mono WAV is 32 KB a second, so a piece is under 8 MB,
// well inside Groq's 25 MB free-tier limit. The first piece is short so playback starts sooner
const PIECE_SECONDS = { min: 200, max: 240 };
const FIRST_PIECE_SECONDS = { min: 20, max: 30 };
// Without Groq, Gemini both listens and translates, which takes about as long as the audio
// itself. Shorter pieces, two at a time, keep it ahead of the player
// About a minute each: Gemini's line timings drift over long clips, so shorter clips keep
// the script in step with the audio
const GEMINI_PIECE_SECONDS = { min: 45, max: 60 };
const GEMINI_PARALLEL = 3;
// The very first Gemini piece is short, so the first lines come back within seconds
const GEMINI_FIRST_PIECE_SECONDS = { min: 10, max: 15 };
// Groq's free tier allows about 20 transcriptions a minute, so pieces start at least this
// far apart and the limit isn't hit in the first place
const MIN_GAP_BETWEEN_PIECES_MS = 3200;
// Longer waits than this stop processing with a message instead of waiting silently
const MAX_RATE_LIMIT_WAIT_SECONDS = 90;
const MAX_ATTEMPTS = 4;
const IDLE_CHECK_MS = 1000;

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export function formatDuration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
}

class ServiceError extends Error {
    constructor(status, message, retryAfter = null) {
        super(message || `Request failed (${status})`);
        Object.assign(this, { status, retryAfter });
    }
}

// Gemini's error: its text, how long it asks us to wait, and whether the daily allowance is used up
async function geminiError(response) {
    let parsed = null;
    try { parsed = await response.json(); } catch { /* no JSON */ }
    const details = parsed?.error?.details || [];
    const delay = details.find(d => d.retryDelay)?.retryDelay;
    const err = new ServiceError(response.status, String(parsed?.error?.message || '').split('\n')[0].slice(0, 200), delay ? Math.ceil(parseFloat(delay)) : null);
    err.daily = /PerDay/i.test(JSON.stringify(details));
    return err;
}

// A provider's own error text, short enough for the status line
async function providerMessage(response) {
    try {
        const parsed = await response.json();
        return String(parsed.error?.message || parsed.message || '').split('\n')[0].slice(0, 200);
    } catch {
        return '';
    }
}

async function transcribeWithGroq(apiKey, wavBuffer, model) {
    const form = new FormData();
    form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'piece.wav');
    form.append('model', model);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    const response = await fetch(GROQ_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
        // Groq's retry-after header may not be readable from a browser, so it's optional
        throw new ServiceError(response.status, await providerMessage(response), Number(response.headers.get('retry-after')) || null);
    }
    const data = await response.json();
    return {
        // Groq doesn't document a language field, so it's only used when present
        language: data.language || null,
        segments: (data.segments || [])
            .map(segment => ({ start: Number(segment.start), end: Number(segment.end), text: String(segment.text || '').trim() }))
            .filter(segment => segment.text && Number.isFinite(segment.start))
    };
}

function buildTranslationPrompt(lines, targetLanguage, sourceLanguage) {
    return `Translate these subtitle lines${sourceLanguage ? ` from ${sourceLanguage}` : ''} into ${targetLanguage}.
They are consecutive lines from one podcast, so use the surrounding lines for context.
Translate each line on its own, keeping its meaning and a natural subtitle style. Keep names, numbers and amounts exact.
If a line is already in ${targetLanguage}, repeat it unchanged. Every translation must be written in ${targetLanguage}, even when nearby lines are in other languages (English, Spanish and so on).
If the spoken language is not written in the Latin alphabet (for example Chinese, Japanese, Korean, Arabic, Hebrew, Georgian, Thai or Russian), also give "reading": how the ORIGINAL line (the spoken words, never the translation) is pronounced, in Latin letters (pinyin with tone marks for Mandarin, Jyutping with tone numbers for Cantonese, Hepburn for Japanese, Revised Romanization for Korean, a standard transliteration otherwise). For languages written in Latin letters, leave "reading" out.
Speed matters more than polish: keep it quick and simple.
Return only JSON in this shape: {"translations": [{"id": <the line's id>, "text": "<translation>", "reading": "<pronunciation of the original line, only when asked for above>"}]}, one entry per line, in the same order.

Lines:
${JSON.stringify(lines)}`;
}

async function translateWithGemini(apiKey, lines, targetLanguage, sourceLanguage, modelChoice) {
    const models = modelChoice === AUTO_TRANSLATION
        ? TRANSLATION_MODELS
        : TRANSLATION_MODELS.filter(model => model.id === modelChoice);
    let lastError = null;
    for (const model of models) {
        try {
            const response = await fetch(`${GEMINI_API_BASE}/${model.id}:generateContent?key=${encodeURIComponent(apiKey)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(TRANSLATION_TIMEOUT_MS),
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: buildTranslationPrompt(lines, targetLanguage, sourceLanguage) }] }],
                    generationConfig: {
                        responseMimeType: 'application/json',
                        temperature: 0.2,
                        thinkingConfig: { thinkingLevel: model.thinkingLevel }
                    }
                })
            });
            if (!response.ok) throw await geminiError(response);
            const data = await response.json();
            const text = (data.candidates?.[0]?.content?.parts || []).map(part => part.text || '').join('');
            const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
            return (Array.isArray(parsed) ? parsed : parsed.translations || [])
                .map(item => ({ id: Number(item.id), text: String(item.text || '').trim(), reading: String(item.reading || '').trim() }));
        } catch (err) {
            lastError = err;
            console.warn('Translation failed:', model.id, err.status || err.name, err.message);
            // A wrong key or rejected request won't work with another model either
            if ([400, 401, 403].includes(err.status)) break;
        }
    }
    throw lastError;
}

// Without a Groq key, Gemini listens to each piece itself: it writes the lines with their
// times and translates them in the same answer. Times are less exact than Whisper's
function wavToBase64(wavBuffer) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([wavBuffer], { type: 'audio/wav' }));
    });
}

// Cantonese is written as it is spoken (嘅、咗、唔、係、佢…), not turned into Mandarin
function spokenHint(spokenLanguage) {
    if (spokenLanguage === 'Cantonese') return '\nThe speech is in Cantonese. Write it as spoken Cantonese in traditional Chinese characters, keeping Cantonese words such as 嘅、咗、唔、係、佢、喺、啲, and do not turn it into Mandarin. Its reading is Jyutping with tone numbers.';
    if (spokenLanguage) return `\nThe speech is in ${spokenLanguage}.`;
    return '';
}

function buildListenPrompt(seconds, targetLanguage, spokenLanguage) {
    return `This is a ${Math.round(seconds)}-second clip from a podcast.${spokenHint(spokenLanguage)}
Write down everything that is said, in the language it is spoken, as subtitle lines of one sentence or a short phrase each (about two TV subtitle lines at most).
For each line give its start and end time in seconds from the start of this clip, as numbers with one decimal place: the moment the first word begins and the last word ends, as exactly as you can. Translate each line into ${targetLanguage}: "translation" must always be written in ${targetLanguage}, never in the spoken language or in another form of Chinese. Keep names, numbers and amounts exact.
If the spoken language is not written in the Latin alphabet (for example Chinese, Japanese, Korean, Arabic, Hebrew, Georgian, Thai or Russian), also give "reading": how the ORIGINAL line (the spoken words, never the translation) is pronounced, in Latin letters (pinyin with tone marks for Mandarin, Jyutping with tone numbers for Cantonese, Hepburn for Japanese, Revised Romanization for Korean, a standard transliteration otherwise). For languages written in Latin letters, leave "reading" out.
If nobody speaks, return an empty list. Speed matters more than polish: keep it quick and simple.
Return only JSON in this shape: {"language": "<language spoken, in English>", "lines": [{"start": 0.0, "end": 3.2, "text": "<what was said>", "translation": "<translation>", "reading": "<pronunciation of the original line, only when asked for above>"}]}`;
}

async function listenWithGemini(apiKey, wavBuffer, seconds, targetLanguage, modelChoice, spokenLanguage) {
    // Listening to audio is slow, so "automatic" tries the fastest model first here
    const models = modelChoice === AUTO_TRANSLATION
        ? [...TRANSLATION_MODELS].sort((a, b) => Number(b.label.includes('fastest')) - Number(a.label.includes('fastest')))
        : TRANSLATION_MODELS.filter(model => model.id === modelChoice);
    const audio = await wavToBase64(wavBuffer);
    let lastError = null;
    for (const model of models) {
        try {
            const response = await fetch(`${GEMINI_API_BASE}/${model.id}:generateContent?key=${encodeURIComponent(apiKey)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2),
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [
                        { inlineData: { mimeType: 'audio/wav', data: audio } },
                        { text: buildListenPrompt(seconds, targetLanguage, spokenLanguage) }
                    ] }],
                    generationConfig: {
                        responseMimeType: 'application/json',
                        temperature: 0.1,
                        thinkingConfig: { thinkingLevel: model.thinkingLevel }
                    }
                })
            });
            if (!response.ok) throw await geminiError(response);
            const data = await response.json();
            const text = (data.candidates?.[0]?.content?.parts || []).map(part => part.text || '').join('');
            const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
            const lines = (Array.isArray(parsed) ? parsed : parsed.lines || [])
                .map(line => ({
                    start: Number(line.start),
                    end: Number(line.end),
                    text: String(line.text || '').trim(),
                    translation: String(line.translation || '').trim(),
                    reading: String(line.reading || '').trim()
                }))
                .filter(line => line.text && Number.isFinite(line.start))
                .sort((a, b) => a.start - b.start);
            return { language: parsed.language || null, lines };
        } catch (err) {
            lastError = err;
            console.warn('Gemini listening failed:', model.id, err.status || err.name, err.message);
            if ([400, 401, 403].includes(err.status)) break;
        }
    }
    throw lastError;
}

// Korean letters next to Japanese kana or Chinese characters in one line: Whisper has
// mixed two languages together
function looksGarbled(text) {
    return /[\uac00-\ud7af]/.test(text) && (/[\u3040-\u30ff]/.test(text) || /[\u4e00-\u9fff]{2,}/.test(text));
}

// Whether a translation is written in the script its language uses (only checked for
// languages whose script is easy to tell apart; others always pass)
function looksLike(targetLanguage, text) {
    if (!text.trim()) return false;
    // Japanese sentences almost always have kana; only a very short line (a name, a
    // number) may be all kanji or digits
    if (/Japanese/i.test(targetLanguage)) return /[\u3040-\u30ff]/.test(text) || (text.length <= 8 && !/[A-Za-z]{3,}|[\uac00-\ud7af]/.test(text));
    if (/Korean/i.test(targetLanguage)) return /[\uac00-\ud7af]/.test(text);
    if (/English|French|German|Spanish|Italian|Portuguese|Lithuanian/i.test(targetLanguage)) return !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{3,}/.test(text);
    return true;
}

// Gemini's start times can be a second or so off. A start is moved to where the voice
// actually begins nearby: the quietest moment within a second before it, then the first
// rise in loudness after that
function snapToSpeechStart(samples, seconds) {
    const frame = Math.round(SAMPLE_RATE * 0.03);
    const at = Math.round(seconds * SAMPLE_RATE);
    const from = Math.max(0, at - SAMPLE_RATE);
    const to = Math.min(samples.length - frame, at + Math.round(SAMPLE_RATE * 0.6));
    if (to <= from) return seconds;
    const level = (i) => { let sum = 0; for (let j = i; j < i + frame; j += 4) sum += samples[j] * samples[j]; return sum; };
    let quietest = from, quietLevel = Infinity;
    for (let i = from; i < to; i += frame) {
        const value = level(i);
        if (value < quietLevel) { quietLevel = value; quietest = i; }
    }
    for (let i = quietest; i < to; i += frame) {
        if (level(i) > quietLevel * 6 + 1e-6) return Math.max(0, (i - frame) / SAMPLE_RATE);
    }
    return seconds;
}

// Saved lines from before a fix may have translations in the wrong language; those are
// translated again in small batches. Returns how many lines were fixed
export async function fixSavedTranslations(apiKey, cues, targetLanguage, modelChoice, onFixed) {
    const wrong = cues.filter(cue => cue.original && !looksLike(targetLanguage, cue.translation || ''));
    let fixed = 0;
    for (let i = 0; i < wrong.length; i += 40) {
        const batch = wrong.slice(i, i + 40);
        try {
            const result = await translateWithGemini(apiKey, batch.map((cue, id) => ({ id, text: cue.original })), targetLanguage, '', modelChoice);
            result.forEach(item => { if (item.text && batch[item.id]) { batch[item.id].translation = item.text; fixed++; } });
            onFixed(batch);
            // A short break between batches stays inside the free tier's per-minute limit
            await wait(4000);
        } catch (err) {
            console.warn('Fixing saved translations failed:', err.status, err.message);
            break;
        }
    }
    return fixed;
}

export class FileSubtitlePipeline {
    // savedRanges are parts already done earlier (kept on this device), which are skipped
    constructor({ groqKey, geminiKey, whisperModel, translationModel, loadSamples, targetLang, getPlayhead, onCues, onLanguage, onStatus, onTiming, onError, savedRanges = [], spokenLanguage = '', knownDuration = 0, onDone = () => {} }) {
        Object.assign(this, { groqKey, geminiKey, whisperModel, translationModel, loadSamples, targetLang, getPlayhead, onCues, onLanguage, onStatus, onTiming, onError, spokenLanguage, knownDuration, onDone });
        if (spokenLanguage) this.sourceLanguage = spokenLanguage;
        this.ranges = savedRanges.map(range => [...range]);
        // Whisper writes Cantonese as Mandarin, so Gemini listens to Cantonese episodes
        this.useGroq = Boolean(this.groqKey) && spokenLanguage !== 'Cantonese';
        this.pending = [];
        this.stopped = false;
        // The player already knows the length, so saved parts count as ready while decoding
        this.duration = knownDuration || 0;
        this.sourceLanguage = '';
        this.lastPieceStartedAt = 0;
        // Processing time, so this method can be compared with the old live one
        this.timing = { audioSeconds: 0, transcribeMs: 0, translateMs: 0, startedAt: 0, reported: false };
    }

    stop() {
        this.stopped = true;
    }

    // Seconds ready without a break from this time on (the whole rest at the very end)
    bufferedAhead(seconds) {
        if (!this.duration) return 0;
        const end = this.nextStart(seconds);
        return end >= this.duration - 0.5 ? Infinity : end - seconds;
    }

    preparedFraction() {
        if (!this.duration) return 0;
        return Math.min(this.ranges.reduce((sum, [start, end]) => sum + (end - start), 0) / this.duration, 1);
    }

    // With withPending, parts being worked on now are skipped too
    nextStart(position, withPending = false) {
        const ranges = withPending ? [...this.ranges, ...this.pending] : this.ranges;
        let moved = true;
        while (moved) {
            moved = false;
            for (const [start, end] of ranges) {
                if (position >= start - 0.5 && position < end) {
                    position = end;
                    moved = true;
                }
            }
        }
        return position;
    }

    async run() {
        // Everything already prepared and saved: the episode isn't decoded again at all.
        // Decoding a long episode takes a lot of memory, which can make the player sluggish
        if (this.knownDuration && this.nextStart(0) >= this.knownDuration - 1) {
            this.duration = this.knownDuration;
            this.reportFinished();
            this.onDone();
            return;
        }
        let samples;
        try {
            this.onStatus('Reading the episode…');
            samples = await this.loadSamples();
        } catch (err) {
            console.error("Could not decode the episode:", err);
            if (!this.stopped) this.onError("This episode couldn't be read. Switch to Live mode instead.");
            return;
        }
        this.duration = samples.length / SAMPLE_RATE;
        this.timing.startedAt = performance.now();

        let failed = false;
        const failures = new Map();
        let retryAt = 0;
        while (!this.stopped && !failed) {
            // After a part failed (Gemini busy, a timeout), everything waits a little, then tries again
            if (Date.now() < retryAt) {
                await wait(500);
                continue;
            }
            // Decided each time, since Gemini takes over if Groq's hourly limit runs out
            const parallel = this.useGroq ? 1 : GEMINI_PARALLEL;
            const longPiece = this.useGroq ? PIECE_SECONDS : GEMINI_PIECE_SECONDS;
            // After a jump to an unwritten part, that part starts at once, even if the
            // parts already being written are still busy
            const playhead = this.getPlayhead();
            const jumpedAhead = this.duration && this.nextStart(playhead, true) === playhead && playhead < this.duration - 0.5;
            if (this.pending.length >= parallel + (jumpedAhead ? 1 : 0)) {
                await wait(200);
                continue;
            }
            // Onward from where you're listening first, then any part skipped earlier
            let start = this.nextStart(this.getPlayhead(), true);
            if (start >= this.duration - 0.5) start = this.nextStart(0, true);
            if (start >= this.duration - 0.5) {
                // Parts skipped because Gemini kept failing get one more try at the end
                if (!this.pending.length && this.skipped?.length) {
                    const [skipStart, skipEnd] = this.skipped.shift();
                    this.ranges = this.ranges.filter(([a, b]) => !(a === skipStart && b === skipEnd));
                    failures.set(skipStart.toFixed(1), 3);
                    retryAt = Date.now() + 60000;
                    continue;
                }
                if (!this.pending.length) {
                    // All done: the decoded audio is let go so it no longer uses memory
                    this.reportFinished();
                    this.onDone();
                    return;
                }
                await wait(IDLE_CHECK_MS);
                continue;
            }

            const startSample = Math.floor(start * SAMPLE_RATE);
            const continuesDone = [...this.ranges, ...this.pending].some(([, end]) => Math.abs(end - start) < 0.01);
            const endSample = findQuietCut(samples, startSample, continuesDone ? longPiece : (this.useGroq ? FIRST_PIECE_SECONDS : GEMINI_FIRST_PIECE_SECONDS));
            const end = endSample / SAMPLE_RATE;

            const range = [start, end];
            this.pending.push(range);
            this.processPiece(samples.subarray(startSample, endSample), start, end).then(ok => {
                this.pending = this.pending.filter(item => item !== range);
                if (ok || this.stopped) return;
                // A wrong key or the day's limit: trying again won't help today
                if (this.permanentFailure) {
                    failed = true;
                    return;
                }
                // Otherwise the part is tried again after a pause; a part that keeps failing
                // is skipped (left without lines), so playback never waits on it forever
                const key = start.toFixed(1);
                const count = (failures.get(key) || 0) + 1;
                failures.set(key, count);
                if (count >= 3) {
                    this.ranges.push([start, end]);
                    if (count === 3) (this.skipped = this.skipped || []).push([start, end]);
                    this.onCues([], [start, end]);
                    this.onError(`The script for ${formatDuration(start)}–${formatDuration(end)} couldn't be written (Gemini kept failing), so that part is skipped.`);
                } else {
                    retryAt = Date.now() + 30000 * count;
                    this.onStatus(`Gemini couldn't write ${formatDuration(start)}–${formatDuration(end)}; trying again in ${30 * count} s.`);
                }
            });
            // The next piece starts after a short gap, so the first lines come back first
            await wait(parallel > 1 ? 800 : 0);
        }
    }

    async processPiece(pieceSamples, start, end) {
        const percent = Math.round(this.preparedFraction() * 100);
        const sinceLast = performance.now() - this.lastPieceStartedAt;
        if (sinceLast < MIN_GAP_BETWEEN_PIECES_MS) await wait(MIN_GAP_BETWEEN_PIECES_MS - sinceLast);
        this.lastPieceStartedAt = performance.now();

        const wav = encodeWav(pieceSamples);
        let segments;
        let translations = new Map();
        let readings = new Map();
        // Groq's free plan allows about 30 minutes of audio an hour; when that runs out,
        // Gemini listens instead, without stopping
        let transcript = null;
        const transcribeStarted = performance.now();
        if (this.useGroq) {
            this.onStatus(`Transcribing ${formatDuration(start)}–${formatDuration(end)} with ${this.whisperModel} (${percent}% done)…`);
            try {
                transcript = await transcribeWithGroq(this.groqKey, wav, this.whisperModel);
            } catch (err) {
                if (err.status === 429) {
                    this.useGroq = false;
                    this.onStatus("Groq's free hourly limit is used up, so Gemini takes over…");
                } else {
                    transcript = await this.callWithRetries('Groq', () => transcribeWithGroq(this.groqKey, wav, this.whisperModel));
                    if (!transcript) return false;
                }
            }
        }
        // When a piece mixes languages (an interview in another language inside a Korean
        // show, say), Whisper can garble the lines that follow into a mix of scripts.
        // Gemini follows language switches better, so it listens to that piece instead
        if (transcript && transcript.segments.some(segment => looksGarbled(segment.text))) {
            console.warn('Whisper mixed up the languages in this piece; Gemini listens instead');
            transcript = null;
        }
        if (this.useGroq && transcript) {
            this.timing.transcribeMs += performance.now() - transcribeStarted;
            if (transcript.language && !this.sourceLanguage) {
                this.sourceLanguage = transcript.language;
                this.onLanguage(transcript.language);
            }
            segments = transcript.segments;

            const lines = segments.map((segment, id) => ({ id, text: segment.text }));
            if (lines.length) {
                this.onStatus(`Translating ${lines.length} lines with Gemini (${percent}% done)…`);
                const translateStarted = performance.now();
                const translated = await this.callWithRetries('Gemini', () => translateWithGemini(this.geminiKey, lines, this.targetLang.name, this.sourceLanguage, this.translationModel));
                if (!translated) return false;
                this.timing.translateMs += performance.now() - translateStarted;
                translations = new Map(translated.map(item => [item.id, item.text]));
                readings = new Map(translated.map(item => [item.id, item.reading]));
            }
        } else {
            this.onStatus(`Gemini is listening to ${formatDuration(start)}–${formatDuration(end)} and translating (${percent}% done)…`);
            const listenStarted = performance.now();
            const heard = await this.callWithRetries('Gemini', () => listenWithGemini(this.geminiKey, wav, end - start, this.targetLang.name, this.translationModel, this.spokenLanguage));
            if (!heard) return false;
            this.timing.transcribeMs += performance.now() - listenStarted;
            if (heard.language && !this.sourceLanguage) {
                this.sourceLanguage = heard.language;
                this.onLanguage(heard.language);
            }
            // Gemini sometimes stops writing partway through a clip, leaving a gap in the
            // script. A clip whose lines end well before the clip does is asked for once more
            const pieceLength = end - start;
            const lastEnd = Math.max(0, ...heard.lines.map(line => Number(line.end) || Number(line.start) || 0));
            const key = start.toFixed(1);
            this.thinTries = this.thinTries || new Map();
            if (pieceLength > 20 && lastEnd < pieceLength * 0.7 && !this.thinTries.get(key)) {
                this.thinTries.set(key, true);
                console.warn(`Gemini wrote lines only up to ${lastEnd.toFixed(0)} s of a ${pieceLength.toFixed(0)} s clip; asking again`);
                const again = await this.callWithRetries('Gemini', () => listenWithGemini(this.geminiKey, wav, pieceLength, this.targetLang.name, this.translationModel, this.spokenLanguage));
                const againEnd = again ? Math.max(0, ...again.lines.map(line => Number(line.end) || Number(line.start) || 0)) : 0;
                if (again && againEnd > lastEnd) heard.lines = again.lines;
            }
            segments = heard.lines;
            translations = new Map(heard.lines.map((line, id) => [id, line.translation]));
            readings = new Map(heard.lines.map((line, id) => [id, line.reading]));
        }

        // A translation left in the wrong script (e.g. Chinese instead of Japanese) is
        // translated again from the text, so the target language is always shown
        const wrong = segments.map((segment, id) => ({ id, text: segment.text }))
            .filter(line => line.text && !looksLike(this.targetLang.name, translations.get(line.id) || ''));
        if (wrong.length) {
            try {
                const fixed = await translateWithGemini(this.geminiKey, wrong, this.targetLang.name, this.sourceLanguage, this.translationModel);
                fixed.forEach(item => { if (item.text) translations.set(item.id, item.text); });
            } catch (err) {
                console.warn('Translating again failed:', err.status, err.message);
            }
        }

        // Whisper sometimes gives a time just past the end of the piece; keeping each line
        // inside its piece stops it overlapping the next piece's lines
        const pieceLength = end - start;
        segments.forEach(segment => { segment.start = snapToSpeechStart(pieceSamples, segment.start); });
        const cues = segments.map((segment, id) => ({
            start: start + Math.min(Math.max(0, segment.start), pieceLength - 0.5),
            end: start + Math.min(pieceLength, Math.max(segment.end, segment.start + 0.5)),
            original: segment.text,
            translation: translations.get(id) || '',
            reading: readings.get(id) || ''
        }));
        this.ranges.push([start, end]);
        this.timing.audioSeconds += end - start;
        this.onCues(cues);
        this.reportTiming();
        return true;
    }

    async callWithRetries(service, request) {
        let rateWaits = 0;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS && !this.stopped; attempt++) {
            try {
                return await request();
            } catch (err) {
                console.warn(`${service} request failed:`, err.status, err.message);
                // A wrong key or rejected request: waiting won't help
                if ([401, 403].includes(err.status)) {
                    this.permanentFailure = true;
                    this.onError(`Your ${service} API key was refused (${err.message}). Check it under "API keys" on the left.`);
                    return null;
                }
                if ([400, 404, 413].includes(err.status)) {
                    this.onError(`${service}: ${err.message}`);
                    return null;
                }
                if (err.status === 429 && err.daily) {
                    this.permanentFailure = true;
                    this.onError(`${service}'s free daily limit is used up for today. It resets at 17:00 Japan time (midnight in California); the lines made so far stay saved, so press play again then and it carries on.`);
                    return null;
                }
                // A per-minute limit: wait as long as asked and keep going, without counting it as a failure
                if ([500, 502, 503, 504].includes(err.status) && service === 'Gemini' && rateWaits < 15) {
                    rateWaits++;
                    attempt--;
                    await this.countdown(Math.min(15 * rateWaits, 60), 'Short pause: Gemini is busy.');
                    continue;
                }
                if (err.status === 429 && service === 'Gemini' && rateWaits < 15) {
                    rateWaits++;
                    attempt--;
                    await this.countdown(Math.min(err.retryAfter || 30, MAX_RATE_LIMIT_WAIT_SECONDS), 'Short pause before the next lines.');
                    continue;
                }
                if (err.status === 429) {
                    const waitSeconds = err.retryAfter || 20 * attempt;
                    if (waitSeconds > MAX_RATE_LIMIT_WAIT_SECONDS || attempt === MAX_ATTEMPTS) {
                        this.onError(`${service}'s free-tier limit was reached (${err.message || 'too many requests'}). Try again later, or switch to Live mode.`);
                        return null;
                    }
                    await this.countdown(waitSeconds, `${service}'s free-tier limit was reached (${err.message || 'too many requests'}).`);
                    continue;
                }
                const reason = err.name === 'TimeoutError' ? `no answer within ${REQUEST_TIMEOUT_MS / 1000} seconds` : err.message;
                if (attempt === MAX_ATTEMPTS) {
                    this.onError(`${service} failed (${reason}). Try again later, or switch to Live mode.`);
                    return null;
                }
                await this.countdown(3 * attempt, `${service} failed (${reason}).`);
            }
        }
        return null;
    }

    async countdown(seconds, reason) {
        for (let left = Math.ceil(seconds); left > 0 && !this.stopped; left--) {
            this.onStatus(`${reason} Continuing in ${left} s…`);
            await wait(1000);
        }
    }

    reportTiming() {
        const { audioSeconds, transcribeMs, translateMs, startedAt } = this.timing;
        const elapsed = (performance.now() - startedAt) / 1000;
        const speed = elapsed > 0 ? Math.round(audioSeconds / elapsed) : 0;
        this.onTiming(`Processed ${formatDuration(audioSeconds)} of audio in ${formatDuration(elapsed)} (${speed}× faster than real time). `
            + `Transcription ${formatDuration(transcribeMs / 1000)} · translation ${formatDuration(translateMs / 1000)}.`);
    }

    reportFinished() {
        if (this.timing.reported) return;
        this.timing.reported = true;
        const elapsed = (performance.now() - this.timing.startedAt) / 1000;
        this.onStatus('Subtitles are ready for the whole episode.');
        if (this.timing.audioSeconds > 0) {
            const speed = Math.round(this.timing.audioSeconds / Math.max(elapsed, 1));
            this.onTiming(`Whole episode done: ${formatDuration(this.timing.audioSeconds)} of audio processed in ${formatDuration(elapsed)} (${speed}× faster than real time). `
                + `Live mode needs the full ${formatDuration(this.duration)}, since it works as the audio plays.`);
        }
    }
}
