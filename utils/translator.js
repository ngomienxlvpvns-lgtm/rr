const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const {
    getVoiceConnection,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    StreamType
} = require('@discordjs/voice');

const LANG_FILE = path.join(__dirname, '..', 'translate_config.json');

const SUPPORTED_LANGUAGES = [
    { label: 'Tiếng Việt', code: 'vi', flag: '🇻🇳' },
    { label: 'English', code: 'en', flag: '🇺🇸' },
    { label: '日本語 (Nhật)', code: 'ja', flag: '🇯🇵' },
    { label: '한국어 (Hàn)', code: 'ko', flag: '🇰🇷' },
    { label: '中文 (Trung)', code: 'zh-CN', flag: '🇨🇳' },
    { label: 'ภาษาไทย (Thái)', code: 'th', flag: '🇹🇭' }
];

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_SIZE = 500;
const translateCache = new Map();

const MIN_GAP_MS = 650;
let queueTail = Promise.resolve();
let lastRequestAt = 0;

// Quản lý AudioPlayer và hàng đợi đọc TTS theo từng guild
const guildPlayers = new Map();
const guildTtsQueues = new Map();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getCachedTranslation(cacheKey) {
    const entry = translateCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() - entry.savedAt > CACHE_TTL_MS) {
        translateCache.delete(cacheKey);
        return null;
    }
    return entry.value;
}

function setCachedTranslation(cacheKey, value) {
    if (translateCache.size >= MAX_CACHE_SIZE) {
        const oldestKey = translateCache.keys().next().value;
        if (oldestKey) translateCache.delete(oldestKey);
    }
    translateCache.set(cacheKey, { value, savedAt: Date.now() });
}

function loadTranslateConfig() {
    if (!fs.existsSync(LANG_FILE)) {
        fs.writeFileSync(LANG_FILE, JSON.stringify({ channels: {} }, null, 2), 'utf8');
        return { channels: {} };
    }
    try {
        const raw = fs.readFileSync(LANG_FILE, 'utf8').trim();
        if (!raw) return { channels: {} };
        const parsed = JSON.parse(raw);
        return {
            channels: parsed && typeof parsed.channels === 'object' ? parsed.channels : {}
        };
    } catch {
        return { channels: {} };
    }
}

function saveTranslateConfig(config) {
    const tmp = `${LANG_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
    fs.renameSync(tmp, LANG_FILE);
}

function setChannelTargetLang(channelId, targetLang) {
    const cfg = loadTranslateConfig();
    if (!cfg.channels[channelId]) {
        cfg.channels[channelId] = { targetLang };
    } else {
        cfg.channels[channelId].targetLang = targetLang;
    }
    saveTranslateConfig(cfg);
}

function getChannelTargetLang(channelId) {
    const cfg = loadTranslateConfig();
    return cfg.channels[channelId]?.targetLang || 'vi';
}

function getLangLabel(code) {
    const found = SUPPORTED_LANGUAGES.find(x => x.code === code);
    return found ? `${found.flag} ${found.label} (\`${found.code}\`)` : `\`${code}\``;
}

async function fetchFromGoogleEndpoint(cleanText, targetLang, clientParam) {
    const url =
        `https://translate.googleapis.com/translate_a/single` +
        `?client=${encodeURIComponent(clientParam)}` +
        `&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(cleanText)}`;

    const res = await fetch(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/json,text/plain,*/*'
        }
    });

    if (!res.ok) {
        const err = new Error(`TRANSLATE_HTTP_${res.status}`);
        err.status = res.status;
        throw err;
    }

    const data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
        throw new Error('TRANSLATE_INVALID_RESPONSE');
    }

    const translated = data[0]
        .map(part => (Array.isArray(part) ? part[0] : ''))
        .filter(Boolean)
        .join('');

    const detectedLang = typeof data[2] === 'string' ? data[2] : 'auto';
    return { translated: translated || cleanText, detectedLang };
}

function matchesExpectedScript(text, targetLang) {
    const str = String(text || '').trim();
    if (!str) return false;

    if (targetLang === 'ko') {
        return /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/.test(str);
    }
    if (targetLang === 'ja') {
        return /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/.test(str);
    }
    if (targetLang === 'zh-CN' || targetLang === 'zh-TW') {
        return /[\u4E00-\u9FFF]/.test(str);
    }
    if (targetLang === 'th') {
        return /[\u0E00-\u0E7F]/.test(str);
    }
    return true;
}

async function fetchFromGoogleEndpoint(cleanText, targetLang, clientParam, sourceLang = 'auto') {
    const url =
        `https://translate.googleapis.com/translate_a/single` +
        `?client=${encodeURIComponent(clientParam)}` +
        `&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(cleanText)}`;

    const res = await fetch(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/json,text/plain,*/*'
        }
    });

    if (!res.ok) {
        const err = new Error(`TRANSLATE_HTTP_${res.status}`);
        err.status = res.status;
        throw err;
    }

    const data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
        throw new Error('TRANSLATE_INVALID_RESPONSE');
    }

    const translated = data[0]
        .map(part => (Array.isArray(part) ? part[0] : ''))
        .filter(Boolean)
        .join('');

    const detectedLang = typeof data[2] === 'string' ? data[2] : sourceLang;
    return { translated: translated || cleanText, detectedLang };
}

async function translateText(text, targetLang = 'vi') {
    const cleanText = String(text || '').trim();
    const cleanTarget = String(targetLang || 'vi').trim();
    if (!cleanText) {
        return { translated: '', detectedLang: 'auto' };
    }

    const cacheKey = `v2::${cleanTarget}::${cleanText.toLowerCase()}`;
    const cached = getCachedTranslation(cacheKey);
    if (cached) {
        return cached;
    }

    queueTail = queueTail.then(async () => {
        const now = Date.now();
        const waitMs = Math.max(0, lastRequestAt + MIN_GAP_MS - now);
        if (waitMs > 0) {
            await sleep(waitMs);
        }
        lastRequestAt = Date.now();
    });

    await queueTail;

    const clients = ['gtx', 'dict-chrome-ex', 'webapp'];
    let lastErr = null;
    let fallbackResult = null;

    for (const clientParam of clients) {
        try {
            const result = await fetchFromGoogleEndpoint(cleanText, cleanTarget, clientParam, 'auto');
            if (matchesExpectedScript(result.translated, cleanTarget)) {
                setCachedTranslation(cacheKey, result);
                return result;
            }
            fallbackResult = result;

            // Thử ép nguồn 'vi' nếu chữ có dấu tiếng Việt nhưng bị đoán nhầm
            if (/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(cleanText)) {
                const viRetry = await fetchFromGoogleEndpoint(cleanText, cleanTarget, clientParam, 'vi');
                if (matchesExpectedScript(viRetry.translated, cleanTarget)) {
                    setCachedTranslation(cacheKey, viRetry);
                    return viRetry;
                }
            }
        } catch (err) {
            lastErr = err;
            if (err.status === 429) {
                await sleep(1200);
            }
        }
    }

    if (fallbackResult) {
        setCachedTranslation(cacheKey, fallbackResult);
        return fallbackResult;
    }

    throw lastErr || new Error('TRANSLATE_FAILED');
}

// Chia câu dài thành các đoạn <= 180 ký tự vì Google TTS giới hạn độ dài mỗi request
function splitTextForTts(text, maxLen = 180) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= maxLen) return [clean];

    const parts = [];
    let remaining = clean;
    while (remaining.length > maxLen) {
        let cut = remaining.lastIndexOf(' ', maxLen);
        if (cut <= 0) cut = maxLen;
        parts.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
    }
    if (remaining) parts.push(remaining);
    return parts;
}

async function fetchTtsBuffer(chunk, langCode) {
    const ttsUrl =
        `https://translate.google.com/translate_tts?ie=UTF-8` +
        `&q=${encodeURIComponent(chunk)}` +
        `&tl=${encodeURIComponent(langCode)}` +
        `&client=tw-ob`;

    const res = await fetch(ttsUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Referer': 'https://translate.google.com/'
        }
    });

    if (!res.ok) {
        throw new Error(`TTS_HTTP_${res.status}`);
    }

    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
}

function getOrCreateGuildPlayer(guildId) {
    let player = guildPlayers.get(guildId);
    if (!player) {
        player = createAudioPlayer({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Play
            }
        });
        player.on('error', err => {
            console.error(`[TTS Player ${guildId}] Lỗi phát audio:`, err.message || err);
        });
        guildPlayers.set(guildId, player);
    }
    return player;
}

function playBufferOnPlayer(player, buffer) {
    return new Promise((resolve, reject) => {
        const stream = Readable.from(buffer);
        const resource = createAudioResource(stream, {
            inputType: StreamType.Arbitrary
        });

        const cleanup = () => {
            player.off(AudioPlayerStatus.Idle, onIdle);
            player.off('error', onError);
        };

        const onIdle = () => {
            cleanup();
            resolve();
        };

        const onError = err => {
            cleanup();
            reject(err);
        };

        player.once(AudioPlayerStatus.Idle, onIdle);
        player.once('error', onError);
        player.play(resource);
    });
}

// Đọc văn bản đã dịch thành giọng nói vào kênh voice của guild
function speakInVoice(guildId, text, langCode) {
    const prev = guildTtsQueues.get(guildId) || Promise.resolve();

    const next = prev.then(async () => {
        const conn = getVoiceConnection(guildId);
        if (!conn) return;

        const player = getOrCreateGuildPlayer(guildId);
        conn.subscribe(player);

        const chunks = splitTextForTts(text, 180);
        for (const chunk of chunks) {
            const buffer = await fetchTtsBuffer(chunk, langCode);
            if (buffer && buffer.length > 100) {
                await playBufferOnPlayer(player, buffer);
            }
        }
    }).catch(err => {
        console.error(`[TTS ${guildId}] Không thể đọc TTS:`, err.message || err);
    });

    guildTtsQueues.set(guildId, next);
    return next;
}

module.exports = {
    SUPPORTED_LANGUAGES,
    loadTranslateConfig,
    saveTranslateConfig,
    setChannelTargetLang,
    getChannelTargetLang,
    getLangLabel,
    translateText,
    speakInVoice
};
