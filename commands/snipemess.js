const { SlashCommandBuilder } = require('discord.js');
const { consumeLatestSnipeToDm } = require('../utils/clearSnipeStore');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('snipemess')
        .setDescription('Gửi file HTML + video/ảnh đã xóa qua DM cho bạn và xóa bộ nhớ tạm để nhường chỗ'),

    async execute(interaction) {
        if (!interaction.guildId) {
            return interaction.reply({
                content: '⚠️ Lệnh này chỉ dùng được bên trong một server.',
                ephemeral: true
            });
        }

        await interaction.deferReply({ ephemeral: true });
        const result = await consumeLatestSnipeToDm(interaction);
        return interaction.editReply(result.message);
    }
};
