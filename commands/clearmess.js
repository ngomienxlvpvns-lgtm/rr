const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const {
    isPromotedInGuild,
    saveDeletedMessagesSnipe
} = require('../utils/clearSnipeStore');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('clearmess')
        .setDescription('Xóa tin nhắn theo bộ lọc (User | All | Bot) và lưu log HTML cho /snipemess')
        .addIntegerOption(option =>
            option
                .setName('so_luong')
                .setDescription('Số lượng tin nhắn cần kiểm tra/xóa (1 - 100)')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(true)
        )
        .addStringOption(option =>
            option
                .setName('loai')
                .setDescription('Chọn đối tượng tin nhắn cần xóa')
                .setRequired(true)
                .addChoices(
                    { name: '👤 User (Chỉ tin nhắn người dùng)', value: 'user' },
                    { name: '🌐 All (Tất cả tin nhắn)', value: 'all' },
                    { name: '🤖 Bot (Chỉ tin nhắn của bot)', value: 'bot' }
                )
        ),

    async execute(interaction) {
        if (!interaction.guildId || !interaction.channel) {
            return interaction.reply({
                content: '⚠️ Lệnh này chỉ dùng được trong kênh văn bản của server.',
                ephemeral: true
            });
        }

        if (!isPromotedInGuild(interaction.guildId, interaction.user.id)) {
            return interaction.reply({
                content: '⛔ Bạn chưa được `promote` để dùng `/clearmess` trong server này.',
                ephemeral: true
            });
        }

        const botMember = interaction.guild.members.me;
        const channelPerms = interaction.channel.permissionsFor(botMember);
        if (!channelPerms || !channelPerms.has(PermissionsBitField.Flags.ManageMessages)) {
            return interaction.reply({
                content: '❌ Bot thiếu quyền **Manage Messages** trong kênh này để xóa tin nhắn.',
                ephemeral: true
            });
        }

        const amount = interaction.options.getInteger('so_luong', true);
        const mode = interaction.options.getString('loai', true);

        await interaction.deferReply({ ephemeral: true });

        try {
            const fetched = await interaction.channel.messages.fetch({ limit: amount });
            const candidates = Array.from(fetched.values()).filter(msg => {
                if (mode === 'user') return !msg.author?.bot;
                if (mode === 'bot') return Boolean(msg.author?.bot);
                return true;
            });

            if (candidates.length === 0) {
                return interaction.editReply('ℹ️ Không tìm thấy tin nhắn nào khớp với bộ lọc đã chọn.');
            }

            // Discord bulkDelete chỉ xóa được tin nhắn dưới 14 ngày; tin cũ hơn sẽ xóa từng cái
            const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
            const now = Date.now();
            const recent = candidates.filter(m => now - m.createdTimestamp < fourteenDaysMs);
            const older = candidates.filter(m => now - m.createdTimestamp >= fourteenDaysMs);

            const actuallyDeleted = [];

            if (recent.length > 0) {
                if (recent.length === 1) {
                    await recent[0].delete().catch(() => null);
                    actuallyDeleted.push(recent[0]);
                } else {
                    const bulkRes = await interaction.channel.bulkDelete(recent, true);
                    for (const msg of bulkRes.values()) {
                        actuallyDeleted.push(msg);
                    }
                }
            }

            for (const oldMsg of older) {
                try {
                    await oldMsg.delete();
                    actuallyDeleted.push(oldMsg);
                } catch {}
            }

            if (actuallyDeleted.length > 0) {
                await saveDeletedMessagesSnipe({
                    guildId: interaction.guildId,
                    guildName: interaction.guild.name,
                    channelId: interaction.channel.id,
                    channelName: interaction.channel.name || interaction.channel.id,
                    clearedById: interaction.user.id,
                    clearedByTag: interaction.user.tag || interaction.user.username,
                    filterMode: mode.toUpperCase(),
                    deletedMessages: actuallyDeleted
                });
            }

            return interaction.editReply(
                `🧹 Đã xóa **${actuallyDeleted.length}** tin nhắn (bộ lọc: **${mode.toUpperCase()}**) và lưu file HTML cho \`/snipemess\`.`
            );
        } catch (err) {
            console.error('[ClearMess] Lỗi xóa tin nhắn:', err.message || err);
            return interaction.editReply(`❌ Lỗi khi xóa tin nhắn: ${err.message || err}`);
        }
    }
};
