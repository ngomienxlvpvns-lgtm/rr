let spotifyToken = { value: null, expiresAt: 0 };

async function getSpotifyToken() {
    const now = Date.now();
    if (spotifyToken.value && now < spotifyToken.expiresAt - 60_000) {
        return spotifyToken.value;
    }

    const id = (process.env.SPOTIFY_CLIENT_ID || '').trim();
    const secret = (process.env.SPOTIFY_CLIENT_SECRET || '').trim();
    if (!id || !secret) return null;

    const basic = Buffer.from(`${id}:${secret}`).toString('base64');
    const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials'
    });

    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data?.access_token) return null;

    spotifyToken = {
        value: data.access_token,
        expiresAt: now + Number(data.expires_in || 3600) * 1000
    };
    return spotifyToken.value;
}

async function resolveSpotifyTrack(url) {
    const match = url.match(/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?track\/([a-zA-Z0-9]+)/);
    if (!match) return null;

    const trackId = match[1];
    const token = await getSpotifyToken();
    if (!token) {
        return {
            title: `Spotify Track (${trackId})`,
            streamSource: `spotify track ${trackId}`,
            sourceLabel: 'Spotify'
        };
    }

    const res = await fetch(`https://api.spotify.com/v1/tracks/${trackId}`, {
        headers: { 'Authorization': `Bearer ${token}` }
    });

    if (!res.ok) {
        return {
            title: `Spotify Track (${trackId})`,
            streamSource: `spotify track ${trackId}`,
            sourceLabel: 'Spotify'
        };
    }

    const info = await res.json().catch(() => null);
    const artistNames = Array.isArray(info?.artists)
        ? info.artists.map(a => a.name).join(', ')
        : '';
    const trackName = info?.name || trackId;
    const fullLabel = artistNames ? `${trackName} - ${artistNames}` : trackName;

    return {
        title: fullLabel,
        streamSource: fullLabel,
        sourceLabel: 'Spotify'
    };
}

async function searchYouTubeTitleIfKeyExists(query) {
    const apiKey = (process.env.YOUTUBE_API_KEY || '').trim();
    if (!apiKey) return null;

    const params = new URLSearchParams({
        part: 'snippet',
        q: query,
        type: 'video',
        maxResults: '1',
        key: apiKey
    });

    const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params.toString()}`).catch(() => null);
    if (!res || !res.ok) return null;

    const json = await res.json().catch(() => null);
    const item = json?.items?.[0];
    if (!item?.id?.videoId) return null;

    return {
        title: item.snippet?.title || query,
        streamSource: `https://www.youtube.com/watch?v=${item.id.videoId}`,
        sourceLabel: 'YouTube API'
    };
}

async function resolveMusicQuery(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) throw new Error('EMPTY_QUERY');

    if (trimmed.includes('open.spotify.com/track/')) {
        const sp = await resolveSpotifyTrack(trimmed);
        if (sp) return sp;
    }

    if (/^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)) {
        return {
            title: trimmed,
            streamSource: trimmed,
            sourceLabel: 'YouTube'
        };
    }

    const ytApiHit = await searchYouTubeTitleIfKeyExists(trimmed);
    if (ytApiHit) return ytApiHit;

    return {
        title: trimmed,
        streamSource: trimmed,
        sourceLabel: 'YouTube Search'
    };
}

module.exports = {
    resolveMusicQuery
};
