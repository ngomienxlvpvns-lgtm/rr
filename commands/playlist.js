const { SlashCommandBuilder } = require('discord.js');
const { enqueueManyAndPlay } = require('../utils/musicPlayer');

function parseSpotifyPlaylistOrAlbumUrl(rawUrl) {
    if (!rawUrl) return null;
    const cleaned = String(rawUrl).trim();

    // Hỗ trợ cả:
    // - https://open.spotify.com/playlist/5hdBH4mFpIJczIHI0nxqgW?si=...&pt=...
    // - https://open.spotify.com/intl-vi/playlist/5hdBH4mFpIJczIHI0nxqgW?...
    // - https://open.spotify.com/user/xxx/playlist/5hdBH4mFpIJczIHI0nxqgW?...
    // - https://open.spotify.com/album/...
    const match = cleaned.match(
        /https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:user\/[^/]+\/)?(playlist|album)\/([a-zA-Z0-9]+)/i
    );
    if (!match) return null;

    return {
        type: match[1].toLowerCase(),
        id: match[2]
    };
}

async function fetchSpotifyEmbedTracks(type, id, rawUrl = '') {
    const queryPart = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';

    // Bước 1: Thử trang embed
    const embedUrl = `https://open.spotify.com/embed/${type}/${id}${queryPart}`;
    const res = await fetch(embedUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
    });

    let playlistTitle = `Spotify ${type === 'album' ? 'Album' : 'Playlist'}`;
    let tracks = [];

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
                playlistTitle = entity.name || entity.title;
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
                        sourceLabel: 'Spotify Playlist'
                    };
                })
                .filter(Boolean);
        }
    }

    if (tracks.length > 0) {
        return { playlistTitle, tracks };
    }

    // Bước 2: Fallback gọi trang chính kèm ?si=...&pt=... nếu playlist đang để Private có link chia sẻ
    const webUrl = `https://open.spotify.com/${type}/${id}${queryPart}`;
    const webRes = await fetch(webUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
    });

    if (webRes.ok) {
        const webHtml = await webRes.text();
        const ogTitleMatch = webHtml.match(/<meta property="og:title" content="([^"]+)"/i);
        if (ogTitleMatch?.[1]) {
            playlistTitle = ogTitleMatch[1].trim();
        }

        // Bóc các URL track trong trang nếu có
        const trackIds = [...new Set(
            [...webHtml.matchAll(/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/g)].map(m => m[1])
        )];

        for (const trackId of trackIds.slice(0, 50)) {
            try {
                const oembedRes = await fetch(
                    `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`
                );
                if (!oembedRes.ok) continue;
                const oembed = await oembedRes.json();
                const title = String(oembed?.title || '').trim();
                if (!title) continue;
                tracks.push({
                    title,
                    streamSource: title,
                    sourceLabel: 'Spotify Playlist'
                });
            } catch {}
        }
    }

    return { playlistTitle, tracks };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('playlist')
        .setDescription('Thêm toàn bộ bài hát từ link Playlist / Album Spotify vào hàng đợi')
        .addStringOption(option =>
            option
                .setName('link')
                .setDescription('Link Playlist hoặc Album Spotify (ví dụ: https://open.spotify.com/playlist/...)')
                .setRequired(true)
        )
        .addIntegerOption(option =>
            option
                .setName('gioi_han')
                .setDescription('Số bài tối đa muốn thêm (mặc định 50, tối đa 100)')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(false)
        ),

    async execute(interaction) {
        const rawLink = interaction.options.getString('link', true);
        const limit = interaction.options.getInteger('gioi_han') || 50;

        const parsed = parseSpotifyPlaylistOrAlbumUrl(rawLink);
        if (!parsed) {
            return interaction.reply({
                content: '⚠️ Link không hợp lệ! Hãy dán đúng link **Playlist** hoặc **Album** của Spotify (dạng `https://open.spotify.com/playlist/...`).',
                ephemeral: true
            });
        }

        await interaction.deferReply();

        try {
            const { playlistTitle, tracks } = await fetchSpotifyEmbedTracks(parsed.type, parsed.id);
            if (!tracks || tracks.length === 0) {
                return interaction.editReply('⚠️ Không lấy được bài hát nào từ link Spotify này (có thể playlist đang để riêng tư).');
            }

            const slicedTracks = tracks.slice(0, limit);
            const replyText = await enqueueManyAndPlay(interaction, slicedTracks, playlistTitle);
            return interaction.editReply(replyText);
        } catch (err) {
            console.error('[Playlist] Lỗi thêm playlist Spotify:', err.message || err);
            return interaction.editReply(`❌ Lỗi khi tải playlist Spotify: ${err.message || err}`);
        }
    }
};
