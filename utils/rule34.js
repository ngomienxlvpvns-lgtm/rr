const R34_API_KEY = (process.env.R34_API_KEY || '').trim();
const R34_USER_ID = (process.env.R34_USER_ID || '').trim();

function hasRule34Credentials() {
    return Boolean(R34_API_KEY && R34_USER_ID);
}

async function fetchRule34Posts(tagQuery, limit = 100, pid = 0) {
    const url = `https://api.rule34.xxx/index.php?page=dapi&s=post&q=index&json=1&limit=${limit}&pid=${pid}&tags=${encodeURIComponent(tagQuery)}&api_key=${encodeURIComponent(R34_API_KEY)}&user_id=${encodeURIComponent(R34_USER_ID)}`;
    const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (DiscordBot/1.0)' }
    });

    if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
    }

    const rawText = await response.text();
    if (!rawText || !rawText.trim()) {
        return [];
    }

    let posts;
    try {
        posts = JSON.parse(rawText);
    } catch {
        throw new Error('INVALID_JSON');
    }

    return Array.isArray(posts) ? posts : [];
}

module.exports = {
    hasRule34Credentials,
    fetchRule34Posts
};