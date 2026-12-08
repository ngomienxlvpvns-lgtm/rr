const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { hasRule34Credentials, fetchRule34Posts } = require('../utils/rule34');
const { shuffleArray, chunkArray } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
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

    async execute(interaction) {
        if (!hasRule34Credentials()) {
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
};