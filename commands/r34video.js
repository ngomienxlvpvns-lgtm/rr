const { SlashCommandBuilder } = require('discord.js');
const { hasRule34Credentials, fetchRule34Posts } = require('../utils/rule34');
const { loadSentVideos, saveSentVideos, recordSentVideo } = require('../utils/storage');
const { sleep, shuffleArray } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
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
        ),

    async execute(interaction) {
        if (!hasRule34Credentials()) {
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
};