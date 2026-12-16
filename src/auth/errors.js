'use strict';

class AuthError extends Error {
    /**
     * @param {string} message
     * @param {object|null} [details]  Discord API'nin ham hata nesnesi
     */
    constructor(message, details = null) {
        super(message);
        this.name = 'AuthError';
        this.details = details;
    }
}

class CaptchaRequiredError extends AuthError {
    constructor(message, details = null) {
        super(message || 'Discord captcha doğrulaması istedi.', details);
        this.name = 'CaptchaRequiredError';
    }
}

class MfaRequiredError extends AuthError {
    constructor(message, details = null) {
        super(message || 'İki faktörlü doğrulama kodu gerekli.', details);
        this.name = 'MfaRequiredError';
    }
}

module.exports = { AuthError, CaptchaRequiredError, MfaRequiredError };
