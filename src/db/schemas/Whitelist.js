const mongoose = require('mongoose');

// Koleksiyon adı: guard_whitelists (mevcut guard kurulumlarıyla uyumlu)
const WhitelistSchema = new mongoose.Schema({
    guildID: { type: String, default: '' },
    FullAccess: { type: Array, default: [] },
    RoleAccess: { type: Array, default: [] },
    ChannelAccess: { type: Array, default: [] },
    EmojiAccess: { type: Array, default: [] },
    ServerAccess: { type: Array, default: [] },
    BanKickAccess: { type: Array, default: [] },
});

module.exports = mongoose.model('Guard_Whitelist', WhitelistSchema);
