const mongoose = require('mongoose');

const VanityStateSchema = new mongoose.Schema(
    {
        guildID: { type: String, required: true, unique: true, index: true },
        code: { type: String, default: null },
        updatedAt: { type: Date, default: Date.now },
    },
    { timestamps: true },
);

module.exports = mongoose.model('Guard_VanityState', VanityStateSchema);
