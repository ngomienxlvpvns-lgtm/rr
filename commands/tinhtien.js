const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { loadData, loadTinhtoanData, saveTinhtoanData } = require('../utils/storage');
const { formatVND } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('tinhtien')
        .setDescription('Tính tiền vật phẩm và bảng chiết khấu')
        .addStringOption(opt =>
            opt.setName('vatpham')
                .setDescription('Tên vật phẩm')
                .setRequired(true)
                .setAutocomplete(true)
        )
        .addIntegerOption(opt =>
            opt.setName('soluong')
                .setDescription('Số lượng muốn tính (bỏ trống sẽ dùng số lượng đã lưu)')
                .setRequired(false)
        )
        .addStringOption(opt =>
            opt.setName('congtinh')
                .setDescription('Lưu giá gốc vật phẩm này vào ô tính cộng (chỉ chọn 1)')
                .setRequired(false)
                .addChoices(
                    { name: 'gia_tri1', value: 'gia_tri1' },
                    { name: 'gia_tri2', value: 'gia_tri2' },
                    { name: 'gia_tri3', value: 'gia_tri3' },
                    { name: 'gia_tri4', value: 'gia_tri4' },
                    { name: 'gia_tri5', value: 'gia_tri5' }
                )
        ),

    async autocomplete(interaction, data) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const filtered = Object.keys(data)
            .filter(choice => choice.toLowerCase().includes(focusedValue))
            .slice(0, 25);
        await interaction.respond(filtered.map(choice => ({ name: choice, value: choice })));
    },

    async execute(interaction) {
        const data = loadData();
        const name = interaction.options.getString('vatpham').trim().toLowerCase();
        const buyQtyOpt = interaction.options.getInteger('soluong');
        const slotKey = interaction.options.getString('congtinh');

        if (!data[name]) {
            return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}** trong kho!`, ephemeral: true });
        }

        const { price, unitQty, defaultQty } = data[name];
        const buyQty = buyQtyOpt ?? defaultQty ?? unitQty;

        if (!buyQty || buyQty <= 0) {
            return interaction.reply({ content: 'Số lượng mua phải lớn hơn 0!', ephemeral: true });
        }

        const unitPrice = price / unitQty;
        const total = unitPrice * buyQty;

        if (slotKey) {
            const stored = loadTinhtoanData();
            stored[slotKey] = {
                name,
                qty: buyQty,
                amount: total
            };
            saveTinhtoanData(stored);
        }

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
                { name: 'Số lượng tính', value: `${buyQty.toLocaleString('vi-VN')} cái`, inline: true },
                { name: 'Giá gốc (0%)', value: `**${formatVND(total)}**`, inline: false },
                { name: 'Bảng giá sau chiết khấu', value: discountLines, inline: false }
            )
            .setTimestamp();

        if (slotKey) {
            embed.setFooter({ text: `Đã lưu giá gốc ${formatVND(total)} vào ${slotKey} để /congtinhtoan` });
        }

        return interaction.reply({ embeds: [embed] });
    }
};