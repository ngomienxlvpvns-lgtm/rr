const { SlashCommandBuilder } = require('discord.js');
const { resolveMusicQuery } = require('../utils/musicResolver');
const { enqueueAndPlay } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Phát nhạc trong Voice Channel (hỗ trợ tên bài, link YouTube hoặc link Spotify)')
        .addStringOption(opt =>
            opt.setName('query')
                .setDescription('Nhập tên bài hát, link YouTube hoặc link Spotify track')
                .setRequired(true)
        ),

    async execute(interaction) {
        const query = interaction.options.getString('query');
        await interaction.deferReply();

        try {
            const track = await resolveMusicQuery(query);
            const msg = await enqueueAndPlay(interaction, track);
            return interaction.editReply(msg);
        } catch (err) {
            console.error('Lỗi /play:', err);
            return interaction.editReply(`❌ Không thể phát nhạc: \`${err.message || 'Lỗi không xác định'}\``);
        }
    }
};
