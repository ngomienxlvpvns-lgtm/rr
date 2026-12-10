const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('avatar')
        .setDescription('Xem avatar chính (Main) hoặc avatar riêng trong Server của bạn hoặc người khác')
        .addStringOption(option =>
            option
                .setName('loai')
                .setDescription('Chọn loại avatar muốn xem (mặc định: Main)')
                .setRequired(false)
                .addChoices(
                    { name: '🌐 Main (Avatar chính của tài khoản)', value: 'main' },
                    { name: '🏠 Server (Avatar riêng trong server này)', value: 'server' }
                )
        )
        .addUserOption(option =>
            option
                .setName('user')
                .setDescription('Chọn người muốn xem avatar (bỏ trống = xem avatar của bạn)')
                .setRequired(false)
        ),

    async execute(interaction) {
        const type = interaction.options.getString('loai') || 'main';
        const targetUser = interaction.options.getUser('user') || interaction.user;
        const isSelf = targetUser.id === interaction.user.id;

        // Lấy thông tin GuildMember nếu đang chạy trong server
        let targetMember = null;
        if (interaction.guild) {
            targetMember =
                interaction.options.getMember('user') ||
                (isSelf ? interaction.member : null) ||
                (await interaction.guild.members.fetch(targetUser.id).catch(() => null));
        }

        let avatarUrl = '';
        let typeLabel = '';
        let note = '';

        if (type === 'server') {
            if (!interaction.guild || !targetMember) {
                avatarUrl = targetUser.displayAvatarURL({ size: 1024, extension: 'png', forceStatic: false });
                typeLabel = 'Main (Không ở trong server hoặc không tìm thấy thành viên)';
            } else {
                const hasCustomServerAvatar = Boolean(targetMember.avatar);
                avatarUrl = targetMember.displayAvatarURL({ size: 1024, extension: 'png', forceStatic: false });
                typeLabel = 'Server Avatar';
                if (!hasCustomServerAvatar) {
                    note = '*(Người này chưa đặt avatar riêng cho server — đang hiển thị avatar chính)*';
                }
            }
        } else {
            // Đảm bảo fetch user mới nhất để lấy đúng avatar chính (global)
            const freshUser = await targetUser.fetch().catch(() => targetUser);
            avatarUrl = freshUser.displayAvatarURL({ size: 1024, extension: 'png', forceStatic: false });
            typeLabel = 'Main Avatar';
        }

        const pngUrl = avatarUrl.replace(/\.(webp|gif|jpg|jpeg)(\?.*)?$/i, '.png$2');
        const webpUrl = avatarUrl.replace(/\.(png|gif|jpg|jpeg)(\?.*)?$/i, '.webp$2');

        const embed = new EmbedBuilder()
            .setColor(0x5865f2)
            .setTitle(`🖼️ ${typeLabel} của ${targetUser.username}`)
            .setDescription(
                [
                    isSelf ? '👤 Đối tượng: **Chính bạn**' : `👤 Đối tượng: <@${targetUser.id}>`,
                    note,
                    `🔗 Tải ảnh gốc: [Mở ảnh](${avatarUrl}) • [PNG](${pngUrl}) • [WEBP](${webpUrl})`
                ]
                    .filter(Boolean)
                    .join('\n')
            )
            .setImage(avatarUrl)
            .setFooter({
                text: `Yêu cầu bởi ${interaction.user.username}`,
                iconURL: interaction.user.displayAvatarURL({ size: 128 })
            })
            .setTimestamp();

        return interaction.reply({ embeds: [embed] });
    }
};
