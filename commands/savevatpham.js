const { SlashCommandBuilder } = require('discord.js');
const { loadData, saveData } = require('../utils/storage');
const { formatVND } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('savevatpham')
        .setDescription('Lưu vật phẩm mới/cập nhật hoặc xem danh sách vật phẩm đã lưu')
        .addStringOption(opt =>
            opt.setName('tenvatpham')
                .setDescription('Tên vật phẩm (để trống nếu muốn xem toàn bộ danh sách)')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addIntegerOption(opt =>
            opt.setName('sotien')
                .setDescription('Giá tiền (VNĐ) cho gói số lượng quy cách')
                .setRequired(false)
        )
        .addIntegerOption(opt =>
            opt.setName('soluong_quy_cach')
                .setDescription('Số lượng ứng với số tiền trên (VD: 2 cái = 5000đ thì nhập 2, mặc định 1)')
                .setRequired(false)
        )
        .addIntegerOption(opt =>
            opt.setName('soluong')
                .setDescription('Số lượng mặc định hay dùng khi /tinhtien hoặc /doigia')
                .setRequired(false)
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
        const rawName = interaction.options.getString('tenvatpham');
        const price = interaction.options.getInteger('sotien');
        const unitQtyOpt = interaction.options.getInteger('soluong_quy_cach');
        const defaultQtyOpt = interaction.options.getInteger('soluong');

        if (!rawName || !rawName.trim()) {
            const keys = Object.keys(data);
            if (keys.length === 0) {
                return interaction.reply('Chưa có vật phẩm nào được lưu. Dùng `/savevatpham tenvatpham:... sotien:...` để thêm.');
            }
            const lines = keys.map(k => {
                const item = data[k];
                const defQty = item.defaultQty || item.unitQty || 1;
                return `• **${k}**: ${item.unitQty} cái = **${formatVND(item.price)}** (SL mặc định: **${defQty}** cái)`;
            });
            return interaction.reply(`📦 **Danh sách vật phẩm đã lưu (${keys.length}):**\n${lines.join('\n')}`);
        }

        const name = rawName.trim().toLowerCase();

        if (price === null || price === undefined) {
            if (!data[name]) {
                return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}**. Hãy nhập thêm \`sotien\` để lưu mới!`, ephemeral: true });
            }
            const item = data[name];
            const defQty = item.defaultQty || item.unitQty || 1;
            return interaction.reply(
                `📌 **${name}** — Quy cách: **${item.unitQty} cái = ${formatVND(item.price)}** • Số lượng mặc định: **${defQty} cái**`
            );
        }

        const unitQty = unitQtyOpt ?? data[name]?.unitQty ?? 1;
        const defaultQty = defaultQtyOpt ?? unitQty;

        if (price <= 0 || unitQty <= 0 || defaultQty <= 0) {
            return interaction.reply({ content: 'Số tiền và số lượng phải lớn hơn 0!', ephemeral: true });
        }

        data[name] = {
            price,
            unitQty,
            defaultQty
        };
        saveData(data);

        return interaction.reply(
            `💾 Đã lưu vật phẩm: **${name}** — Quy cách: **${unitQty} cái = ${formatVND(price)}** • SL mặc định: **${defaultQty} cái**`
        );
    }
};