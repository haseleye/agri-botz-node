const {cropSynonyms} = require('../lookups/cropSynonyms');
const {config} = require('./config');

/**
 * Crop names are typed by the end-user, so before they reach the AI or the reuse matching they are cleaned:
 *  1. Unicode normalised, control characters removed
 *  2. Only letters (any language), digits, spaces, hyphens and apostrophes are kept: this removes {}[]<>"`\ and new lines,
 *     the characters an injected instruction would need
 *  3. Whitespace collapsed, trimmed, limited to 40 characters
 *  4. Matched against the synonym list (ignoring case, Arabic diacritics and Arabic letter variants)
 *
 * The result is always DATA for the prompt: a canonical English name when the crop is known, otherwise the cleaned text.
 */

const ARABIC_DIACRITICS = /[ً-ٰٟۖ-ۭـ]/g;   // tashkeel, superscript alef, tatweel

const matchKey = (text) => text
    .toLowerCase()
    .replace(ARABIC_DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')   // alef variants -> alef
    .replace(/ى/g, 'ي')                        // alef maqsura -> ya
    .replace(/ة/g, 'ه')                        // ta marbuta -> ha
    .replace(/\s+/g, ' ')
    .trim();

const aliasIndex = new Map();
for (const crop of cropSynonyms) {
    for (const spelling of [crop.name, ...crop.aliases]) {
        aliasIndex.set(matchKey(spelling), crop.name);
    }
}

const cleanCropName = (raw) => {
    if (raw === undefined || raw === null) return '';

    const cleaned = String(raw)
        .normalize('NFKC')
        .replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g, ' ')   // control and invisible direction characters
        .replace(/[^\p{L}\p{M}\p{N}\s'\-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    return Array.from(cleaned).slice(0, config.cropNameMaxLength).join('').trim();
};

/**
 * @returns {{name: string, key: string, matched: boolean}}
 *  name: what goes to the AI (canonical English when matched, otherwise the cleaned text)
 *  key: lowercase text used to compare crops of two gadgets
 *  matched: true when the crop was found in the synonym list
 */
const normalizeCropName = (raw) => {
    const cleaned = cleanCropName(raw);
    if (cleaned === '') return {name: '', key: '', matched: false};

    const canonical = aliasIndex.get(matchKey(cleaned));
    if (canonical) return {name: canonical, key: canonical, matched: true};

    return {name: cleaned, key: matchKey(cleaned), matched: false};
};

module.exports = {normalizeCropName, cleanCropName};
