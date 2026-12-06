(() => {
    const SUPPORTED_LANGS = Object.freeze(['ja', 'en', 'vi', 'es', 'zh-CN', 'zh-TW', 'ko', 'id']);

    function detectDeviceLang() {
        const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
            ? navigator.languages
            : [navigator.language || ''];

        for (const raw of candidates) {
            if (typeof raw !== 'string') continue;
            const tag = raw.trim().toLowerCase();
            if (tag === 'zh-tw' || tag.startsWith('zh-tw-') || tag === 'zh-hant' || tag.startsWith('zh-hant-') || tag === 'zh-hk' || tag.startsWith('zh-hk-') || tag === 'zh-mo' || tag.startsWith('zh-mo-')) return 'zh-TW';
            if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN';
            if (tag === 'es' || tag.startsWith('es-')) return 'es';
            if (tag === 'ko' || tag.startsWith('ko-')) return 'ko';
            if (tag === 'id' || tag.startsWith('id-')) return 'id';
            if (tag === 'vi' || tag.startsWith('vi-')) return 'vi';
            if (tag === 'en' || tag.startsWith('en-')) return 'en';
            if (tag === 'ja' || tag.startsWith('ja-')) return 'ja';
        }
        return 'ja';
    }

    function getSavedOrDeviceLang() {
        const saved = localStorage.getItem('astral_lang');
        return saved && SUPPORTED_LANGS.includes(saved) ? saved : detectDeviceLang();
    }

    function normalizeLang(raw) {
        return SUPPORTED_LANGS.includes(raw) ? raw : 'ja';
    }

    function normalizeThemeChoice(raw) {
        return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'dark';
    }

    window.AstralCommon = Object.freeze({
        SUPPORTED_LANGS,
        detectDeviceLang,
        getSavedOrDeviceLang,
        normalizeLang,
        normalizeThemeChoice
    });
})();
