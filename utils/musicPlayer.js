const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { PassThrough } = require('stream');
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
const LINUX_YTDLP_PATH = '/tmp/yt-dlp';
const LINUX_YTDLP_URL =
    'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_linux';

const guildQueues = new Map();
let downloadingYtDlpPromise = null;

function getGuildQueue(guildId) {
    return guildQueues.get(guildId) || null;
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

/**
 * Làm sạch chuỗi query/tiêu đề để tìm kiếm trên SoundCloud / Audius / Archive
 */
function sanitizeMusicQuery(raw, { simplifyTitle = false } = {}) {
    if (!raw) return '';
    let text = String(raw).trim();

    // Bỏ tiền tố lệnh / option nếu lỡ truyền vào
    text = text.replace(/^\/play\b/i, '').trim();
    text = text.replace(/^\bquery\s*:\s*/i, '').trim();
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

function runYtDlpToFfmpeg(ytdlpBin, target, extraArgs, outStream, onDone) {
    const args = [
        '-f', 'ba/b',
        '-o', '-',
        '--no-playlist',
        '--no-warnings',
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
    let hasAudioBytes = false;

    ytdlp.stderr.on('data', chunk => {
        ytdlpErr += chunk.toString();
    });

    ffmpeg.stderr.on('data', chunk => {
        const msg = chunk.toString().trim();
        if (msg) console.error('[Music][ffmpeg]', msg);
    });

    ffmpeg.stdout.on('data', chunk => {
        if (chunk && chunk.length > 0) {
            hasAudioBytes = true;
        }
    });

    ytdlp.stdout.on('error', () => {});
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stdout.on('error', () => {});
    outStream.on('error', () => {});

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdout.pipe(outStream, { end: false });

    let finished = false;
    const finish = (ok, errText = '') => {
        if (finished) return;
        finished = true;
        try { ffmpeg.stdout.unpipe(outStream); } catch {}
        try { ytdlp.kill('SIGKILL'); } catch {}
        try { ffmpeg.kill('SIGKILL'); } catch {}
        onDone(ok && hasAudioBytes, errText);
    };

    ytdlp.on('close', code => {
        const trimmedErr = ytdlpErr.trim();
        if (code === 0) {
            setTimeout(() => finish(true, trimmedErr), 250);
        } else {
            if (trimmedErr) {
                console.error(`[Music][yt-dlp exit ${code}]`, trimmedErr);
            }
            finish(false, trimmedErr);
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

    let hasAudioBytes = false;

    ffmpeg.stderr.on('data', chunk => {
        const msg = chunk.toString().trim();
        if (msg) console.error('[Music][ffmpeg-direct]', msg);
    });

    ffmpeg.stdout.on('data', chunk => {
        if (chunk && chunk.length > 0) {
            hasAudioBytes = true;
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
        onDone(ok && hasAudioBytes);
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

async function listSoundCloudUrls(ytdlpBin, query, limit = 5) {
    try {
        const { stdout } = await execFileAsync(ytdlpBin, [
            `scsearch${limit}:${query}`,
            '--flat-playlist',
            '--print', '%(webpage_url)s',
            '--no-warnings'
        ], { timeout: 20_000 });

        return stdout
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(s => /^https?:\/\//i.test(s));
    } catch (err) {
        console.error('[Music] Lỗi tìm kiếm SoundCloud:', err.message || err);
        return [];
    }
}

async function searchAudiusStreamUrls(query, limit = 3) {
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
            .filter(t => t && t.id && t.is_streamable !== false)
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
    let cancelled = false;
    let stopCurrentAttempt = null;

    const cleanup = () => {
        cancelled = true;
        if (stopCurrentAttempt) {
            try { stopCurrentAttempt(); } catch {}
            stopCurrentAttempt = null;
        }
        try { outStream.destroy(); } catch {}
    };

    (async () => {
        const cleanedInput = sanitizeMusicQuery(queryOrUrl, { simplifyTitle: false });
        const urlMatch = cleanedInput.match(/https?:\/\/[^\s]+/i);
        const extractedUrl = urlMatch ? urlMatch[0] : null;
        const isYouTubeUrl = Boolean(extractedUrl && /(?:youtube\.com|youtu\.be)/i.test(extractedUrl));

        let searchQuery = '';

        if (isYouTubeUrl) {
            const titleFromMeta = trackMeta?.title && !/^https?:\/\//i.test(trackMeta.title)
                ? trackMeta.title
                : null;
            const titleFromOembed = titleFromMeta || await resolveYouTubeTitleForFallback(extractedUrl);
            searchQuery = sanitizeMusicQuery(titleFromOembed || cleanedInput, { simplifyTitle: true });
            console.log(`[Music] Chuyển link YouTube sang tìm đa nguồn: "${searchQuery}"`);
        } else if (extractedUrl) {
            stopCurrentAttempt = runYtDlpToFfmpeg(
                ytdlpBin,
                extractedUrl,
                [],
                outStream,
                () => {
                    if (!outStream.destroyed) outStream.end();
                }
            );
            return;
        } else {
            searchQuery = sanitizeMusicQuery(cleanedInput, { simplifyTitle: true }) || cleanedInput;
        }

        if (!searchQuery) {
            if (!outStream.destroyed) outStream.end();
            return;
        }

        // BƯỚC 1: Thử SoundCloud (tối đa 5 kết quả, tự bỏ qua track DRM)
        const scCandidates = await listSoundCloudUrls(ytdlpBin, searchQuery, 5);
        for (const scUrl of scCandidates) {
            if (cancelled || outStream.destroyed) return;

            const ok = await new Promise(resolve => {
                stopCurrentAttempt = runYtDlpToFfmpeg(
                    ytdlpBin,
                    scUrl,
                    [],
                    outStream,
                    (success, errText) => {
                        if (!success && /DRM protected/i.test(errText)) {
                            console.warn(`[Music] SoundCloud dính DRM, thử bản tiếp theo: ${scUrl}`);
                        }
                        resolve(success);
                    }
                );
            });

            if (ok) {
                if (!outStream.destroyed) outStream.end();
                return;
            }
        }

        // BƯỚC 2: Fallback sang Audius
        if (!cancelled && !outStream.destroyed) {
            console.log(`[Music] SoundCloud không khả dụng/DRM, chuyển sang Audius: "${searchQuery}"`);
            const audiusUrls = await searchAudiusStreamUrls(searchQuery, 3);
            for (const streamUrl of audiusUrls) {
                if (cancelled || outStream.destroyed) return;

                const ok = await new Promise(resolve => {
                    stopCurrentAttempt = runDirectUrlToFfmpeg(
                        streamUrl,
                        outStream,
                        success => resolve(success)
                    );
                });

                if (ok) {
                    if (!outStream.destroyed) outStream.end();
                    return;
                }
            }
        }

        // BƯỚC 3: Fallback sang Internet Archive (archive.org)
        if (!cancelled && !outStream.destroyed) {
            console.log(`[Music] Audius không có kết quả, chuyển sang Archive.org: "${searchQuery}"`);
            const archiveUrls = await searchArchiveOrgUrls(searchQuery, 3);
            for (const arcUrl of archiveUrls) {
                if (cancelled || outStream.destroyed) return;

                const ok = await new Promise(resolve => {
                    stopCurrentAttempt = runYtDlpToFfmpeg(
                        ytdlpBin,
                        arcUrl,
                        [],
                        outStream,
                        success => resolve(success)
                    );
                });

                if (ok) {
                    if (!outStream.destroyed) outStream.end();
                    return;
                }
            }
        }

        // BƯỚC 4: Chốt chặn cuối cùng qua YouTube (chỉ chạy khi không phải link bị lỗi format)
        if (!cancelled && !outStream.destroyed && !isYouTubeUrl) {
            console.log(`[Music] Thử nguồn dự phòng cuối (YouTube): "${searchQuery}"`);
            await new Promise(resolve => {
                stopCurrentAttempt = runYtDlpToFfmpeg(
                    ytdlpBin,
                    `ytsearch1:${searchQuery}`,
                    ['-f', 'ba/b', '--extractor-args', 'youtube:player_client=tv_embedded,web'],
                    outStream,
                    success => resolve(success)
                );
            });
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

async function playNext(guildId, { forceAdvance = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state) return;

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

    if (!nextTrack) {
        state.current = null;
        if (state.textChannel && state.textChannel.isTextBased()) {
            state.textChannel.send('✅ Đã phát hết danh sách nhạc trong hàng đợi.').catch(() => {});
        }
        return;
    }

    state.current = nextTrack;

    try {
        await entersState(state.connection, VoiceConnectionStatus.Ready, 15_000);

        const ytdlpBin = await ensureYtDlpReady();
        const { stream, cleanup } = createStreamFromQuery(
            nextTrack.streamSource,
            ytdlpBin,
            nextTrack
        );
        state._cleanup = cleanup;

        const resource = createAudioResource(stream, {
            inputType: StreamType.Raw
        });

        state.player.play(resource);

        if (state.textChannel && state.textChannel.isTextBased()) {
            const loopBadge =
                state.loopMode === 'single'
                    ? ' • 🔂 Loop Single'
                    : state.loopMode === 'all'
                        ? ' • 🔁 Loop All'
                        : '';

            state.textChannel.send(
                `🎶 Đang phát: **${nextTrack.title}** (${nextTrack.sourceLabel || 'Audio'}${loopBadge})`
            ).catch(() => {});
        }
    } catch (err) {
        console.error('[Music] Lỗi phát bài:', err.message || err);
        if (state._cleanup) {
            state._cleanup();
            state._cleanup = null;
        }
        await playNext(guildId, { forceAdvance: true });
    }
}

async function enqueueAndPlay(interaction, track) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
        return '⚠️ Bạn cần vào một **Voice Channel** trước khi dùng lệnh phát nhạc!';
    }

    let state = guildQueues.get(interaction.guildId);

    if (!state) {
        const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: interaction.guildId,
            adapterCreator: interaction.guild.voiceAdapterCreator,
            selfDeaf: true
        });

        const player = createAudioPlayer();
        connection.subscribe(player);

        state = {
            guildId: interaction.guildId,
            connection,
            player,
            queue: [],
            current: null,
            loopMode: 'off',
            skipVotes: new Set(),
            stopVotes: new Set(),
            textChannel: interaction.channel,
            _cleanup: null
        };

        player.on(AudioPlayerStatus.Idle, () => {
            playNext(interaction.guildId, { forceAdvance: false }).catch(() => {});
        });

        player.on('error', err => {
            console.error('[Music] AudioPlayer error:', err.message || err);
            playNext(interaction.guildId, { forceAdvance: true }).catch(() => {});
        });

        connection.on(VoiceConnectionStatus.Disconnected, async () => {
            try {
                await Promise.race([
                    entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
                    entersState(connection, VoiceConnectionStatus.Connecting, 5_000)
                ]);
            } catch {
                stopAndLeave(interaction.guildId);
            }
        });

        guildQueues.set(interaction.guildId, state);
    } else if (state.connection.joinConfig.channelId !== voiceChannel.id) {
        state.connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: interaction.guildId,
            adapterCreator: interaction.guild.voiceAdapterCreator,
            selfDeaf: true
        });
        state.connection.subscribe(state.player);
    }

    state.textChannel = interaction.channel;

    const enrichedTrack = {
        ...track,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.username
    };

    const wasIdle = !state.current && state.queue.length === 0;
    state.queue.push(enrichedTrack);

    if (wasIdle) {
        await playNext(interaction.guildId, { forceAdvance: true });
        return `▶️ Đã thêm và đang phát: **${enrichedTrack.title}** (bởi <@${interaction.user.id}>)`;
    }

    return `➕ Đã thêm vào hàng đợi (#${state.queue.length}): **${enrichedTrack.title}** (bởi <@${interaction.user.id}>)`;
}

function handleSkipCommand(guildId, userId) {
    const state = guildQueues.get(guildId);
    if (!state || !state.current) {
        return { status: 'no_playing' };
    }

    const isRequester = state.current.requesterId === userId;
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

    const isRequester = state.current && state.current.requesterId === userId;
    state.stopVotes.add(userId);

    if (isRequester || state.stopVotes.size >= VOTE_THRESHOLD) {
        stopAndLeave(guildId);
        return {
            status: 'stopped',
            byRequester: isRequester
        };
    }

    return {
        status: 'voted',
        votes: state.stopVotes.size,
        needed: VOTE_THRESHOLD
    };
}

function stopAndLeave(guildId) {
    const state = guildQueues.get(guildId);
    if (!state) return false;
    state.queue = [];
    state.current = null;
    state.skipVotes.clear();
    state.stopVotes.clear();
    if (state._cleanup) {
        state._cleanup();
        state._cleanup = null;
    }
    try { state.player.stop(true); } catch {}
    try { state.connection.destroy(); } catch {}
    guildQueues.delete(guildId);
    return true;
}

module.exports = {
    getGuildQueue,
    setLoopMode,
    getLoopMode,
    removeQueueItemAt,
    enqueueAndPlay,
    handleSkipCommand,
    handleStopCommand,
    stopAndLeave
};
