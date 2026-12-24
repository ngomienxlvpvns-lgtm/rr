const { SlashCommandBuilder } = require('discord.js');
const { startSong247, stopPlaylist247Sync, setStay247, DEFAULT_247_PLAYLIST_URL } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('song247')
        .setDescription('Treo voice 24/7 theo playlist Spotify và tự cập nhật khi có bài mới')
        .addStringOption(option =>
            option
                .setName('mode')
                .setDescription('Bật hoặc tắt chế độ Song 24/7')
                .setRequired(false)
                .addChoices(
                    { name: '▶️ Bật (mặc định)', value: 'on' },
                    { name: '⏹️ Tắt', value: 'off' }
                )
        ),

    async execute(interaction) {
        const mode = interaction.options.getString('mode') || 'on';
        await interaction.deferReply();

        if (mode === 'off') {
            stopPlaylist247Sync(interaction.guildId);
            const msg = await setStay247(interaction, false);
            return interaction.editReply(`${msg}\n🛑 Đã dừng tự động cập nhật playlist 24/7.`);
        }

        const resultMsg = await startSong247(interaction, DEFAULT_247_PLAYLIST_URL);
        return interaction.editReply(resultMsg);
    }
};
