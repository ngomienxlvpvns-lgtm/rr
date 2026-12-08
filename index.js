const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const fs = require('fs');
const express = require('express');
require('dotenv').config();

// --- 1. WEB SERVER GIỮ BOT CHẠY 24/7 ---
const app = express();
app.get('/', (req, res) => res.send('Bot dang hoat dong 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web server keep-alive da bat!'));

// --- 2. CẤU HÌNH BOT ---
const TOKEN = (process.env.TOKEN || '').trim();
const CLIENT_ID = (process.env.CLIENT_ID || '').trim();
const R34_API_KEY = (process.env.R34_API_KEY || '').trim();
const R34_USER_ID = (process.env.R34_USER_ID || '').trim();
const DATA_FILE = './data.json';
const SENT_VIDEOS_FILE = './sent_videos.json';
const MAX_GLOBAL_VIDEOS = 500; // Tổng video lưu tối đa toàn bot
const MAX_PER_USER_VIDEOS = 80; // Số video lưu tối đa cho mỗi người dùng

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// Hàm đọc/ghi dữ liệu vật phẩm
function loadData() {
    if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({}, null, 2));
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}
function saveData(data) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function loadSentVideos() {
    const fallback = { global: [], users: {} };
    if (!fs.existsSync(SENT_VIDEOS_FILE)) {
        saveSentVideos(fallback);
        return fallback;
    }

    const raw = fs.readFileSync(SENT_VIDEOS_FILE, 'utf8').trim();
    if (!raw) {
        saveSentVideos(fallback);
        return fallback;
    }

    try {
        const parsed = JSON.parse(raw);
        return {
            global: Array.isArray(parsed.global) ? parsed.global : [],
            users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {}
        };
    } catch {
        saveSentVideos(fallback);
        return fallback;
    }
}

function saveSentVideos(store) {
    if (!store || typeof store !== 'object') return;
    if (!Array.isArray(store.global)) store.global = [];
    if (!store.users || typeof store.users !== 'object') store.users = {};

    // 1. Cắt bớt lịch sử toàn cục, giữ các video mới nhất
    if (store.global.length > MAX_GLOBAL_VIDEOS) {
        store.global = store.global.slice(-MAX_GLOBAL_VIDEOS);
    }

    // 2. Cắt bớt lịch sử từng user và xóa user rỗng để tiết kiệm dung lượng
    for (const uid of Object.keys(store.users)) {
        if (!Array.isArray(store.users[uid])) {
            delete store.users[uid];
            continue;
        }
        if (store.users[uid].length > MAX_PER_USER_VIDEOS) {
            store.users[uid] = store.users[uid].slice(-MAX_PER_USER_VIDEOS);
        }
        if (store.users[uid].length === 0) {
            delete store.users[uid];
        }
    }

    // 3. Ghi nguyên tử qua file tạm để tránh hỏng JSON khi nhiều người dùng gọi cùng lúc
    const tmpFile = `${SENT_VIDEOS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store));
    fs.renameSync(tmpFile, SENT_VIDEOS_FILE);
}

function recordSentVideo(store, userId, vid, query) {
    if (!store || typeof store !== 'object') return;
    if (!Array.isArray(store.global)) store.global = [];
    if (!store.users || typeof store.users !== 'object') store.users = {};
    if (!Array.isArray(store.users[userId])) store.users[userId] = [];

    const entry = {
        i: String(vid.id),
        u: vid.file_url,
        q: query || '',
        t: Date.now()
    };

    store.global = store.global.filter(x => x && x.u !== entry.u && x.i !== entry.i);
    store.global.push(entry);

    store.users[userId] = store.users[userId].filter(x => x && x.u !== entry.u && x.i !== entry.i);
    store.users[userId].push(entry);
}

function formatVND(amount) {
    return Math.round(amount).toLocaleString('vi-VN') + ' VNĐ';
}
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}
function chunkArray(arr, size) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) {
        chunks.push(arr.slice(i, i + size));
    }
    return chunks;
}

// Hàm gọi API Rule34 an toàn (hỗ trợ phân trang qua pid)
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

// --- 3. ĐĂNG KÝ LỆNH SLASH (/) ---
const commands = [
    new SlashCommandBuilder()
        .setName('themvatpham')
        .setDescription('Thêm vật phẩm mới vào danh sách')
        .addStringOption(opt => opt.setName('tenvatpham').setDescription('Tên vật phẩm').setRequired(true))
        .addIntegerOption(opt => opt.setName('sotien').setDescription('Giá tiền (VNĐ) cho gói số lượng bên dưới').setRequired(true))
        .addIntegerOption(opt => opt.setName('soluong').setDescription('Số lượng vật phẩm ứng với số tiền trên (VD: 2 cái = 5000đ thì nhập 2)').setRequired(true)),

    new SlashCommandBuilder()
        .setName('doigia')
        .setDescription('Đổi giá tiền của vật phẩm đã có')
        .addStringOption(opt => opt.setName('vatpham').setDescription('Tên vật phẩm').setRequired(true).setAutocomplete(true))
        .addIntegerOption(opt => opt.setName('sotienvnd').setDescription('Giá tiền mới (VNĐ) giữ nguyên quy cách số lượng cũ').setRequired(true)),

    new SlashCommandBuilder()
        .setName('tinhtien')
        .setDescription('Tính tiền vật phẩm và bảng chiết khấu')
        .addStringOption(opt => opt.setName('vatpham').setDescription('Tên vật phẩm').setRequired(true).setAutocomplete(true))
        .addIntegerOption(opt => opt.setName('soluong').setDescription('Số lượng khách muốn mua').setRequired(true)),

    new SlashCommandBuilder()
        .setName('timanhr34')
        .setDescription('Tìm nhiều ảnh theo tag trên Rule34')
        .addStringOption(opt =>
            opt.setName('tag')
                .setDescription('Nhập từ khóa tìm kiếm (VD: blue_archive, genshin_impact...)')
                .setRequired(true)
        )
        .addIntegerOption(opt =>
            opt.setName('howmuch')
                .setDescription('Số lượng ảnh muốn lấy (1 - 20)')
                .setMinValue(1)
                .setMaxValue(20)
                .setRequired(false)
        ),

    new SlashCommandBuilder()
        .setName('r34video')
        .setDescription('Tìm và gửi lần lượt từng video theo tag hoặc category trên Rule34')
        .addStringOption(opt =>
            opt.setName('tag')
                .setDescription('Nhập tag cụ thể (VD: genshin_impact, blue_archive...)')
                .setRequired(false)
        )
        .addStringOption(opt =>
            opt.setName('category')
                .setDescription('Nhập category (VD: roblox, jj...)')
                .setRequired(false)
        )
        .addIntegerOption(opt =>
            opt.setName('howmuch')
                .setDescription('Số lượng video muốn lấy (1 - 10)')
                .setMinValue(1)
                .setMaxValue(10)
                .setRequired(false)
        )
        .addBooleanOption(opt =>
            opt.setName('back')
                .setDescription('True để gửi lại video đã từng gửi trước đó; False để chỉ lấy video mới')
                .setRequired(false)
        )
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);

client.once('clientReady', async () => {
    try {
        await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
        console.log(`Đã đăng nhập ${client.user.tag} và cập nhật lệnh Slash thành công!`);
    } catch (err) {
        console.error('Lỗi đăng ký lệnh:', err);
    }
});

// --- 4. XỬ LÝ LỆNH VÀ AUTOCOMPLETE ---
client.on('interactionCreate', async interaction => {
    if (interaction.isAutocomplete()) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const data = loadData();
        const choices = Object.keys(data);
        const filtered = choices.filter(choice => choice.toLowerCase().includes(focusedValue)).slice(0, 25);
        await interaction.respond(filtered.map(choice => ({ name: choice, value: choice })));
        return;
    }

    if (!interaction.isChatInputCommand()) return;
    const data = loadData();

    // LỆNH: /themvatpham
    if (interaction.commandName === 'themvatpham') {
        const name = interaction.options.getString('tenvatpham').trim().toLowerCase();
        const price = interaction.options.getInteger('sotien');
        const unitQty = interaction.options.getInteger('soluong');

        if (price <= 0 || unitQty <= 0) {
            return interaction.reply({ content: 'Số tiền và số lượng phải lớn hơn 0!', ephemeral: true });
        }

        data[name] = { price, unitQty };
        saveData(data);

        return interaction.reply(`Đã lưu vật phẩm: **${name}** — Quy cách: **${unitQty} cái = ${formatVND(price)}**`);
    }

    // LỆNH: /doigia
    if (interaction.commandName === 'doigia') {
        const name = interaction.options.getString('vatpham').trim().toLowerCase();
        const newPrice = interaction.options.getInteger('sotienvnd');

        if (!data[name]) {
            return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}**. Hãy dùng \`/themvatpham\` trước!`, ephemeral: true });
        }
        if (newPrice <= 0) {
            return interaction.reply({ content: 'Số tiền phải lớn hơn 0!', ephemeral: true });
        }

        const oldPrice = data[name].price;
        const unitQty = data[name].unitQty;
        data[name].price = newPrice;
        saveData(data);

        return interaction.reply(`Đã cập nhật giá **${name}** (${unitQty} cái): ~~${formatVND(oldPrice)}~~ ➔ **${formatVND(newPrice)}**`);
    }

    // LỆNH: /tinhtien
    if (interaction.commandName === 'tinhtien') {
        const name = interaction.options.getString('vatpham').trim().toLowerCase();
        const buyQty = interaction.options.getInteger('soluong');

        if (!data[name]) {
            return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}** trong kho!`, ephemeral: true });
        }
        if (buyQty <= 0) {
            return interaction.reply({ content: 'Số lượng mua phải lớn hơn 0!', ephemeral: true });
        }

        const { price, unitQty } = data[name];
        const unitPrice = price / unitQty;
        const total = unitPrice * buyQty;

        const discounts = [5, 10, 15, 20, 25, 30];
        const discountLines = discounts.map(pct => {
            const finalAmount = total * (1 - pct / 100);
            const label = pct === 30 ? `Giảm **30% (MAX)**` : `Giảm **${pct}%**`;
            return `• ${label}: **${formatVND(finalAmount)}**`;
        }).join('\n');

        const embed = new EmbedBuilder()
            .setColor(0x00AE86)
            .setTitle(`HÓA ĐƠN TÍNH TIỀN: ${name.toUpperCase()}`)
            .addFields(
                { name: 'Đơn giá gốc', value: `${unitQty} cái = ${formatVND(price)} (${formatVND(unitPrice)}/cái)`, inline: true },
                { name: 'Số lượng mua', value: `${buyQty.toLocaleString('vi-VN')} cái`, inline: true },
                { name: 'Giá gốc (0%)', value: `**${formatVND(total)}**`, inline: false },
                { name: 'Bảng giá sau chiết khấu', value: discountLines, inline: false }
            )
            .setTimestamp();

        return interaction.reply({ embeds: [embed] });
    }

    // LỆNH: /timanhr34
    if (interaction.commandName === 'timanhr34') {
        if (!R34_API_KEY || !R34_USER_ID) {
            return interaction.reply({
                content: 'Chưa cấu hình `R34_API_KEY` và `R34_USER_ID` trong file `.env`!',
                ephemeral: true
            });
        }

        await interaction.deferReply();

        const tag = interaction.options.getString('tag').trim().replace(/\s+/g, '_');
        const howMuch = interaction.options.getInteger('howmuch') || 1;
        const fetchLimit = Math.max(100, howMuch * 5);

        try {
            const posts = await fetchRule34Posts(tag, fetchLimit);
            if (posts.length === 0) {
                return interaction.editReply(`Không tìm thấy kết quả nào cho tag: **${tag}** (hoặc sai API Key/User ID).`);
            }

            const validImages = posts.filter(p => p.file_url && /\.(jpg|jpeg|png|gif)$/i.test(p.file_url));
            if (validImages.length === 0) {
                return interaction.editReply(`Không tìm thấy ảnh tĩnh phù hợp cho tag: **${tag}**.`);
            }

            const selectedPosts = shuffleArray(validImages).slice(0, Math.min(howMuch, validImages.length));
            const embeds = selectedPosts.map((post, idx) =>
                new EmbedBuilder()
                    .setColor(0xAAE5A4)
                    .setTitle(idx === 0 ? `Kết quả cho: ${tag} (${selectedPosts.length} ảnh)` : `Ảnh #${idx + 1}`)
                    .setImage(post.file_url)
                    .setFooter({ text: `ID: ${post.id} • Score: ${post.score || 0}` })
            );

            const embedChunks = chunkArray(embeds, 10);
            await interaction.editReply({ embeds: embedChunks[0] });

            for (let i = 1; i < embedChunks.length; i++) {
                await interaction.followUp({ embeds: embedChunks[i] });
            }
        } catch (error) {
            console.error('Lỗi /timanhr34:', error);
            return interaction.editReply('Có lỗi khi lấy dữ liệu ảnh từ API Rule34.');
        }
    }

    // LỆNH: /r34video
    if (interaction.commandName === 'r34video') {
        if (!R34_API_KEY || !R34_USER_ID) {
            return interaction.reply({
                content: 'Chưa cấu hình `R34_API_KEY` và `R34_USER_ID` trong file `.env`!',
                ephemeral: true
            });
        }

        const rawTag = (interaction.options.getString('tag') || '').trim().toLowerCase();
        const rawCategory = (interaction.options.getString('category') || '').trim().toLowerCase();
        const isBack = Boolean(interaction.options.getBoolean('back'));
        const howMuch = interaction.options.getInteger('howmuch') || 1;

        if (!rawTag && !rawCategory && !isBack) {
            return interaction.reply({
                content: 'Bạn cần nhập ít nhất **tag**, **category**, hoặc bật **back: true** để xem lại video đã gửi!',
                ephemeral: true
            });
        }

        await interaction.deferReply();

        const aliasMap = {
            jj: 'jujutsu_kaisen',
            jjk: 'jujutsu_kaisen',
            rblx: 'roblox'
        };

        const normalizedCategory = rawCategory
            ? (aliasMap[rawCategory] || rawCategory).replace(/\s+/g, '_')
            : '';
        const normalizedTag = rawTag
            ? (aliasMap[rawTag] || rawTag).replace(/\s+/g, '_')
            : '';

        const baseQuery = [normalizedCategory, normalizedTag].filter(Boolean).join(' ');
        const sentStore = loadSentVideos();
        const delayMs = 2000;

        // Trường hợp người dùng muốn xem lại video đã gửi trước đó
        if (isBack) {
            const userHistory = Array.isArray(sentStore.users?.[interaction.user.id])
                ? sentStore.users[interaction.user.id]
                : [];
            const globalHistory = Array.isArray(sentStore.global) ? sentStore.global : [];
            const basePool = userHistory.length > 0 ? userHistory : globalHistory;

            const matchedHistory = baseQuery
                ? basePool.filter(item => item && item.q === baseQuery)
                : basePool;

            const pool = matchedHistory.length > 0 ? matchedHistory : basePool;
            if (pool.length === 0) {
                return interaction.editReply('Chưa có video nào trong lịch sử đã gửi để xem lại.');
            }

            const replayList = [...pool].reverse().slice(0, howMuch);

            await interaction.editReply(
                `⏪ Đang gửi lại **${replayList.length}** video đã gửi trước đó${baseQuery ? ` cho \`${baseQuery}\`` : ''} (mỗi video cách nhau ${delayMs / 1000}s)...`
            );

            for (let i = 0; i < replayList.length; i++) {
                const item = replayList[i];
                await interaction.followUp({
                    content: `**[Xem lại ${i + 1}/${replayList.length}]** • ID: \`${item.i}\` • Tag/Cat: \`${item.q || 'all'}\`\n${item.u}`
                });

                if (i < replayList.length - 1) {
                    await sleep(delayMs);
                }
            }
            return;
        }

        // Trường hợp tìm video mới và tự động lật trang (pid) nếu các trang đầu bị trùng nhiều
        try {
            const userList = Array.isArray(sentStore.users?.[interaction.user.id])
                ? sentStore.users[interaction.user.id]
                : [];
            const globalList = Array.isArray(sentStore.global) ? sentStore.global : [];
            const combinedHistory = [...globalList, ...userList];
            const sentUrlSet = new Set(combinedHistory.map(x => x?.u).filter(Boolean));
            const sentIdSet = new Set(combinedHistory.map(x => x?.i).filter(Boolean));

            const unseenVideos = [];
            let totalFound = 0;
            let skippedCount = 0;

            const maxPages = 6;
            const queriesToTry = baseQuery ? [`${baseQuery} video`, baseQuery] : ['video'];

            for (const q of queriesToTry) {
                for (let pid = 0; pid < maxPages; pid++) {
                    const posts = await fetchRule34Posts(q, 100, pid);
                    if (posts.length === 0) break;

                    const validVideos = posts.filter(p => p.file_url && /\.(mp4|webm)$/i.test(p.file_url));
                    totalFound += validVideos.length;

                    for (const vid of validVideos) {
                        const isDuplicate = sentUrlSet.has(vid.file_url) || sentIdSet.has(String(vid.id));
                        if (isDuplicate) {
                            skippedCount++;
                        } else if (!unseenVideos.some(u => String(u.id) === String(vid.id))) {
                            unseenVideos.push(vid);
                        }
                    }

                    if (unseenVideos.length >= howMuch * 2) break;
                }

                if (unseenVideos.length > 0) break;
            }

            if (totalFound === 0) {
                return interaction.editReply(`Không tìm thấy video nào cho: **${baseQuery || 'video'}**.`);
            }

            if (unseenVideos.length === 0) {
                return interaction.editReply(
                    `Đã quét ${totalFound} video của \`${baseQuery || 'video'}\` nhưng tất cả đều đã nằm trong lịch sử gửi! Dùng \`back: true\` để xem lại.`
                );
            }

            const selectedVideos = shuffleArray(unseenVideos).slice(0, Math.min(howMuch, unseenVideos.length));

            await interaction.editReply(
                `🎬 Đang gửi **${selectedVideos.length}** video mới cho \`${baseQuery || 'video'}\` (đã bỏ qua ${skippedCount} video trùng lịch sử, mỗi video cách nhau ${delayMs / 1000}s)...`
            );

            for (let i = 0; i < selectedVideos.length; i++) {
                const vid = selectedVideos[i];
                await interaction.followUp({
                    content: `**Video ${i + 1}/${selectedVideos.length}** • ID: \`${vid.id}\` • Score: \`${vid.score || 0}\`\n${vid.file_url}`
                });

                recordSentVideo(sentStore, interaction.user.id, vid, baseQuery);
                saveSentVideos(sentStore);

                if (i < selectedVideos.length - 1) {
                    await sleep(delayMs);
                }
            }
        } catch (error) {
            console.error('Lỗi /r34video:', error);
            return interaction.editReply('Có lỗi hoặc phản hồi chậm khi lấy dữ liệu video từ API Rule34.');
        }
    }
});

client.on('error', err => {
    console.error('Discord Client Error:', err);
});

client.login(TOKEN);