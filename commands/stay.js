const { SlashCommandBuilder, ChannelType } = require('discord.js');
const { setStay247 } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('stay')
        .setDescription('Bật hoặc tắt chế độ treo voice 24/24 và tự quay lại voice gốc khi bị move')
        .addBooleanOption(option =>
            option
                .setName('bat')
                .setDescription('true = bật treo 24/24, false = tắt treo 24/24')
                .setRequired(true)
        )
        .addChannelOption(option =>
            option
                .setName('kenh')
                .setDescription('Voice channel muốn treo (bỏ trống = lấy voice bạn đang ở)')
                .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
                .setRequired(false)
        ),

    async execute(interaction) {
        const enabled = interaction.options.getBoolean('bat', true);
        const channel = interaction.options.getChannel('kenh');
        const msg = await setStay247(interaction, enabled, channel);
        return interaction.reply(msg);
    }
};
