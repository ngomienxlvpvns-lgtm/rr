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
const LINUX_YTDLP_PATH = '/tmp/yt-dlp';
const LINUX_YTDLP_URL =
    'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_linux';

const guildQueues = new Map();
let downloadingYtDlpPromise = null;
let voiceGuardAttached = false;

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

/**
 * Ping người khởi tạo/điều khiển khi không tìm thấy voice channel hoặc thiếu role/quyền vào voice
 */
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

/**
 * Gắn listener theo dõi nếu bot bị move sang voice khác hoặc bị kéo khỏi voice gốc
 */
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

        // Bot bị move sang voice channel khác
        if (newState.channelId && newState.channelId !== targetChannelId) {
            await restoreHomeVoiceChannel(guild, state).catch(() => {});
            return;
        }

        // Bot bị đá/rời voice khi đang bật chế độ 24/24
        if (!newState.channelId && state.stay247) {
            await restoreHomeVoiceChannel(guild, state).catch(() => {});
        }
    });
}

/**
 * Bật/tắt chế độ treo voice 24/24 tại voice hiện tại hoặc voice chỉ định
 */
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
        if (!state) {
            return 'ℹ️ Bot hiện không ở trong voice channel nào.';
        }
        state.stay247 = false;
        state.homeChannelId = null;
        return '⏹️ Đã **tắt** chế độ treo voice 24/24. Bạn có thể dùng `/stop` để bot rời voice.';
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

async function playNext(guildId, { forceAdvance = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state || state._manualStopping) return;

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
        if (state.connection) {
            await entersState(state.connection, VoiceConnectionStatus.Ready, 15_000);
        }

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

async function ensureGuildMusicState(interaction) {
    if (interaction.client) {
        attachVoiceMoveGuard(interaction.client);
    }

    let state = guildQueues.get(interaction.guildId);

    // Ưu tiên voice đang treo 24/24 nếu có; nếu chưa có thì dùng voice của người gọi lệnh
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

        // Nếu chưa bật 24/24 thì cập nhật controllerUserId thành người gọi lệnh mới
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
    const { state, error } = await ensureGuildMusicState(interaction);
    if (error) return error;

    const enrichedTrack = {
        ...track,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.username
    };

    const wasIdle = !state.current && state.queue.length === 0;
    state.queue.push(enrichedTrack);

    if (wasIdle) {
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

    const enrichedTracks = tracks.map(t => ({
        ...t,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.username
    }));

    const wasIdle = !state.current && state.queue.length === 0;
    state.queue.push(...enrichedTracks);

    if (wasIdle) {
        await playNext(interaction.guildId, { forceAdvance: true });
        return `📑 Đã thêm **${enrichedTracks.length} bài** từ **${playlistTitle}** và đang phát tại <#${state.homeChannelId}>: **${enrichedTracks[0].title}** (bởi <@${interaction.user.id}>)`;
    }

    return `📑 Đã thêm **${enrichedTracks.length} bài** từ **${playlistTitle}** vào cuối hàng đợi tại <#${state.homeChannelId}> (tổng chờ: **${state.queue.length}** bài, bởi <@${interaction.user.id}>)`;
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

    const clearedOnly = stopAndLeave(guildId, { force: false });
    return {
        status: 'stopped',
        stayedInVoice: Boolean(state.stay247),
        clearedOnly
    };
}

function stopAndLeave(guildId, { force = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state) return false;

    // Xóa toàn bộ nhạc và dừng luồng phát hiện tại
    state.queue = [];
    state.current = null;
    state.skipVotes.clear();
    state.stopVotes.clear();

    if (state._cleanup) {
        state._cleanup();
        state._cleanup = null;
    }

    try { state.player.stop(true); } catch {}

    // Nếu stay 24/24 đang bật và không ép rời phòng: chỉ xóa nhạc, giữ nguyên voice
    if (state.stay247 && !force) {
        state._manualStopping = false;
        if (state.homeChannelId && state.connection && state.client) {
            const guild = state.client.guilds.cache.get(guildId);
            if (guild) {
                restoreHomeVoiceChannel(guild, state).catch(() => {});
            }
        }
        return true;
    }

    // Nếu stay 24/24 đang tắt hoặc ép rời: mới thoát hẳn voice và xóa state
    state._manualStopping = true;
    state.stay247 = false;
    try { state.connection?.destroy(); } catch {}
    guildQueues.delete(guildId);
    return true;
}

function stopAndLeave(guildId, { force = false } = {}) {
    const state = guildQueues.get(guildId);
    if (!state) return false;

    if (state.stay247 && !force) {
        return false;
    }

    state._manualStopping = true;
    state.stay247 = false;
    state.queue = [];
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
    getGuildQueue,
    setStay247,
    attachVoiceMoveGuard,
    setLoopMode,
    getLoopMode,
    removeQueueItemAt,
    enqueueAndPlay,
    enqueueManyAndPlay,
    handleSkipCommand,
    handleStopCommand,
    stopAndLeave
};
