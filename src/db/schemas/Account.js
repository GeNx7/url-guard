const mongoose = require('mongoose');

const AccountSchema = new mongoose.Schema(
    {
        accountId: { type: String, default: 'main', unique: true, index: true },
        email: { type: String, default: '' },
        password: { type: String, default: '' },
        totpSecret: { type: String, default: '' },
        token: { type: String, default: '' },
        tokenUpdatedAt: { type: Date, default: null },
        status: {
            type: String,
            enum: ['active', 'expired', 'captcha_required', 'banned', 'disabled'],
            default: 'active',
        },
        lastError: { type: String, default: '' },
    },
    { timestamps: true },
);

module.exports = mongoose.model('Guard_Account', AccountSchema);
