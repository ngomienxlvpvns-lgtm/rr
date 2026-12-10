const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

function getVnNowParts(date = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: VN_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });

    const parts = formatter.formatToParts(date);
    const map = {};
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
    }

    const year = map.year;
    const month = map.month;
    const day = map.day;
    const hour = Number(map.hour);
    const minute = Number(map.minute);
    const second = Number(map.second);

    return {
        dateKey: `${year}-${month}-${day}`,
        timeString: `${map.hour}:${map.minute}:${map.second} (${day}/${month}/${year} VN)`,
        hour,
        minute,
        second
    };
}

function getVnDateKey(date = new Date()) {
    return getVnNowParts(date).dateKey;
}

module.exports = {
    VN_TIMEZONE,
    getVnNowParts,
    getVnDateKey
};
