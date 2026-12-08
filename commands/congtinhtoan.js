const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { loadTinhtoanData, saveTinhtoanData } = require('../utils/storage');
const { formatVND } = require('../utils/helpers');

const VALUE_KEYS = ['gia_tri1', 'gia_tri2', 'gia_tri3', 'gia_tri4', 'gia_tri5'];

module.exports = {
    data: new SlashCommandBuilder()
        .setName('congtinhtoan')
        .setDescription('Cộng giá gốc các vật phẩm đã lưu từ gia_tri1 rồi mới giảm %')
        .addStringOption(opt =>
            opt.setName('chon_gia_tri')
                .setDescription('Cộng từ gia_tri1 đến mốc nào (mặc định: tất cả ô đã lưu)')
                .setRequired(false)
                .addChoices(
                    { name: 'Chỉ gia_tri1', value: 'gia_tri1' },
                    { name: 'gia_tri1 -> gia_tri2', value: 'gia_tri2' },
                    { name: 'gia_tri1 -> gia_tri3', value: 'gia_tri3' },
                    { name: 'gia_tri1 -> gia_tri4', value: 'gia_tri4' },
                    { name: 'gia_tri1 -> gia_tri5 (Tất cả)', value: 'gia_tri5' }
                )
        )
        .addNumberOption(opt =>
            opt.setName('giam_phan_tram')
                .setDescription('Nhập % giảm riêng (bỏ trống sẽ hiện bảng 5% - 30% MAX)')
                .setMinValue(0)
                .setMaxValue(100)
                .setRequired(false)
        )
        .addBooleanOption(opt =>
            opt.setName('xoa_sau_khi_tinh')
                .setDescription('Xóa trắng gia_tri1..5 sau khi cộng xong (mặc định: False)')
                .setRequired(false)
        ),

    async execute(interaction) {
        const upToKey = interaction.options.getString('chon_gia_tri') || 'gia_tri5';
        const customPct = interaction.options.getNumber('giam_phan_tram');
        const clearAfter = interaction.options.getBoolean('xoa_sau_khi_tinh') ?? false;

        const maxIdx = Math.max(0, VALUE_KEYS.indexOf(upToKey));
        const selectedKeys = VALUE_KEYS.slice(0, maxIdx + 1);
        const stored = loadTinhtoanData();

        const detailLines = [];
        let baseTotal = 0;

        for (const key of selectedKeys) {
            const item = stored[key];
            if (item && typeof item === 'object' && Number(item.amount) > 0) {
                const amt = Number(item.amount);
                baseTotal += amt;
                detailLines.push(
                    `• \`${key}\`: **${item.name}** (${Number(item.qty || 0).toLocaleString('vi-VN')} cái) = **${formatVND(amt)}**`
                );
            } else {
                detailLines.push(`• \`${key}\`: *(Trống - 0 VNĐ)*`);
            }
        }

        if (baseTotal <= 0) {
            return interaction.reply({
                content: 'Chưa có giá trị vật phẩm nào được lưu! Hãy dùng `/tinhtien` và chọn option `congtinh` (`gia_tri1`..`gia_tri5`) trước.',
                ephemeral: true
            });
        }

        // Ưu tiên cộng hết giá gốc trước rồi mới giảm %
        let discountSection = '';
        if (customPct !== null && customPct !== undefined) {
            const finalAmount = baseTotal * (1 - customPct / 100);
            discountSection = `• Giảm **${customPct}%**: **${formatVND(finalAmount)}**`;
        } else {
            const discounts = [5, 10, 15, 20, 25, 30];
            discountSection = discounts.map(pct => {
                const finalAmount = baseTotal * (1 - pct / 100);
                const label = pct === 30 ? `Giảm **30% (MAX)**` : `Giảm **${pct}%**`;
                return `• ${label}: **${formatVND(finalAmount)}**`;
            }).join('\n');
        }

        if (clearAfter) {
            saveTinhtoanData({
                gia_tri1: null,
                gia_tri2: null,
                gia_tri3: null,
                gia_tri4: null,
                gia_tri5: null
            });
        }

        const embed = new EmbedBuilder()
            .setColor(0x3498DB)
            .setTitle('TỔNG HỢP TÍNH TIỀN (CỘNG GIÁ GỐC -> GIẢM %)')
            .addFields(
                { name: 'Chi tiết các vật phẩm đã lưu', value: detailLines.join('\n'), inline: false },
                { name: 'Tổng giá gốc (0%)', value: `**${formatVND(baseTotal)}**`, inline: false },
                { name: 'Thành tiền sau khi giảm %', value: discountSection, inline: false }
            )
            .setTimestamp();

        if (clearAfter) {
            embed.setFooter({ text: 'Đã xóa trắng dữ liệu gia_tri1 -> gia_tri5.' });
        }

        return interaction.reply({ embeds: [embed] });
    }
};