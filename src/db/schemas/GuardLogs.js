const mongoose = require('mongoose');

// Koleksiyon adı: guard_logs (mevcut guard kurulumlarıyla uyumlu)
const GuardLogsSchema = new mongoose.Schema({
    guildID: { type: String, default: '' },
    databaseLog: { type: String, default: '' },
    cmdLog: { type: String, default: '' },
    guard1Log: { type: String, default: '' },
    guard2Log: { type: String, default: '' },
    guard3Log: { type: String, default: '' },
    vanityLog: { type: String, default: '' },
});

module.exports = mongoose.model('Guard_Logs', GuardLogsSchema);
