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
    ytdlp.stderr.on('data', chunk => {
        ytdlpErr += chunk.toString();
    });

    ffmpeg.stderr.on('data', chunk => {
        const msg = chunk.toString().trim();
        if (msg) console.error('[Music][ffmpeg]', msg);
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
        onDone(ok, errText);
    };

    ytdlp.on('close', code => {
        const trimmedErr = ytdlpErr.trim();
        if (code === 0) {
            finish(true, trimmedErr);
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
        const isUrl = /^https?:\/\//i.test(queryOrUrl);
        const isYouTubeUrl = isUrl && /(?:youtube\.com|youtu\.be)/i.test(queryOrUrl);

        let searchQuery = null;

        if (isYouTubeUrl) {
            const titleFromMeta = trackMeta?.title && !/^https?:\/\//i.test(trackMeta.title)
                ? trackMeta.title
                : null;
            const titleFromOembed = titleFromMeta || await resolveYouTubeTitleForFallback(queryOrUrl);
            searchQuery = titleFromOembed || queryOrUrl;
            console.log(`[Music] Chuyển link YouTube sang tìm trên SoundCloud: "${searchQuery}"`);
        } else if (isUrl) {
            stopCurrentAttempt = runYtDlpToFfmpeg(
                ytdlpBin,
                queryOrUrl,
                [],
                outStream,
                () => {
                    if (!outStream.destroyed) outStream.end();
                }
            );
            return;
        } else {
            searchQuery = queryOrUrl
                .replace(/^(ytsearch\d*:|scsearch\d*:)/i, '')
                .trim() || queryOrUrl;
        }

        const candidates = await listSoundCloudUrls(ytdlpBin, searchQuery, 5);
        const targets = candidates.length > 0 ? candidates : [`scsearch1:${searchQuery}`];

        for (const candidateUrl of targets) {
            if (cancelled || outStream.destroyed) break;

            const success = await new Promise(resolve => {
                stopCurrentAttempt = runYtDlpToFfmpeg(
                    ytdlpBin,
                    candidateUrl,
                    [],
                    outStream,
                    (ok, errText) => {
                        if (!ok && /DRM protected/i.test(errText)) {
                            console.warn(`[Music] Bỏ qua track DRM trên SoundCloud: ${candidateUrl}`);
                        }
                        resolve(ok);
                    }
                );
            });

            if (success) break;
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
