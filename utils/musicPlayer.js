const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { PassThrough } = require('stream');
const { PermissionsBitField } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    VoiceConnectionStatus,
    StreamType,
    entersState
} = require('@discordjs/voice');
const ffmpegPath = require('ffmpeg-static');

const execFileAsync = promisify(execFile);

const VOTE_THRESHOLD = 2;
const PCM_BYTES_PER_SECOND = 48000 * 2 * 2; // 192,000 bytes/s (s16le 48kHz stereo)
const MIN_FULL_SECONDS = 35; // Giữ mức buffer nhẹ RAM để tránh OOM/Killed trên host nhỏ
const MIN_FULL_BYTES = PCM_BYTES_PER_SECOND * MIN_FULL_SECONDS;
const MIN_TRACK_DURATION_SECONDS = 120; // Ưu tiên bản full >= 2 phút

const DEFAULT_247_PLAYLIST_URL = 'https://open.spotify.com/playlist/4NxYM4RyDCxL5wagqF7W9y';
const PLAYLIST_SYNC_INTERVAL_MS = 5 * 60 * 1000; // Kiểm tra bài mới mỗi 5 phút
const SONG247_STATE_FILE = path.join(__dirname, '..', 'data', 'song247_state.json');

const LINUX_YTDLP_PATH = '/tmp/yt-dlp';
const LINUX_YTDLP_URL =
    'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_linux';

const guildQueues = new Map();
const playlist247Watchers = new Map();
let downloadingYtDlpPromise = null;
let voiceGuardAttached = false;
let spotifyAnonTokenCache = {
    token: null,
    expiresAt: 0
};

function getGuildQueue(guildId) {
    return guildQueues.get(guildId) || null;
}

function bumpStateGeneration(state) {
    if (!state) return 0;
    state._generation = (Number(state._generation) || 0) + 1;
    return state._generation;
}

function normalizeTrackKey(title) {
    return String(title || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function stopPlaylist247Sync(guildId) {
    const watcher = playlist247Watchers.get(guildId);
    if (watcher?.timer) {
        clearInterval(watcher.timer);
    }
    playlist247Watchers.delete(guildId);
}

function resolveYtDlpBinary() {
    if (process.platform === 'win32') {
        const localExe = path.join(__dirname, '..', 'yt-dlp.exe');
        if (fs.existsSync(localExe)) {
            return localExe;
        }
        return 'yt-dlp.exe';
    }

    if (fs.existsSync(LINUX_YTDLP_PATH)) {
        return LINUX_YTDLP_PATH;
    }

    return 'yt-dlp';
}

function loadSong247State() {
    try {
        if (!fs.existsSync(SONG247_STATE_FILE)) return {};
        const raw = fs.readFileSync(SONG247_STATE_FILE, 'utf8').trim();
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

function saveSong247State(data) {
    const dir = path.dirname(SONG247_STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${SONG247_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, SONG247_STATE_FILE);
}

function setPersistedSong247(guildId, entryOrNull) {
    const store = loadSong247State();
    if (!entryOrNull) {
        delete store[guildId];
    } else {
        store[guildId] = { ...entryOrNull, updatedAt: Date.now() };
    }
    saveSong247State(store);
}

function isSong247Persisted(guildId) {
    const store = loadSong247State();
    return Boolean(store[guildId]?.enabled);
}

async function ensureYtDlpReady() {
    if (process.platform === 'win32') {
        return resolveYtDlpBinary();
    }

    if (fs.existsSync(LINUX_YTDLP_PATH)) {
        try {
            fs.chmodSync(LINUX_YTDLP_PATH, 0o755);
            return LINUX_YTDLP_PATH;
        } catch {}
    }

    try {
        await execFileAsync('yt-dlp', ['--version']);
        return 'yt-dlp';
    } catch {}

    if (!downloadingYtDlpPromise) {
        downloadingYtDlpPromise = (async () => {
            console.log('[Music] Đang tải yt-dlp (nightly) cho Linux về /tmp/yt-dlp...');
            const res = await fetch(LINUX_YTDLP_URL, {
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (!res.ok) {
                throw new Error(`Không tải được yt-dlp_linux (HTTP ${res.status})`);
            }
            const arrayBuf = await res.arrayBuffer();
            const tmpDownload = `${LINUX_YTDLP_PATH}.download`;
            fs.writeFileSync(tmpDownload, Buffer.from(arrayBuf));
            fs.chmodSync(tmpDownload, 0o755);
            fs.renameSync(tmpDownload, LINUX_YTDLP_PATH);
            console.log('[Music] Đã cài xong /tmp/yt-dlp!');
            return LINUX_YTDLP_PATH;
        })().finally(() => {
            downloadingYtDlpPromise = null;
        });
    }

    return downloadingYtDlpPromise;
}

function sanitizeMusicQuery(raw, { simplifyTitle = false } = {}) {
    if (!raw) return '';
    let text = String(raw).trim();

    text = text.replace(/^\/(play|playlist)\b/i, '').trim();
    text = text.replace(/^\b(query|url|link)\s*:\s*/i, '').trim();
    text = text.replace(/^(ytsearch\d*:|scsearch\d*:)/i, '').trim();

    if (simplifyTitle) {
        text = text
            .replace(/\|.*$/g, ' ')
            .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
            .replace(/\b(official\s*(music\s*)?video|official\s*audio|lyric(s)?\s*video|visualizer|mv|hd|4k)\b/gi, ' ')
            .replace(/\s*[-–—|]+\s*/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    return text;
}

function parseSpotifyUrl(rawUrl) {
    if (!rawUrl) return null;
    const cleaned = String(rawUrl).trim();
    const match = cleaned.match(
        /https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:user\/[^/]+\/)?(track|playlist|album)\/([a-zA-Z0-9]+)/i
    );
    if (!match) return null;
    return {
        type: match[1].toLowerCase(),
        id: match[2],
        cleanUrl: `https://open.spotify.com/${match[1].toLowerCase()}/${match[2]}`,
        queryPart: cleaned.includes('?') ? cleaned.slice(cleaned.indexOf('?')) : ''
    };
}

async function resolveSpotifyTrackTitle(spotifyUrl) {
    const parsed = parseSpotifyUrl(spotifyUrl);
    if (!parsed || parsed.type !== 'track') return null;

    try {
        const oembedEndpoint = `https://open.spotify.com/oembed?url=${encodeURIComponent(parsed.cleanUrl)}`;
        const res = await fetch(oembedEndpoint, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (res.ok) {
            const data = await res.json();
            if (data?.title) {
                return String(data.title).trim();
            }
        }
    } catch {}

    try {
        const embedUrl = `https://open.spotify.com/embed/track/${parsed.id}`;
        const res = await fetch(embedUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (res.ok) {
            const html = await res.text();
            const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
            if (nextDataMatch) {
                const json = JSON.parse(nextDataMatch[1]);
                const entity =
                    json?.props?.pageProps?.state?.data?.entity ||
                    json?.props?.pageProps?.state?.data ||
                    null;
                const title = String(entity?.name || entity?.title || '').trim();
                const artists = Array.isArray(entity?.artists)
                    ? entity.artists.map(a => a?.name).filter(Boolean).join(', ')
                    : String(entity?.subtitle || '').trim();
                if (title) {
                    return artists ? `${title} - ${artists}` : title;
                }
            }
        }
    } catch {}

    return null;
}

async function resolveSpotifyCollection(spotifyUrl) {
    const parsed = parseSpotifyUrl(spotifyUrl);
    if (!parsed || (parsed.type !== 'playlist' && parsed.type !== 'album')) {
        return null;
    }

    let collectionTitle = `Spotify ${parsed.type === 'album' ? 'Album' : 'Playlist'}`;
    let tracks = [];

    try {
        const embedUrl = `https://open.spotify.com/embed/${parsed.type}/${parsed.id}${parsed.queryPart}`;
        const res = await fetch(embedUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (res.ok) {
            const html = await res.text();
            const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
            if (nextDataMatch) {
                const json = JSON.parse(nextDataMatch[1]);
                const entity =
                    json?.props?.pageProps?.state?.data?.entity ||
                    json?.props?.pageProps?.state?.data ||
                    null;

                if (entity?.name || entity?.title) {
                    collectionTitle = String(entity.name || entity.title).trim();
                }

                const rawTracks = Array.isArray(entity?.trackList) ? entity.trackList : [];
                tracks = rawTracks
                    .map(item => {
                        const title = String(item?.title || '').trim();
                        const artist = String(item?.subtitle || '').trim();
                        if (!title) return null;
                        const fullName = artist ? `${title} - ${artist}` : title;
                        return {
                            title: fullName,
                            streamSource: fullName,
                            sourceLabel: 'Spotify'
                        };
                    })
                    .filter(Boolean);
            }
        }
    } catch {}

    if (tracks.length === 0) {
        try {
            const webUrl = `https://open.spotify.com/${parsed.type}/${parsed.id}${parsed.queryPart}`;
            const webRes = await fetch(webUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (webRes.ok) {
                const webHtml = await webRes.text();
                const ogTitleMatch = webHtml.match(/<meta property="og:title" content="([^"]+)"/i);
                if (ogTitleMatch?.[1]) {
                    collectionTitle = ogTitleMatch[1].trim();
                }

                const trackIds = [...new Set(
                    [...webHtml.matchAll(/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/g)].map(m => m[1])
                )];

                for (const trackId of trackIds.slice(0, 50)) {
                    const resolvedName = await resolveSpotifyTrackTitle(`https://open.spotify.com/track/${trackId}`);
                    if (resolvedName) {
                        tracks.push({
                            title: resolvedName,
                            streamSource: resolvedName,
                            sourceLabel: 'Spotify'
                        });
                    }
                }
            }
        } catch {}
    }

    return {
        type: parsed.type,
        title: collectionTitle,
        tracks
    };
}

async function getSpotifyWebAccessToken() {
    if (spotifyAnonTokenCache.token && Date.now() < spotifyAnonTokenCache.expiresAt - 30_000) {
        return spotifyAnonTokenCache.token;
    }

    try {
        const res = await fetch('https://open.spotify.com/get_access_token?reason=transport&productType=web_player', {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.accessToken) {
            spotifyAnonTokenCache = {
                token: data.accessToken,
                expiresAt: Number(data.accessTokenExpirationTimestampMs) || (Date.now() + 15 * 60 * 1000)
            };
            return data.accessToken;
        }
    } catch {}

    return null;
}

async function searchSpotifyTrackByQuery(query) {
    const cleanQuery = sanitizeMusicQuery(query, { simplifyTitle: false });
    if (!cleanQuery) return null;

    try {
        const token = await getSpotifyWebAccessToken();
        if (token) {
            const searchUrl =
                `https://api.spotify.com/v1/search?q=${encodeURIComponent(cleanQuery)}` +
                `&type=track&limit=3`;
            const res = await fetch(searchUrl, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'User-Agent': 'Mozilla/5.0'
                }
            });

            if (res.ok) {
                const data = await res.json();
                const items = data?.tracks?.items || [];
                const top = items[0];
                if (top?.name) {
                    const artists = Array.isArray(top.artists)
                        ? top.artists.map(a => a?.name).filter(Boolean).join(', ')
                        : '';
                    const fullTitle = artists ? `${top.name} - ${artists}` : top.name;
                    return {
                        title: fullTitle,
                        spotifyUrl: top.external_urls?.spotify || null,
                        durationMs: top.duration_ms || 0
                    };
                }
            }
        }
    } catch {}

    try {
        const pageUrl = `https://open.spotify.com/search/${encodeURIComponent(cleanQuery)}`;
        const res = await fetch(pageUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (res.ok) {
            const html = await res.text();
            const match = html.match(/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/);
            if (match?.[1]) {
                const trackUrl = `https://open.spotify.com/track/${match[1]}`;
                const resolved = await resolveSpotifyTrackTitle(trackUrl);
                if (resolved) {
                    return {
                        title: resolved,
                        spotifyUrl: trackUrl,
                        durationMs: 0
                    };
                }
            }
        }
    } catch {}

    return null;
}

function runYtDlpToFfmpeg(ytdlpBin, target, extraArgs, outStream, onDone) {
    const args = [
        '-f', 'ba/b',
        '-o', '-',
        '--no-playlist',
        '--no-warnings',
        '--force-ipv4',
        '--socket-timeout', '15',
        '--retries', '10',
        '--fragment-retries', '10',
        ...extraArgs,
        target
    ];

    const ytdlp = spawn(ytdlpBin, args);
    const ffmpeg = spawn(ffmpegPath || 'ffmpeg', [
        '-i', 'pipe:0',
        '-analyzeduration', '0',
        '-loglevel', 'error',
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        'pipe:1'
    ]);

    let ytdlpErr = '';
    let totalAudioBytes = 0;
    let ytdlpExitCode = null;
    let finished = false;

    ytdlp.stderr.on('data', chunk => {
        ytdlpErr += chunk.toString();
    });

    ffmpeg.stderr.on('data', chunk => {
        const msg = chunk.toString().trim();
        if (msg) console.error('[Music][ffmpeg]', msg);
    });

    ffmpeg.stdout.on('data', chunk => {
        if (chunk && chunk.length > 0) {
            totalAudioBytes += chunk.length;
        }
    });

    ytdlp.stdout.on('error', () => {});
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stdout.on('error', () => {});
    outStream.on('error', () => {});

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdout.pipe(outStream, { end: false });

    const finish = (ok, errText = '') => {
        if (finished) return;
        finished = true;
        try { ffmpeg.stdout.unpipe(outStream); } catch {}
        try { ytdlp.kill('SIGKILL'); } catch {}
        try { ffmpeg.kill('SIGKILL'); } catch {}

        const approxSeconds = totalAudioBytes / PCM_BYTES_PER_SECOND;
        if (ok && approxSeconds > 0 && approxSeconds < MIN_FULL_SECONDS) {
            console.warn(`[Music] Bản này chỉ dài ~${Math.round(approxSeconds)}s (nghi bản preview), chuyển nguồn khác...`);
            onDone(false, 'PREVIEW_30S');
            return;
        }

        onDone(ok && totalAudioBytes > 0, errText);
    };

    ytdlp.on('close', code => {
        ytdlpExitCode = code;
        const trimmedErr = ytdlpErr.trim();
        if (code === 0) {
            // Đóng stdin để ffmpeg xả hết audio còn lại trong buffer, tránh cắt cụt cuối bài
            try { ffmpeg.stdin.end(); } catch {}
        } else {
            if (trimmedErr) {
                console.error(`[Music][yt-dlp exit ${code}]`, trimmedErr);
            }
            finish(false, trimmedErr);
        }
    });

    ffmpeg.on('close', ffCode => {
        if (ytdlpExitCode === 0) {
            finish(ffCode === 0 || totalAudioBytes > 0, ytdlpErr.trim());
        } else {
            finish(false, ytdlpErr.trim());
        }
    });

    ytdlp.on('error', err => {
        console.error('[Music] Lỗi khởi chạy yt-dlp:', err.message || err);
        finish(false, String(err.message || err));
    });

    ffmpeg.on('error', err => {
        console.error('[Music] Lỗi khởi chạy ffmpeg:', err.message || err);
        finish(false, String(err.message || err));
    });

    return () => {
        finished = true;
        try { ffmpeg.stdout.unpipe(outStream); } catch {}
        try { ytdlp.kill('SIGKILL'); } catch {}
        try { ffmpeg.kill('SIGKILL'); } catch {}
        try { outStream.end(); } catch {}
    };
}

function runDirectUrlToFfmpeg(directAudioUrl, outStream, onDone) {
    const ffmpeg = spawn(ffmpegPath || 'ffmpeg', [
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-user_agent', 'Mozilla/5.0',
        '-i', directAudioUrl,
        '-analyzeduration', '0',
        '-loglevel', 'error',
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        'pipe:1'
    ]);

    let totalAudioBytes = 0;

    ffmpeg.stderr.on('data', chunk => {
        const msg = chunk.toString().trim();
        if (msg) console.error('[Music][ffmpeg-direct]', msg);
    });

    ffmpeg.stdout.on('data', chunk => {
        if (chunk && chunk.length > 0) {
            totalAudioBytes += chunk.length;
        }
    });

    ffmpeg.stdout.on('error', () => {});
    outStream.on('error', () => {});
    ffmpeg.stdout.pipe(outStream, { end: false });

    let finished = false;
    const finish = ok => {
        if (finished) return;
        finished = true;
        try { ffmpeg.stdout.unpipe(outStream); } catch {}
        try { ffmpeg.kill('SIGKILL'); } catch {}

        const approxSeconds = totalAudioBytes / PCM_BYTES_PER_SECOND;
        if (ok && approxSeconds > 0 && approxSeconds < MIN_FULL_SECONDS) {
            console.warn(`[Music] Direct stream chỉ dài ~${Math.round(approxSeconds)}s (nghi preview), thử nguồn khác...`);
            onDone(false);
            return;
        }

        onDone(ok && totalAudioBytes > 0);
    };

    ffmpeg.on('close', code => {
        finish(code === 0);
    });

    ffmpeg.on('error', err => {
        console.error('[Music] Lỗi ffmpeg direct:', err.message || err);
        finish(false);
    });

    return () => {
        finished = true;
        try { ffmpeg.stdout.unpipe(outStream); } catch {}
        try { ffmpeg.kill('SIGKILL'); } catch {}
        try { outStream.end(); } catch {}
    };
}

function probeAndPipeAttempt(runnerFn, targetOutStream, cancelSignal) {
    return new Promise(resolve => {
        const probeStream = new PassThrough();
        const bufferedChunks = [];
        let bufferedBytes = 0;
        let unlocked = false;
        let stopAttempt = null;

        const flushToMain = () => {
            if (unlocked || cancelSignal.cancelled || targetOutStream.destroyed) return;
            unlocked = true;
            for (const c of bufferedChunks) {
                targetOutStream.write(c);
            }
            bufferedChunks.length = 0;
            probeStream.pipe(targetOutStream, { end: false });
        };

        probeStream.on('data', chunk => {
            if (cancelSignal.cancelled || targetOutStream.destroyed) return;
            if (!unlocked) {
                bufferedChunks.push(chunk);
                bufferedBytes += chunk.length;
                if (bufferedBytes >= MIN_FULL_BYTES) {
                    flushToMain();
                }
            }
        });

        probeStream.on('error', () => {});

        stopAttempt = runnerFn(probeStream, (success, errText) => {
            if (cancelSignal.cancelled) {
                resolve({ ok: false, errText, stop: stopAttempt });
                return;
            }

            if (unlocked) {
                try { probeStream.unpipe(targetOutStream); } catch {}
                resolve({ ok: true, errText, stop: stopAttempt });
                return;
            }

            bufferedChunks.length = 0;
            try { probeStream.destroy(); } catch {}
            resolve({ ok: false, errText, stop: stopAttempt });
        });

        cancelSignal.currentStop = () => {
            if (stopAttempt) stopAttempt();
            try { probeStream.destroy(); } catch {}
        };
    });
}

async function resolveYouTubeTitleForFallback(ytUrl) {
    try {
        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(ytUrl)}&format=json`;
        const res = await fetch(oembedUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!res.ok) return null;
        const data = await res.json();
        return data?.title ? String(data.title).trim() : null;
    } catch {
        return null;
    }
}

async function listSoundCloudUrls(ytdlpBin, query, limit = 10) {
    try {
        const { stdout } = await execFileAsync(ytdlpBin, [
            `scsearch${limit}:${query}`,
            '--flat-playlist',
            '--print', '%(duration)s\t%(webpage_url)s',
            '--no-warnings'
        ], { timeout: 25_000 });

        const parsed = stdout
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => {
                const [durStr, url] = line.split('\t');
                const duration = Number(durStr);
                return {
                    duration: Number.isFinite(duration) ? duration : 0,
                    url: (url || '').trim()
                };
            })
            .filter(item => /^https?:\/\//i.test(item.url));

        // Ưu tiên bản full (>= 120s), xếp dài nhất trước để tránh lấy bản cắt 2 phút
        const fullTracks = parsed
            .filter(item => item.duration >= MIN_TRACK_DURATION_SECONDS)
            .sort((a, b) => b.duration - a.duration);

        if (fullTracks.length > 0) {
            return fullTracks.map(item => item.url);
        }

        const fallbackTracks = parsed.filter(item => item.duration === 0 || item.duration >= 75);
        return (fallbackTracks.length > 0 ? fallbackTracks : parsed).map(item => item.url);
    } catch (err) {
        console.error('[Music] Lỗi tìm kiếm SoundCloud:', err.message || err);
        return [];
    }
}

async function searchAudiusStreamUrls(query, limit = 4) {
    try {
        const hostRes = await fetch('https://api.audius.co', {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!hostRes.ok) return [];
        const hostData = await hostRes.json();
        const hosts = Array.isArray(hostData?.data) ? hostData.data : [];
        if (hosts.length === 0) return [];

        const host = hosts[Math.floor(Math.random() * Math.min(hosts.length, 5))];
        const searchUrl = `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=LiearDiscordBot`;
        const searchRes = await fetch(searchUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!searchRes.ok) return [];
        const searchData = await searchRes.json();
        const tracks = Array.isArray(searchData?.data) ? searchData.data : [];

        return tracks
            .filter(t => t && t.id && t.is_streamable !== false && (!t.duration || t.duration >= MIN_TRACK_DURATION_SECONDS))
            .sort((a, b) => (b.duration || 0) - (a.duration || 0))
            .slice(0, limit)
            .map(t => `${host}/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=LiearDiscordBot`);
    } catch (err) {
        console.error('[Music] Lỗi tìm kiếm Audius:', err.message || err);
        return [];
    }
}

async function searchArchiveOrgUrls(query, limit = 3) {
    try {
        const q = `(${query}) AND mediatype:(audio)`;
        const url =
            `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}` +
            `&fl[]=identifier&rows=${limit}&page=1&output=json`;

        const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!res.ok) return [];
        const data = await res.json();
        const docs = Array.isArray(data?.response?.docs) ? data.response.docs : [];
        return docs
            .filter(d => d && d.identifier)
            .map(d => `https://archive.org/details/${encodeURIComponent(d.identifier)}`);
    } catch (err) {
        console.error('[Music] Lỗi tìm kiếm Archive.org:', err.message || err);
        return [];
    }
}

function createStreamFromQuery(queryOrUrl, ytdlpBin = resolveYtDlpBinary(), trackMeta = null) {
    const outStream = new PassThrough();
    const cancelSignal = { cancelled: false, currentStop: null };

    const cleanup = () => {
        cancelSignal.cancelled = true;
        if (cancelSignal.currentStop) {
            try { cancelSignal.currentStop(); } catch {}
            cancelSignal.currentStop = null;
        }
        try { outStream.destroy(); } catch {}
    };

    (async () => {
        const cleanedInput = sanitizeMusicQuery(queryOrUrl, { simplifyTitle: false });
        const urlMatch = cleanedInput.match(/https?:\/\/[^\s]+/i);
        const extractedUrl = urlMatch ? urlMatch[0] : null;
        const isYouTubeUrl = Boolean(extractedUrl && /(?:youtube\.com|youtu\.be)/i.test(extractedUrl));
        const spotifyParsed = extractedUrl ? parseSpotifyUrl(extractedUrl) : null;

        let searchQuery = '';

        if (spotifyParsed && spotifyParsed.type === 'track') {
            const titleFromMeta =
                trackMeta?.title && !/^https?:\/\//i.test(trackMeta.title)
                    ? trackMeta.title
                    : null;
            const resolvedSpotify = titleFromMeta || (await resolveSpotifyTrackTitle(extractedUrl));
            searchQuery = sanitizeMusicQuery(resolvedSpotify || cleanedInput, { simplifyTitle: true });
            console.log(`[Music] Dò link Spotify track sang từ khóa đa nguồn: "${searchQuery}"`);
        } else if (isYouTubeUrl) {
            const titleFromMeta =
                trackMeta?.title && !/^https?:\/\//i.test(trackMeta.title)
                    ? trackMeta.title
                    : null;
            const titleFromOembed = titleFromMeta || (await resolveYouTubeTitleForFallback(extractedUrl));
            searchQuery = sanitizeMusicQuery(titleFromOembed || cleanedInput, { simplifyTitle: true });
            console.log(`[Music] Chuyển link YouTube sang tìm đa nguồn: "${searchQuery}"`);
        } else if (extractedUrl && !spotifyParsed) {
            const directRes = await probeAndPipeAttempt(
                (probeOut, done) => runYtDlpToFfmpeg(ytdlpBin, extractedUrl, [], probeOut, done),
                outStream,
                cancelSignal
            );
            if (!outStream.destroyed) {
                if (!directRes.ok && !cancelSignal.cancelled) {
                    console.warn('[Music] Direct URL không đủ thời lượng/lỗi stream.');
                }
                outStream.end();
            }
            return;
        } else {
            searchQuery = sanitizeMusicQuery(cleanedInput, { simplifyTitle: true }) || cleanedInput;
        }

        if (!searchQuery) {
            if (!outStream.destroyed) outStream.end();
            return;
        }

        const scCandidates = await listSoundCloudUrls(ytdlpBin, searchQuery, 10);
        for (const scUrl of scCandidates) {
            if (cancelSignal.cancelled || outStream.destroyed) return;

            const res = await probeAndPipeAttempt(
                (probeOut, done) => runYtDlpToFfmpeg(ytdlpBin, scUrl, [], probeOut, done),
                outStream,
                cancelSignal
            );

            if (res.ok) {
                if (!outStream.destroyed) outStream.end();
                return;
            }
            if (res.errText && /DRM protected/i.test(res.errText)) {
                console.warn(`[Music] SoundCloud dính DRM, thử bản tiếp theo: ${scUrl}`);
            }
        }

        if (!cancelSignal.cancelled && !outStream.destroyed) {
            console.log(`[Music] SoundCloud không có bản full phù hợp, chuyển sang Audius: "${searchQuery}"`);
            const audiusUrls = await searchAudiusStreamUrls(searchQuery, 4);
            for (const streamUrl of audiusUrls) {
                if (cancelSignal.cancelled || outStream.destroyed) return;

                const res = await probeAndPipeAttempt(
                    (probeOut, done) => runDirectUrlToFfmpeg(streamUrl, probeOut, done),
                    outStream,
                    cancelSignal
                );

                if (res.ok) {
                    if (!outStream.destroyed) outStream.end();
                    return;
                }
            }
        }

        if (!cancelSignal.cancelled && !outStream.destroyed) {
            console.log(`[Music] Audius không có bản full phù hợp, chuyển sang Archive.org: "${searchQuery}"`);
            const archiveUrls = await searchArchiveOrgUrls(searchQuery, 3);
            for (const arcUrl of archiveUrls) {
                if (cancelSignal.cancelled || outStream.destroyed) return;

                const res = await probeAndPipeAttempt(
                    (probeOut, done) => runYtDlpToFfmpeg(ytdlpBin, arcUrl, [], probeOut, done),
                    outStream,
                    cancelSignal
                );

                if (res.ok) {
                    if (!outStream.destroyed) outStream.end();
                    return;
                }
            }
        }

        if (!cancelSignal.cancelled && !outStream.destroyed && !isYouTubeUrl) {
            console.log(`[Music] Thử nguồn dự phòng cuối (YouTube): "${searchQuery}"`);
            await probeAndPipeAttempt(
                (probeOut, done) =>
                    runYtDlpToFfmpeg(
                        ytdlpBin,
                        `ytsearch1:${searchQuery}`,
                        ['-f', 'ba/b', '--extractor-args', 'youtube:player_client=tv_embedded,web'],
                        probeOut,
                        done
                    ),
                outStream,
                cancelSignal
            );
        }

        if (!outStream.destroyed) {
            outStream.end();
        }
    })().catch(err => {
        console.error('[Music] Lỗi tạo stream:', err.message || err);
        if (!outStream.destroyed) outStream.end();
    });

    return {
        stream: outStream,
        cleanup
    };
}

async function notifyControllerMissingVoiceOrRole(state, reasonText) {
    if (!state || state._notifiedMissingVoice) return;
    state._notifiedMissingVoice = true;

    const pingUser = state.controllerUserId ? `<@${state.controllerUserId}>` : 'người điều khiển';
    if (state.textChannel && state.textChannel.isTextBased()) {
        await state.textChannel
            .send(`🚨 ${pingUser} **Không thể duy trì/vào voice channel!** ${reasonText}`)
            .catch(() => {});
    }
}

function resetMissingVoiceAlert(state) {
    if (state) {
        state._notifiedMissingVoice = false;
    }
}

async function connectToVoiceChannelSafe(guild, channelId, state) {
    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isVoiceBased()) {
        await notifyControllerMissingVoiceOrRole(
            state,
            'Không tìm thấy voice channel gốc (có thể kênh đã bị xóa).'
        );
        return { error: '❌ Không tìm thấy voice channel (kênh có thể đã bị xóa)!' };
    }

    const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (!me) {
        await notifyControllerMissingVoiceOrRole(
            state,
            'Không thể kiểm tra trạng thái/role của bot trong server.'
        );
        return { error: '❌ Không thể kiểm tra thông tin bot trong server!' };
    }

    const perms = channel.permissionsFor(me);
    if (!perms || !perms.has(PermissionsBitField.Flags.Connect) || !perms.has(PermissionsBitField.Flags.Speak)) {
        await notifyControllerMissingVoiceOrRole(
            state,
            `Bot thiếu quyền/role để kết nối hoặc phát nhạc trong <#${channel.id}> (có thể role của bot đã bị xóa hoặc thu hồi quyền).`
        );
        return { error: `❌ Bot không có quyền/role vào hoặc phát nhạc trong <#${channel.id}>!` };
    }

    resetMissingVoiceAlert(state);

    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true
    });

    connection.subscribe(state.player);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        const currentState = guildQueues.get(guild.id);
        if (!currentState || currentState._manualStopping) return;

        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 4_000),
                entersState(connection, VoiceConnectionStatus.Connecting, 4_000)
            ]);
        } catch {
            if (currentState.stay247 && currentState.homeChannelId) {
                await restoreHomeVoiceChannel(guild, currentState).catch(() => {});
            } else if (!currentState.stay247) {
                stopAndLeave(guild.id, { force: true });
            }
        }
    });

    return { connection, channel };
}

async function restoreHomeVoiceChannel(guild, state) {
    if (!state || !state.homeChannelId || state._manualStopping) return;

    const channel =
        guild.channels.cache.get(state.homeChannelId) ||
        (await guild.channels.fetch(state.homeChannelId).catch(() => null));

    if (!channel || !channel.isVoiceBased()) {
        await notifyControllerMissingVoiceOrRole(
            state,
            `Không tìm thấy voice channel gốc (<#${state.homeChannelId}> có thể đã bị xóa).`
        );
        return;
    }

    const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    const perms = me ? channel.permissionsFor(me) : null;

    if (!perms || !perms.has(PermissionsBitField.Flags.Connect)) {
        await notifyControllerMissingVoiceOrRole(
            state,
            `Bot bị mất quyền/role vào lại voice channel gốc <#${channel.id}>.`
        );
        return;
    }

    resetMissingVoiceAlert(state);

    const res = await connectToVoiceChannelSafe(guild, channel.id, state);
    if (!res.error && res.connection) {
        state.connection = res.connection;
    }
}

function attachVoiceMoveGuard(client) {
    if (voiceGuardAttached || !client) return;
    voiceGuardAttached = true;

    client.on('voiceStateUpdate', async (oldState, newState) => {
        const guild = newState.guild || oldState.guild;
        if (!guild) return;

        const botId = client.user?.id;
        if (!botId || newState.id !== botId) return;

        const state = guildQueues.get(guild.id);
        if (!state || state._manualStopping) return;

        const targetChannelId = state.stay247 && state.homeChannelId
            ? state.homeChannelId
            : state.connection?.joinConfig?.channelId;

        if (!targetChannelId) return;

        if (newState.channelId && newState.channelId !== targetChannelId) {
            await restoreHomeVoiceChannel(guild, state).catch(() => {});
            return;
        }

        if (!newState.channelId && state.stay247) {
            await restoreHomeVoiceChannel(guild, state).catch(() => {});
        }
    });
}

async function setStay247(interaction, enabled, targetChannel = null) {
    const guild = interaction.guild;
    if (!guild) {
        return '⚠️ Lệnh này chỉ dùng được bên trong server.';
    }

    if (interaction.client) {
        attachVoiceMoveGuard(interaction.client);
    }

    let state = guildQueues.get(guild.id);

    if (!enabled) {
        stopPlaylist247Sync(guild.id);
        setPersistedSong247(guild.id, null);
        if (!state) {
            return 'ℹ️ Bot hiện không ở trong voice channel nào.';
        }
        stopAndLeave(guild.id, { force: true });
        return '⏹️ Đã **tắt** `/song247` và rời voice. Giờ bạn có thể dùng `/play` ở voice của mình.';
    }

    const voiceChannel =
        targetChannel ||
        interaction.member?.voice?.channel ||
        (state?.homeChannelId ? guild.channels.cache.get(state.homeChannelId) : null);

    if (!voiceChannel || !voiceChannel.isVoiceBased()) {
        await notifyControllerMissingVoiceOrRole(
            state || { controllerUserId: interaction.user.id, textChannel: interaction.channel },
            'Không tìm thấy voice channel để treo 24/24.'
        );
        return '⚠️ Bạn cần vào một **Voice Channel** (hoặc chọn voice channel) trước khi bật treo 24/24!';
    }

    if (!state) {
        const player = createAudioPlayer();
        state = {
            guildId: guild.id,
            client: interaction.client,
            connection: null,
            player,
            queue: [],
            current: null,
            loopMode: 'off',
            skipVotes: new Set(),
            stopVotes: new Set(),
            textChannel: interaction.channel,
            controllerUserId: interaction.user.id,
            homeChannelId: voiceChannel.id,
            stay247: true,
            _generation: 0,
            _manualStopping: false,
            _notifiedMissingVoice: false,
            _cleanup: null
        };

        player.on(AudioPlayerStatus.Idle, () => {
            playNext(guild.id, { forceAdvance: false }).catch(() => {});
        });

        player.on('error', err => {
            console.error('[Music] AudioPlayer error:', err.message || err);
            playNext(guild.id, { forceAdvance: true }).catch(() => {});
        });

        guildQueues.set(guild.id, state);
    } else {
        state.client = interaction.client || state.client;
        state.textChannel = interaction.channel;
        state.controllerUserId = interaction.user.id;
        state.homeChannelId = voiceChannel.id;
        state.stay247 = true;
        state._manualStopping = false;
    }

    const connRes = await connectToVoiceChannelSafe(guild, voiceChannel.id, state);
    if (connRes.error) {
        return connRes.error;
    }

    state.connection = connRes.connection;
    return `🌙 Đã bật **treo voice 24/24** tại <#${voiceChannel.id}> (điều khiển bởi <@${interaction.user.id}>). Nếu ai kéo bot sang voice khác, bot sẽ tự quay lại <#${voiceChannel.id}>.`;
}

function setLoopMode(guildId, mode) {
    const state = guildQueues.get(guildId);
    if (!state) return null;
    if (!['off', 'single', 'all'].includes(mode)) return null;
    state.loopMode = mode;
    return state.loopMode;
}

function getLoopMode(guildId) {
    const state = guildQueues.get(guildId);
    return state ? state.loopMode : 'off';
}

function removeQueueItemAt(guildId, index) {
    const state = guildQueues.get(guildId);
    if (!state || !Array.isArray(state.queue)) return null;
    if (index < 0 || index >= state.queue.length) return null;
    const [removed] = state.queue.splice(index, 1);
    return removed || null;
}


function startPlaylist247Watcher(guildId, playlistUrl, knownTitles = new Set()) {
    stopPlaylist247Sync(guildId);
    const timer = setInterval(() => {
        syncPlaylist247Once(guildId, playlistUrl).catch(err => {
            console.error('[Song247 Sync] Lỗi:', err.message || err);
        });
    }, PLAYLIST_SYNC_INTERVAL_MS);

    playlist247Watchers.set(guildId, { timer, url: playlistUrl, knownTitles });
}

async function restoreSong247OnBoot(client) {
    if (!client) return;
    attachVoiceMoveGuard(client);

    const store = loadSong247State();
    for (const [guildId, cfg] of Object.entries(store)) {
        if (!cfg?.enabled || !cfg?.channelId) continue;

        const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
        if (!guild) continue;

        const textChannel = cfg.textChannelId
            ? await client.channels.fetch(cfg.textChannelId).catch(() => null)
            : null;

        const player = createAudioPlayer();
        const state = {
            guildId,
            client,
            connection: null,
            player,
            queue: [],
            current: null,
            loopMode: 'all',
            skipVotes: new Set(),
            stopVotes: new Set(),
            textChannel: textChannel?.isTextBased() ? textChannel : null,
            controllerUserId: cfg.controllerUserId || null,
            homeChannelId: cfg.channelId,
            stay247: true,
            _generation: 0,
            _manualStopping: false,
            _notifiedMissingVoice: false,
            _advancing: false,
            _cleanup: null
        };

        player.on(AudioPlayerStatus.Idle, () => playNext(guildId, { forceAdvance: false }).catch(() => {}));
        player.on('error', err => {
            console.error('[Music] AudioPlayer error:', err.message || err);
            playNext(guildId, { forceAdvance: true }).catch(() => {});
        });

        guildQueues.set(guildId, state);

        const connRes = await connectToVoiceChannelSafe(guild, cfg.channelId, state);
        if (connRes.error) continue;
        state.connection = connRes.connection;

        const playlistUrl = cfg.playlistUrl || DEFAULT_247_PLAYLIST_URL;
        const collection = await resolveSpotifyCollection(playlistUrl).catch(() => null);
        const knownTitles = new Set();

        if (collection?.tracks?.length) {
            for (const track of collection.tracks) {
                const key = normalizeTrackKey(track.title);
                if (!key || knownTitles.has(key)) continue;
                knownTitles.add(key);
                state.queue.push({
                    ...track,
                    requesterId: cfg.controllerUserId || client.user.id,
                    requesterTag: 'Spotify 24/7 Restore'
                });
            }
        }

        startPlaylist247Watcher(guildId, playlistUrl, knownTitles);
        if (state.queue.length > 0) {
            await playNext(guildId, { forceAdvance: true }).catch(() => {});
        }
    }
}

async function playNext(guildId, { forceAdvance = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state || state._manualStopping || state._advancing) return;

    state._advancing = true;
    const gen = state._generation || 0;

    try {
        if (state._cleanup) {
            state._cleanup();
            state._cleanup = null;
        }

        state.skipVotes.clear();

        let nextTrack = null;
        if (!forceAdvance && state.loopMode === 'single' && state.current) {
            nextTrack = state.current;
        } else {
            if (state.loopMode === 'all' && state.current) {
                state.queue.push(state.current);
            }
            nextTrack = state.queue.shift() || null;
        }

        if (state._generation !== gen) return;

        if (!nextTrack) {
            state.current = null;
            if (state.textChannel && state.textChannel.isTextBased()) {
                state.textChannel.send('✅ Đã phát hết danh sách nhạc trong hàng đợi.').catch(() => {});
            }
            return;
        }

        state.current = nextTrack;

        if (state.connection) {
            await entersState(state.connection, VoiceConnectionStatus.Ready, 15_000);
        }
        if (state._generation !== gen) return;

        const ytdlpBin = await ensureYtDlpReady();
        if (state._generation !== gen) return;

        const { stream, cleanup } = createStreamFromQuery(nextTrack.streamSource, ytdlpBin, nextTrack);
        if (state._generation !== gen) {
            cleanup();
            return;
        }

        state._cleanup = cleanup;
        const resource = createAudioResource(stream, { inputType: StreamType.Raw });
        state.player.play(resource);

        stream.once('close', () => {
            const cur = guildQueues.get(guildId);
            if (!cur || cur._manualStopping || cur._generation !== gen) return;
            if (cur.player.state.status !== AudioPlayerStatus.Playing) {
                playNext(guildId, { forceAdvance: false }).catch(() => {});
            }
        });

        if (state.textChannel && state.textChannel.isTextBased()) {
            const loopBadge =
                state.loopMode === 'single' ? ' • 🔂 Loop Single'
                    : state.loopMode === 'all' ? ' • 🔁 Loop All' : '';
            state.textChannel
                .send(`🎶 Đang phát: **${nextTrack.title}** (${nextTrack.sourceLabel || 'Audio'}${loopBadge})`)
                .catch(() => {});
        }
    } catch (err) {
        if (state._generation !== gen) return;
        console.error('[Music] Lỗi phát bài:', err.message || err);
        if (state._cleanup) {
            state._cleanup();
            state._cleanup = null;
        }
        state._advancing = false;
        await playNext(guildId, { forceAdvance: true });
        return;
    } finally {
        state._advancing = false;
    }
}

async function ensureGuildMusicState(interaction) {
    if (interaction.client) {
        attachVoiceMoveGuard(interaction.client);
    }

    let state = guildQueues.get(interaction.guildId);

    if (state?.stay247 || isSong247Persisted(interaction.guildId)) {
        const homeText = state?.homeChannelId ? `<#${state.homeChannelId}>` : 'voice 24/7 hiện tại';
        return {
            error: `🔒 Bot đang chạy **/song247** tại ${homeText}. Hãy dùng **/song247 off** trước rồi mới phát nhạc ở voice khác.`
        };
    }

    const targetVoiceChannel =
        (state?.stay247 && state?.homeChannelId
            ? interaction.guild.channels.cache.get(state.homeChannelId) ||
              (await interaction.guild.channels.fetch(state.homeChannelId).catch(() => null))
            : null) || interaction.member?.voice?.channel;

    if (!targetVoiceChannel || !targetVoiceChannel.isVoiceBased()) {
        await notifyControllerMissingVoiceOrRole(
            state || { controllerUserId: interaction.user.id, textChannel: interaction.channel },
            'Không tìm thấy voice channel để phát nhạc.'
        );
        return { error: '⚠️ Bạn cần vào một **Voice Channel** (hoặc bật treo voice 24/24 trước) để dùng lệnh phát nhạc!' };
    }

    if (!state) {
        const player = createAudioPlayer();

        state = {
            guildId: interaction.guildId,
            client: interaction.client,
            connection: null,
            player,
            queue: [],
            current: null,
            loopMode: 'off',
            skipVotes: new Set(),
            stopVotes: new Set(),
            textChannel: interaction.channel,
            controllerUserId: interaction.user.id,
            homeChannelId: targetVoiceChannel.id,
            stay247: false,
            _generation: 0,
            _manualStopping: false,
            _notifiedMissingVoice: false,
            _cleanup: null
        };

        player.on(AudioPlayerStatus.Idle, () => {
            playNext(interaction.guildId, { forceAdvance: false }).catch(() => {});
        });

        player.on('error', err => {
            console.error('[Music] AudioPlayer error:', err.message || err);
            playNext(interaction.guildId, { forceAdvance: true }).catch(() => {});
        });

        guildQueues.set(interaction.guildId, state);
    } else {
        state.client = interaction.client || state.client;
        state.textChannel = interaction.channel;
        state._manualStopping = false;

        if (!state.stay247) {
            state.controllerUserId = interaction.user.id;
            state.homeChannelId = targetVoiceChannel.id;
        }
    }

    const activeChannelId = state.stay247 && state.homeChannelId
        ? state.homeChannelId
        : targetVoiceChannel.id;

    const connRes = await connectToVoiceChannelSafe(interaction.guild, activeChannelId, state);
    if (connRes.error) {
        return { error: connRes.error };
    }

    state.connection = connRes.connection;
    return { state };
}

async function enqueueAndPlay(interaction, track) {
    const rawSource = String(track?.streamSource || track?.title || '').trim();
    const isAnyUrl = /^https?:\/\//i.test(rawSource);
    const spotifyParsed = isAnyUrl ? parseSpotifyUrl(rawSource) : null;

    if (spotifyParsed && (spotifyParsed.type === 'playlist' || spotifyParsed.type === 'album')) {
        const collection = await resolveSpotifyCollection(rawSource);
        if (!collection || !Array.isArray(collection.tracks) || collection.tracks.length === 0) {
            return '⚠️ Không lấy được bài hát nào từ link Spotify này (hãy kiểm tra playlist có đang để Private không).';
        }
        return enqueueManyAndPlay(interaction, collection.tracks, collection.title);
    }

    const resolvedTrack = { ...track };

    if (spotifyParsed && spotifyParsed.type === 'track') {
        const resolvedName = await resolveSpotifyTrackTitle(rawSource);
        if (resolvedName) {
            resolvedTrack.title = resolvedName;
            resolvedTrack.streamSource = resolvedName;
            resolvedTrack.sourceLabel = 'Spotify';
        }
    } else if (!isAnyUrl) {
        const spotifyHit = await searchSpotifyTrackByQuery(rawSource);
        if (spotifyHit?.title) {
            resolvedTrack.title = spotifyHit.title;
            resolvedTrack.streamSource = spotifyHit.title;
            resolvedTrack.sourceLabel = 'Spotify';
        }
    }

    const { state, error } = await ensureGuildMusicState(interaction);
    if (error) return error;

    const gen = state._generation || 0;

    const enrichedTrack = {
        ...resolvedTrack,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.username
    };

    const wasIdle = !state.current && state.queue.length === 0;
    state.queue.push(enrichedTrack);

    if (wasIdle && state._generation === gen) {
        await playNext(interaction.guildId, { forceAdvance: true });
        return `▶️ Đã thêm và đang phát trong <#${state.homeChannelId}>: **${enrichedTrack.title}** (bởi <@${interaction.user.id}>)`;
    }

    return `➕ Đã thêm vào hàng đợi (#${state.queue.length}) tại <#${state.homeChannelId}>: **${enrichedTrack.title}** (bởi <@${interaction.user.id}>)`;
}

async function enqueueManyAndPlay(interaction, tracks, playlistTitle = 'Spotify Playlist') {
    if (!Array.isArray(tracks) || tracks.length === 0) {
        return '⚠️ Không tìm thấy bài hát nào hợp lệ trong playlist này.';
    }

    const { state, error } = await ensureGuildMusicState(interaction);
    if (error) return error;

    const gen = state._generation || 0;

    const enrichedTracks = tracks.map(t => ({
        ...t,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.username
    }));

    const wasIdle = !state.current && state.queue.length === 0;
    state.queue.push(...enrichedTracks);

    if (wasIdle && state._generation === gen) {
        await playNext(interaction.guildId, { forceAdvance: true });
        return `📑 Đã thêm **${enrichedTracks.length} bài** từ **${playlistTitle}** và đang phát tại <#${state.homeChannelId}>: **${enrichedTracks[0].title}** (bởi <@${interaction.user.id}>)`;
    }

    return `📑 Đã thêm **${enrichedTracks.length} bài** từ **${playlistTitle}** vào cuối hàng đợi tại <#${state.homeChannelId}> (tổng chờ: **${state.queue.length}** bài, bởi <@${interaction.user.id}>)`;
}

async function syncPlaylist247Once(guildId, playlistUrl = DEFAULT_247_PLAYLIST_URL) {
    const watcher = playlist247Watchers.get(guildId);
    const state = guildQueues.get(guildId);
    if (!watcher || !state || !state.stay247) {
        stopPlaylist247Sync(guildId);
        return { addedCount: 0, total: 0 };
    }

    const collection = await resolveSpotifyCollection(playlistUrl);
    if (!collection || !Array.isArray(collection.tracks) || collection.tracks.length === 0) {
        return { addedCount: 0, total: 0 };
    }

    const newlyAdded = [];
    for (const track of collection.tracks) {
        const key = normalizeTrackKey(track.title);
        if (!key || watcher.knownTitles.has(key)) continue;

        watcher.knownTitles.add(key);
        newlyAdded.push({
            ...track,
            requesterId: state.controllerUserId,
            requesterTag: 'Spotify 24/7 Sync'
        });
    }

    if (newlyAdded.length > 0) {
        const wasIdle = !state.current && state.queue.length === 0;
        state.queue.push(...newlyAdded);

        if (state.textChannel && state.textChannel.isTextBased()) {
            const previewNames = newlyAdded.slice(0, 5).map(t => `• **${t.title}**`).join('\n');
            const moreText = newlyAdded.length > 5 ? `\n...và **${newlyAdded.length - 5}** bài khác.` : '';
            state.textChannel
                .send(`🆕 Phát hiện **${newlyAdded.length} bài mới** trong playlist **${collection.title}**, đã tự thêm vào hàng đợi:\n${previewNames}${moreText}`)
                .catch(() => {});
        }

        if (wasIdle) {
            await playNext(guildId, { forceAdvance: true }).catch(() => {});
        }
    }

    return {
        addedCount: newlyAdded.length,
        total: collection.tracks.length,
        title: collection.title
    };
}

async function startSong247(interaction, playlistUrl = DEFAULT_247_PLAYLIST_URL) {
    const guildId = interaction.guildId;
    if (!guildId) {
        return '⚠️ Lệnh này chỉ dùng được bên trong server.';
    }

    const stayMsg = await setStay247(interaction, true);
    const state = guildQueues.get(guildId);
    if (!state || !state.stay247) {
        return stayMsg;
    }

    setPersistedSong247(guildId, {
        enabled: true,
        channelId: state.homeChannelId,
        playlistUrl,
        controllerUserId: interaction.user.id,
        textChannelId: interaction.channelId
    });

    state.loopMode = 'all';
    stopPlaylist247Sync(guildId);

    const collection = await resolveSpotifyCollection(playlistUrl);
    if (!collection || !Array.isArray(collection.tracks) || collection.tracks.length === 0) {
        return `${stayMsg}\n⚠️ Không đọc được bài hát nào từ playlist Spotify (kiểm tra playlist có đang để **Public** không).`;
    }

    const knownTitles = new Set();
    const initialTracks = [];
    for (const track of collection.tracks) {
        const key = normalizeTrackKey(track.title);
        if (!key || knownTitles.has(key)) continue;
        knownTitles.add(key);
        initialTracks.push({
            ...track,
            requesterId: interaction.user.id,
            requesterTag: 'Spotify 24/7'
        });
    }

    bumpStateGeneration(state);
    state.queue.splice(0, state.queue.length, ...initialTracks);
    state.current = null;
    if (state._cleanup) {
        state._cleanup();
        state._cleanup = null;
    }

    const timer = setInterval(() => {
        syncPlaylist247Once(guildId, playlistUrl).catch(err => {
            console.error('[Song247 Sync] Lỗi:', err.message || err);
        });
    }, PLAYLIST_SYNC_INTERVAL_MS);

    playlist247Watchers.set(guildId, {
        timer,
        url: playlistUrl,
        knownTitles
    });

    await playNext(guildId, { forceAdvance: true }).catch(() => {});

    return (
        `${stayMsg}\n` +
        `🔁 Đã bật **Loop All** và phát **${initialTracks.length} bài** từ playlist **${collection.title}**.\n` +
        `🔄 Bot sẽ tự động kiểm tra bài mới mỗi **5 phút** và cập nhật vào hàng đợi.`
    );
}

function handleSkipCommand(guildId, userId) {
    const state = guildQueues.get(guildId);
    if (!state || !state.current) {
        return { status: 'no_playing' };
    }

    const isRequester = state.current.requesterId === userId || state.controllerUserId === userId;
    state.skipVotes.add(userId);

    if (isRequester || state.skipVotes.size >= VOTE_THRESHOLD) {
        state.skipVotes.clear();
        playNext(guildId, { forceAdvance: true }).catch(() => {});
        return {
            status: 'skipped',
            byRequester: isRequester
        };
    }

    return {
        status: 'voted',
        votes: state.skipVotes.size,
        needed: VOTE_THRESHOLD
    };
}

function handleStopCommand(guildId, userId) {
    const state = guildQueues.get(guildId);
    if (!state) {
        return { status: 'no_playing' };
    }

    if (state.controllerUserId && state.controllerUserId !== userId) {
        return {
            status: 'not_controller',
            controllerUserId: state.controllerUserId
        };
    }

    const stayActive = Boolean(state.stay247);
    stopAndLeave(guildId, { force: false });

    return {
        status: 'stopped',
        stayedInVoice: stayActive,
        clearedOnly: stayActive
    };
}

function stopAndLeave(guildId, { force = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state) return false;

    if (state.stay247 && !force) {
        bumpStateGeneration(state);
        state.queue.splice(0, state.queue.length);
        state.current = null;
        state.skipVotes.clear();
        state.stopVotes.clear();

        if (state._cleanup) {
            state._cleanup();
            state._cleanup = null;
        }

        try { state.player.stop(true); } catch {}

        state._manualStopping = false;
        if (state.homeChannelId && state.client) {
            const guild = state.client.guilds.cache.get(guildId);
            if (guild) {
                restoreHomeVoiceChannel(guild, state).catch(() => {});
            }
        }
        return true;
    }

    stopPlaylist247Sync(guildId);
    setPersistedSong247(guildId, null);
    bumpStateGeneration(state);
    state._manualStopping = true;
    state.stay247 = false;
    state.queue.splice(0, state.queue.length);
    state.current = null;
    state.skipVotes.clear();
    state.stopVotes.clear();

    if (state._cleanup) {
        state._cleanup();
        state._cleanup = null;
    }

    try { state.player.stop(true); } catch {}
    try { state.connection?.destroy(); } catch {}
    guildQueues.delete(guildId);
    return true;
}

module.exports = {
    DEFAULT_247_PLAYLIST_URL,
    getGuildQueue,
    parseSpotifyUrl,
    resolveSpotifyTrackTitle,
    resolveSpotifyCollection,
    searchSpotifyTrackByQuery,
    setStay247,
    attachVoiceMoveGuard,
    setLoopMode,
    getLoopMode,
    removeQueueItemAt,
    enqueueAndPlay,
    enqueueManyAndPlay,
    syncPlaylist247Once,
    startSong247,
    stopPlaylist247Sync,
    handleSkipCommand,
    handleStopCommand,
    stopAndLeave
};
