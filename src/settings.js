/**
 * Settings module for Scratch Pad extension
 * Handles extension settings management
 */

import { dispatchConnectionProfilesChanged, getConnectionProfiles as getConnectionProfileList, getConnectionProfileLabel, renderConnectionProfileOptions, resolveConnectionProfileId } from './connectionProfiles.js';
import { getStoredEmbeddingSettings, getEmbeddingSettings, updateEmbeddingSettings, isUsingSharedConfig, clearEmbeddingCache, getCacheStats } from './embeddings.js';

const MODULE_NAME = 'scratchPad';

const DEFAULT_OOC_PROMPT = `You are a neutral observer and writing assistant helping the user understand and analyze their ongoing roleplay. Answer out-of-character questions about the story, characters, plot, or setting. Be direct, insightful, and helpful. Do not roleplay as any character — respond as an objective assistant.`;

export const DEFAULT_QUICK_PROMPTS = Object.freeze([
    'Summarize the last scene.',
    'Are there any plot holes or inconsistencies so far?',
    'Suggest three directions the story could go next.',
    'How is {{char}} feeling right now, and why?',
]);

// Context toggles that new threads copy from the global settings
const CONTEXT_TOGGLE_INPUTS = Object.freeze({
    sp_include_persona: 'includePersona',
    sp_include_world_info: 'includeWorldInfo',
    sp_include_summary: 'includeSummary',
    sp_include_hidden_messages: 'includeHiddenMessages',
    sp_include_vector_recall: 'includeVectorRecall',
});

const DEFAULT_SETTINGS = Object.freeze({
    chatHistoryLimit: 0, // 0 means use all available
    chatHistoryRangeMode: 'all',
    chatHistoryRangeStart: null,
    chatHistoryRangeEnd: null,
    swipeContextMode: 'none',
    includeCharacterCard: true,
    characterCardOnly: false,
    includeSystemPrompt: false,
    includeAuthorsNote: false,
    includePersona: true,
    includeWorldInfo: false,
    includeSummary: false,
    includeHiddenMessages: false,
    includeVectorRecall: false,
    quickPrompts: DEFAULT_QUICK_PROMPTS,
    oocSystemPrompt: DEFAULT_OOC_PROMPT,
    useAlternativeApi: false,
    forceGlobalApiProfile: false,
    connectionProfileId: '',
    connectionProfile: '',
    textSize: 14, // Default text size in pixels
    ttsEnabled: false, // Enable TTS for assistant messages
    ttsAutoGenerate: false, // Automatically speak completed assistant replies
    ttsVoice: '', // Voice name for TTS (from SillyTavern voice map)
    soundOnComplete: false, // Play notification sound when generation finishes
    displayMode: 'drawer', // Display mode: 'drawer' (overlay), 'pinned' (sidebar), 'fullscreen'
    panelWidth: 400, // Preferred desktop drawer width; viewport clamping does not overwrite it
    useMultiMessageFormat: false, // Send structured multi-message array instead of concatenated prompt
    useStandardGeneration: false // Use ST's generateRaw helper for compatibility mode
});

/**
 * Get or initialize extension settings
 * @returns {Object} Extension settings
 */
export function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();

    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }

    // Migrate pinnedMode → displayMode for existing users (must run before defaults fill)
    if (Object.hasOwn(extensionSettings[MODULE_NAME], 'pinnedMode')) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], 'displayMode')) {
            extensionSettings[MODULE_NAME].displayMode = extensionSettings[MODULE_NAME].pinnedMode ? 'pinned' : 'drawer';
        }
        delete extensionSettings[MODULE_NAME].pinnedMode;
    }

    // Ensure all default keys exist
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], key)) {
            extensionSettings[MODULE_NAME][key] = structuredClone(DEFAULT_SETTINGS[key]);
        }
    }

    migrateConnectionProfileSetting(extensionSettings[MODULE_NAME]);

    return extensionSettings[MODULE_NAME];
}

function migrateConnectionProfileSetting(settings) {
    if (settings.connectionProfileId || !settings.connectionProfile) return;

    const migratedId = resolveConnectionProfileId(settings.connectionProfile);
    if (migratedId) {
        settings.connectionProfileId = migratedId;
        settings.connectionProfile = '';
    }
}

/**
 * Update extension settings
 * @param {Object} updates Settings to update
 */
export function updateSettings(updates) {
    const settings = getSettings();
    const normalizedUpdates = { ...updates };

    if (Object.hasOwn(normalizedUpdates, 'connectionProfile') && !Object.hasOwn(normalizedUpdates, 'connectionProfileId')) {
        normalizedUpdates.connectionProfileId = normalizedUpdates.connectionProfile
            ? (resolveConnectionProfileId(normalizedUpdates.connectionProfile) || normalizedUpdates.connectionProfile)
            : '';
        normalizedUpdates.connectionProfile = '';
    }

    Object.assign(settings, normalizedUpdates);

    const { saveSettingsDebounced } = SillyTavern.getContext();
    saveSettingsDebounced();
    refreshSettingsOverview();
}

/**
 * Reset OOC prompt to default
 */
export function resetOocPrompt() {
    updateSettings({ oocSystemPrompt: DEFAULT_OOC_PROMPT });
}

/**
 * Get the default OOC prompt
 * @returns {string} Default OOC prompt
 */
export function getDefaultOocPrompt() {
    return DEFAULT_OOC_PROMPT;
}

/**
 * Split the quick prompts textarea into prompts, one per non-empty line
 * @param {string} text Textarea value
 * @returns {string[]} Prompts
 */
export function parseQuickPrompts(text) {
    return String(text || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
}

/**
 * Saved quick prompts shown when starting a thread
 * @returns {string[]} Prompts
 */
export function getQuickPrompts() {
    const prompts = getSettings().quickPrompts;
    return Array.isArray(prompts) ? prompts.filter(p => typeof p === 'string' && p.trim()) : [];
}

/**
 * Get the current display mode
 * @returns {'drawer'|'pinned'|'fullscreen'} Display mode
 */
export function getDisplayMode() {
    return getSettings().displayMode || 'drawer';
}

export function isGlobalApiProfileForced() {
    const settings = getSettings();
    return !!(settings.useAlternativeApi && settings.forceGlobalApiProfile);
}

/**
 * Set the display mode
 * @param {'drawer'|'pinned'|'fullscreen'} mode Display mode
 */
export function setDisplayMode(mode) {
    updateSettings({ displayMode: mode });
}

/** Update the collapsed headers without changing any stored settings. */
function refreshSettingsOverview() {
    if (typeof document === 'undefined' || !document.getElementById('sp_settings_general_summary')) return;
    const settings = getSettings();
    const setSummary = (section, text) => {
        const element = document.getElementById(`sp_settings_${section}_summary`);
        if (element && element.textContent !== text) element.textContent = text;
    };

    const display = { drawer: 'Drawer', pinned: 'Pinned sidebar', fullscreen: 'Fullscreen' }[settings.displayMode] || 'Drawer';
    setSummary('general', `${display} · ${settings.textSize}px · Sound ${settings.soundOnComplete ? 'on' : 'off'}`);

    let history = settings.chatHistoryLimit > 0 ? `Last ${settings.chatHistoryLimit} messages` : 'All history';
    if (settings.chatHistoryRangeMode === 'start_to' && settings.chatHistoryRangeEnd) {
        history = `History through ${settings.chatHistoryRangeEnd}`;
    } else if (settings.chatHistoryRangeMode === 'from_to_end' && settings.chatHistoryRangeStart) {
        history = `History from ${settings.chatHistoryRangeStart}`;
    } else if (settings.chatHistoryRangeMode === 'between' && settings.chatHistoryRangeStart && settings.chatHistoryRangeEnd) {
        history = `History ${Math.min(settings.chatHistoryRangeStart, settings.chatHistoryRangeEnd)}–${Math.max(settings.chatHistoryRangeStart, settings.chatHistoryRangeEnd)}`;
    }
    const sourceCount = ['includeCharacterCard', 'includeSystemPrompt', 'includeAuthorsNote', ...Object.values(CONTEXT_TOGGLE_INPUTS)]
        .filter(key => settings[key]).length;
    const swipes = { user: 'User swipes', assistant: 'AI swipes', both: 'User + AI swipes' }[settings.swipeContextMode];
    setSummary('context', settings.characterCardOnly ? 'Character card only' : [history, `${sourceCount} source${sourceCount === 1 ? '' : 's'}`, swipes].filter(Boolean).join(' · '));

    const prompts = getQuickPrompts().length;
    setSummary('prompts', `${prompts} quick prompt${prompts === 1 ? '' : 's'} · ${settings.oocSystemPrompt === DEFAULT_OOC_PROMPT ? 'Default' : 'Custom'} instructions`);
    setSummary('voice', settings.ttsEnabled
        ? `${settings.ttsAutoGenerate ? 'Automatic' : 'Manual'} · ${String(settings.ttsVoice || '').trim() || 'Default voice'}`
        : 'Off');

    const embeddings = getEmbeddingSettings();
    const provider = { openrouter: 'OpenRouter', openai: 'OpenAI', ollama: 'Ollama' }[embeddings.provider] || embeddings.provider;
    setSummary('search', embeddings.enabled
        ? `Semantic · ${isUsingSharedConfig() ? 'Chat Manager' : provider} · ${embeddings.model || 'Model not set'}`
        : 'Keyword search only');

    const profile = settings.connectionProfileId || settings.connectionProfile;
    setSummary('connection', settings.useAlternativeApi
        ? `${getConnectionProfileLabel(profile) || 'Choose a connection profile'}${settings.forceGlobalApiProfile ? ' · All threads' : ' · Default for new threads'}`
        : 'Current SillyTavern profile');
    const advanced = [settings.useMultiMessageFormat && 'Multi-message format', settings.useStandardGeneration && 'Standard generation'].filter(Boolean);
    setSummary('advanced', advanced.join(' · ') || 'Compatibility options');
}

/**
 * Load settings into the UI
 */
export function loadSettingsUI() {
    const settings = getSettings();

    // Chat history limit slider
    const historySlider = document.getElementById('sp_chat_history_limit');
    const historyValue = document.getElementById('sp_chat_history_limit_value');
    if (historySlider && historyValue) {
        historySlider.value = settings.chatHistoryLimit;
        historyValue.textContent = settings.chatHistoryLimit === 0 ? 'All' : settings.chatHistoryLimit;
    }

    // Chat history range controls
    const rangeModeSelect = document.getElementById('sp_chat_history_range_mode');
    const rangeStartInput = document.getElementById('sp_chat_history_range_start');
    const rangeEndInput = document.getElementById('sp_chat_history_range_end');
    if (rangeModeSelect) {
        rangeModeSelect.value = settings.chatHistoryRangeMode || 'all';
    }
    if (rangeStartInput) {
        rangeStartInput.value = settings.chatHistoryRangeStart ?? '';
    }
    if (rangeEndInput) {
        rangeEndInput.value = settings.chatHistoryRangeEnd ?? '';
    }
    updateRangeInputsVisibility();

    const swipeContextSelect = document.getElementById('sp_swipe_context_mode');
    if (swipeContextSelect) {
        swipeContextSelect.value = settings.swipeContextMode || 'none';
    }

    // Include character card toggle
    const charCardToggle = document.getElementById('sp_include_char_card');
    if (charCardToggle) {
        charCardToggle.checked = settings.includeCharacterCard;
    }

    const charCardOnlyToggle = document.getElementById('sp_char_card_only');
    if (charCardOnlyToggle) {
        charCardOnlyToggle.checked = settings.characterCardOnly;
    }

    // Include system prompt toggle
    const sysPromptToggle = document.getElementById('sp_include_sys_prompt');
    if (sysPromptToggle) {
        sysPromptToggle.checked = settings.includeSystemPrompt;
    }

    // Include author's note toggle
    const authorsNoteToggle = document.getElementById('sp_include_authors_note');
    if (authorsNoteToggle) {
        authorsNoteToggle.checked = settings.includeAuthorsNote;
    }

    for (const [inputId, key] of Object.entries(CONTEXT_TOGGLE_INPUTS)) {
        const toggle = document.getElementById(inputId);
        if (toggle) {
            toggle.checked = !!settings[key];
        }
    }

    const quickPromptsTextarea = document.getElementById('sp_quick_prompts');
    if (quickPromptsTextarea) {
        quickPromptsTextarea.value = getQuickPrompts().join('\n');
    }

    // OOC system prompt textarea
    const oocPromptTextarea = document.getElementById('sp_ooc_prompt');
    if (oocPromptTextarea) {
        oocPromptTextarea.value = settings.oocSystemPrompt;
    }

    // Use alternative API toggle
    const altApiToggle = document.getElementById('sp_use_alt_api');
    if (altApiToggle) {
        altApiToggle.checked = settings.useAlternativeApi;
    }

    // Connection profile dropdown visibility
    const profileContainer = document.getElementById('sp_profile_container');
    if (profileContainer) {
        profileContainer.hidden = !settings.useAlternativeApi;
    }

    const forceGlobalApiToggle = document.getElementById('sp_force_global_api_profile');
    if (forceGlobalApiToggle) {
        forceGlobalApiToggle.checked = settings.forceGlobalApiProfile;
    }

    // Connection profile dropdown
    const profileSelect = document.getElementById('sp_connection_profile');
    if (profileSelect) {
        profileSelect.value = settings.connectionProfileId || settings.connectionProfile || '';
    }

    // Text size slider
    const textSizeSlider = document.getElementById('sp_text_size');
    const textSizeValue = document.getElementById('sp_text_size_value');
    if (textSizeSlider && textSizeValue) {
        textSizeSlider.value = settings.textSize;
        textSizeValue.textContent = `${settings.textSize}px`;
    }

    // Apply text size to the UI
    applyTextSize(settings.textSize);

    // TTS enabled toggle
    const ttsEnabledToggle = document.getElementById('sp_tts_enabled');
    if (ttsEnabledToggle) {
        ttsEnabledToggle.checked = settings.ttsEnabled;
    }

    const ttsAutoGenerateToggle = document.getElementById('sp_tts_auto_generate');
    if (ttsAutoGenerateToggle) {
        ttsAutoGenerateToggle.checked = settings.ttsAutoGenerate;
    }

    // TTS voice input
    const ttsVoiceInput = document.getElementById('sp_tts_voice');
    if (ttsVoiceInput) {
        ttsVoiceInput.value = settings.ttsVoice || '';
    }

    // TTS voice container visibility
    const ttsVoiceContainer = document.getElementById('sp_tts_voice_container');
    if (ttsVoiceContainer) {
        ttsVoiceContainer.hidden = !settings.ttsEnabled;
    }

    // Sound on completion toggle
    const soundToggle = document.getElementById('sp_sound_on_complete');
    if (soundToggle) {
        soundToggle.checked = settings.soundOnComplete;
    }

    // Display mode select
    const displayModeSelect = document.getElementById('sp_display_mode');
    if (displayModeSelect) {
        displayModeSelect.value = settings.displayMode || 'drawer';
    }

    // Multi-message format toggle
    const multiMsgToggle = document.getElementById('sp_multi_message_format');
    if (multiMsgToggle) {
        multiMsgToggle.checked = settings.useMultiMessageFormat;
    }

    // Standard generation toggle
    const stdGenToggle = document.getElementById('sp_standard_generation');
    if (stdGenToggle) {
        stdGenToggle.checked = settings.useStandardGeneration;
    }

    // Embeddings / semantic search
    loadEmbeddingSettingsUI();
    refreshSettingsOverview();
}

/**
 * Load embedding settings into the UI.
 */
function loadEmbeddingSettingsUI() {
    const emb = getStoredEmbeddingSettings();

    const enabledToggle = document.getElementById('sp_emb_enabled');
    if (enabledToggle) enabledToggle.checked = emb.enabled;

    const sharedToggle = document.getElementById('sp_emb_use_shared');
    if (sharedToggle) sharedToggle.checked = emb.useSharedConfig;

    const providerSelect = document.getElementById('sp_emb_provider');
    if (providerSelect) providerSelect.value = emb.provider;

    const apiKeyInput = document.getElementById('sp_emb_api_key');
    if (apiKeyInput) apiKeyInput.value = emb.apiKey || '';

    const ollamaUrlInput = document.getElementById('sp_emb_ollama_url');
    if (ollamaUrlInput) ollamaUrlInput.value = emb.ollamaUrl || '';

    const modelInput = document.getElementById('sp_emb_model');
    if (modelInput) modelInput.value = emb.model || '';

    updateEmbeddingConfigVisibility();
    refreshEmbeddingCacheStatus();
}

/**
 * Show/hide provider-specific inputs and disable the config block when the
 * Chat Manager config is being shared.
 */
function updateEmbeddingConfigVisibility() {
    const emb = getStoredEmbeddingSettings();
    const sharing = emb.useSharedConfig && isUsingSharedConfig();

    const options = document.getElementById('sp_emb_options');
    if (options) options.hidden = !emb.enabled;

    const configBlock = document.getElementById('sp_emb_config');
    if (configBlock) {
        configBlock.hidden = sharing;
        configBlock.querySelectorAll('input, select').forEach((el) => { el.disabled = sharing; });
    }

    const sharedNotice = document.getElementById('sp_emb_shared_notice');
    if (sharedNotice) {
        sharedNotice.hidden = !emb.useSharedConfig;
        sharedNotice.textContent = sharing
            ? 'Provider, model and credentials are managed in Chat Manager. Turn off sharing to configure them here.'
            : 'Chat Manager has no embedding configuration available. Your local settings below are used.';
    }

    const apiKeyWrap = document.getElementById('sp_emb_api_key_wrap');
    const ollamaWrap = document.getElementById('sp_emb_ollama_wrap');
    const isOllama = emb.provider === 'ollama';
    if (apiKeyWrap) apiKeyWrap.hidden = isOllama;
    if (ollamaWrap) ollamaWrap.hidden = !isOllama;
}

/**
 * Update the embedding cache status line.
 */
async function refreshEmbeddingCacheStatus() {
    const statusEl = document.getElementById('sp_emb_status');
    if (!statusEl) return;
    const emb = getStoredEmbeddingSettings();
    const sharing = emb.useSharedConfig && isUsingSharedConfig();
    try {
        const stats = await getCacheStats();
        const source = sharing ? 'Using Chat Manager config. ' : '';
        statusEl.textContent = `${source}Cached embeddings: ${stats.count} (~${stats.estimatedSizeKB} KB)`;
    } catch {
        statusEl.textContent = sharing ? 'Using Chat Manager config.' : '';
    }
}

/**
 * Initialize settings event listeners
 */
export function initSettingsListeners() {
    initConnectionProfileChangeListeners();
    initEmbeddingSettingsListeners();

    const swipeContextSelect = document.getElementById('sp_swipe_context_mode');
    if (swipeContextSelect) {
        bindOnce(swipeContextSelect, 'change', (e) => {
            updateSettings({ swipeContextMode: e.target.value });
        });
    }

    // Chat history limit slider
    const historySlider = document.getElementById('sp_chat_history_limit');
    const historyValue = document.getElementById('sp_chat_history_limit_value');
    if (historySlider) {
        bindOnce(historySlider, 'input', (e) => {
            const value = parseInt(e.target.value, 10);
            if (historyValue) {
                historyValue.textContent = value === 0 ? 'All' : value;
            }
            updateSettings({ chatHistoryLimit: value });
        });
    }

    // Chat history range mode
    const rangeModeSelect = document.getElementById('sp_chat_history_range_mode');
    const rangeStartInput = document.getElementById('sp_chat_history_range_start');
    const rangeEndInput = document.getElementById('sp_chat_history_range_end');
    if (rangeModeSelect) {
        bindOnce(rangeModeSelect, 'change', (e) => {
            updateSettings({ chatHistoryRangeMode: e.target.value });
            updateRangeInputsVisibility();
        });
    }

    if (rangeStartInput) {
        bindOnce(rangeStartInput, 'input', (e) => {
            updateSettings({ chatHistoryRangeStart: parseRangeNumber(e.target.value) });
        });
    }

    if (rangeEndInput) {
        bindOnce(rangeEndInput, 'input', (e) => {
            updateSettings({ chatHistoryRangeEnd: parseRangeNumber(e.target.value) });
        });
    }

    // Include character card toggle
    const charCardToggle = document.getElementById('sp_include_char_card');
    if (charCardToggle) {
        bindOnce(charCardToggle, 'change', (e) => {
            updateSettings({ includeCharacterCard: e.target.checked });
        });
    }

    const charCardOnlyToggle = document.getElementById('sp_char_card_only');
    if (charCardOnlyToggle) {
        bindOnce(charCardOnlyToggle, 'change', (e) => {
            const enabled = e.target.checked;
            updateSettings({ characterCardOnly: enabled, includeCharacterCard: enabled ? true : getSettings().includeCharacterCard });
            if (enabled && charCardToggle) {
                charCardToggle.checked = true;
            }
        });
    }

    // Include system prompt toggle
    const sysPromptToggle = document.getElementById('sp_include_sys_prompt');
    if (sysPromptToggle) {
        bindOnce(sysPromptToggle, 'change', (e) => {
            updateSettings({ includeSystemPrompt: e.target.checked });
        });
    }

    // Include author's note toggle
    const authorsNoteToggle = document.getElementById('sp_include_authors_note');
    if (authorsNoteToggle) {
        bindOnce(authorsNoteToggle, 'change', (e) => {
            updateSettings({ includeAuthorsNote: e.target.checked });
        });
    }

    for (const [inputId, key] of Object.entries(CONTEXT_TOGGLE_INPUTS)) {
        const toggle = document.getElementById(inputId);
        if (toggle) {
            bindOnce(toggle, 'change', (e) => {
                updateSettings({ [key]: e.target.checked });
            });
        }
    }

    // Quick prompts: one per line
    const quickPromptsTextarea = document.getElementById('sp_quick_prompts');
    if (quickPromptsTextarea) {
        bindOnce(quickPromptsTextarea, 'input', (e) => {
            updateSettings({ quickPrompts: parseQuickPrompts(e.target.value) });
        });
    }

    const resetQuickPromptsButton = document.getElementById('sp_reset_quick_prompts');
    if (resetQuickPromptsButton) {
        bindOnce(resetQuickPromptsButton, 'click', () => {
            updateSettings({ quickPrompts: [...DEFAULT_QUICK_PROMPTS] });
            if (quickPromptsTextarea) {
                quickPromptsTextarea.value = DEFAULT_QUICK_PROMPTS.join('\n');
            }
        });
    }

    // OOC system prompt textarea
    const oocPromptTextarea = document.getElementById('sp_ooc_prompt');
    if (oocPromptTextarea) {
        bindOnce(oocPromptTextarea, 'input', (e) => {
            updateSettings({ oocSystemPrompt: e.target.value });
        });
    }

    // Reset OOC prompt button
    const resetButton = document.getElementById('sp_reset_ooc_prompt');
    if (resetButton) {
        bindOnce(resetButton, 'click', () => {
            resetOocPrompt();
            if (oocPromptTextarea) {
                oocPromptTextarea.value = DEFAULT_OOC_PROMPT;
            }
        });
    }

    // Use alternative API toggle
    const altApiToggle = document.getElementById('sp_use_alt_api');
    const profileContainer = document.getElementById('sp_profile_container');
    if (altApiToggle) {
        bindOnce(altApiToggle, 'change', (e) => {
            updateSettings({ useAlternativeApi: e.target.checked });
            if (profileContainer) {
                profileContainer.hidden = !e.target.checked;
            }
            dispatchConnectionProfilesChanged();
        });
    }

    const forceGlobalApiToggle = document.getElementById('sp_force_global_api_profile');
    if (forceGlobalApiToggle) {
        bindOnce(forceGlobalApiToggle, 'change', (e) => {
            updateSettings({ forceGlobalApiProfile: e.target.checked });
            dispatchConnectionProfilesChanged();
        });
    }

    // Connection profile dropdown
    const profileSelect = document.getElementById('sp_connection_profile');
    if (profileSelect) {
        bindOnce(profileSelect, 'change', (e) => {
            updateSettings({ connectionProfileId: e.target.value, connectionProfile: '' });
        });
    }

    // Text size slider
    const textSizeSlider = document.getElementById('sp_text_size');
    const textSizeValue = document.getElementById('sp_text_size_value');
    if (textSizeSlider) {
        bindOnce(textSizeSlider, 'input', (e) => {
            const value = parseInt(e.target.value, 10);
            if (textSizeValue) {
                textSizeValue.textContent = `${value}px`;
            }
            updateSettings({ textSize: value });
            applyTextSize(value);
        });
    }

    // TTS enabled toggle
    const ttsEnabledToggle = document.getElementById('sp_tts_enabled');
    const ttsVoiceContainer = document.getElementById('sp_tts_voice_container');
    if (ttsEnabledToggle) {
        bindOnce(ttsEnabledToggle, 'change', (e) => {
            updateSettings({ ttsEnabled: e.target.checked });
            if (ttsVoiceContainer) {
                ttsVoiceContainer.hidden = !e.target.checked;
            }
        });
    }

    const ttsAutoGenerateToggle = document.getElementById('sp_tts_auto_generate');
    if (ttsAutoGenerateToggle) {
        bindOnce(ttsAutoGenerateToggle, 'change', (e) => {
            updateSettings({ ttsAutoGenerate: e.target.checked });
        });
    }

    // TTS voice input
    const ttsVoiceInput = document.getElementById('sp_tts_voice');
    if (ttsVoiceInput) {
        bindOnce(ttsVoiceInput, 'input', (e) => {
            updateSettings({ ttsVoice: e.target.value.trim() });
        });
    }

    // Sound on completion toggle
    const soundToggle = document.getElementById('sp_sound_on_complete');
    if (soundToggle) {
        bindOnce(soundToggle, 'change', (e) => {
            updateSettings({ soundOnComplete: e.target.checked });
        });
    }

    // Display mode select
    const displayModeSelect = document.getElementById('sp_display_mode');
    if (displayModeSelect) {
        bindOnce(displayModeSelect, 'change', (e) => {
            updateSettings({ displayMode: e.target.value });
        });
    }

    // Multi-message format toggle
    const multiMsgToggle = document.getElementById('sp_multi_message_format');
    if (multiMsgToggle) {
        bindOnce(multiMsgToggle, 'change', (e) => {
            updateSettings({ useMultiMessageFormat: e.target.checked });
        });
    }

    // Standard generation toggle
    const stdGenToggle = document.getElementById('sp_standard_generation');
    if (stdGenToggle) {
        bindOnce(stdGenToggle, 'change', (e) => {
            updateSettings({ useStandardGeneration: e.target.checked });
        });
    }
}

/**
 * Wire up embedding / semantic search settings inputs.
 */
function initEmbeddingSettingsListeners() {
    const enabledToggle = document.getElementById('sp_emb_enabled');
    if (enabledToggle) {
        bindOnce(enabledToggle, 'change', (e) => {
            updateEmbeddingSettingsUI({ enabled: e.target.checked });
        });
    }

    const sharedToggle = document.getElementById('sp_emb_use_shared');
    if (sharedToggle) {
        bindOnce(sharedToggle, 'change', (e) => {
            updateEmbeddingSettingsUI({ useSharedConfig: e.target.checked });
            refreshEmbeddingCacheStatus();
        });
    }

    const providerSelect = document.getElementById('sp_emb_provider');
    if (providerSelect) {
        bindOnce(providerSelect, 'change', (e) => {
            updateEmbeddingSettingsUI({ provider: e.target.value });
        });
    }

    const apiKeyInput = document.getElementById('sp_emb_api_key');
    if (apiKeyInput) {
        bindOnce(apiKeyInput, 'input', (e) => {
            updateEmbeddingSettingsUI({ apiKey: e.target.value.trim() });
        });
    }

    const ollamaUrlInput = document.getElementById('sp_emb_ollama_url');
    if (ollamaUrlInput) {
        bindOnce(ollamaUrlInput, 'input', (e) => {
            updateEmbeddingSettingsUI({ ollamaUrl: e.target.value.trim() });
        });
    }

    const modelInput = document.getElementById('sp_emb_model');
    if (modelInput) {
        bindOnce(modelInput, 'input', (e) => {
            updateEmbeddingSettingsUI({ model: e.target.value.trim() });
        });
    }

    const clearCacheBtn = document.getElementById('sp_emb_clear_cache');
    if (clearCacheBtn) {
        bindOnce(clearCacheBtn, 'click', async () => {
            try {
                await clearEmbeddingCache();
                if (typeof toastr !== 'undefined') toastr.success('Embedding cache cleared');
            } catch (err) {
                console.error('[ScratchPad] Failed to clear embedding cache:', err);
                if (typeof toastr !== 'undefined') toastr.error('Failed to clear embedding cache');
            }
            refreshEmbeddingCacheStatus();
        });
    }
}

function updateEmbeddingSettingsUI(updates) {
    updateEmbeddingSettings(updates);
    updateEmbeddingConfigVisibility();
    refreshSettingsOverview();
}

let connectionProfileListenersInitialized = false;

function initConnectionProfileChangeListeners() {
    if (connectionProfileListenersInitialized) return;

    const context = SillyTavern.getContext();
    const eventSource = context?.eventSource;
    const eventTypes = context?.eventTypes || {};
    if (!eventSource?.on) return;

    const refreshProfiles = () => {
        populateConnectionProfiles();
        dispatchConnectionProfilesChanged();
    };

    [
        eventTypes.CONNECTION_PROFILE_CREATED,
        eventTypes.CONNECTION_PROFILE_UPDATED,
        eventTypes.CONNECTION_PROFILE_DELETED,
    ].filter(Boolean).forEach(eventName => eventSource.on(eventName, refreshProfiles));

    connectionProfileListenersInitialized = true;
}

function bindOnce(element, eventName, handler) {
    if (!element) return;
    const key = `spBound${eventName.charAt(0).toUpperCase()}${eventName.slice(1)}`;
    if (element.dataset[key]) return;
    element.addEventListener(eventName, handler);
    element.dataset[key] = 'true';
}

function updateRangeInputsVisibility() {
    const rangeModeSelect = document.getElementById('sp_chat_history_range_mode');
    const rangeInputs = document.getElementById('sp_chat_history_range_inputs');
    if (!rangeModeSelect || !rangeInputs) return;

    rangeInputs.style.display = rangeModeSelect.value === 'all' ? 'none' : 'flex';
}

function parseRangeNumber(value) {
    const parsed = parseInt(value, 10);
    if (Number.isNaN(parsed) || parsed <= 0) return null;
    return parsed;
}

/**
 * Apply text size to the Scratch Pad UI
 * @param {number} size Text size in pixels
 */
export function applyTextSize(size) {
    document.documentElement.style.setProperty('--sp-text-size', `${size}px`);
}

/**
 * Get current context settings from global settings
 * Used when creating new threads to copy current global context settings
 * @returns {Object} Context settings object
 */
export function getCurrentContextSettings() {
    const settings = getSettings();
    const profileId = settings.useAlternativeApi
        ? resolveConnectionProfileId(settings.connectionProfileId || settings.connectionProfile)
        : null;

    return {
        chatHistoryRangeMode: settings.chatHistoryRangeMode,
        chatHistoryRangeStart: settings.chatHistoryRangeStart,
        chatHistoryRangeEnd: settings.chatHistoryRangeEnd,
        swipeContextMode: settings.swipeContextMode,
        characterCardOnly: settings.characterCardOnly,
        includeCharacterCard: settings.includeCharacterCard,
        includeSystemPrompt: settings.includeSystemPrompt,
        includeAuthorsNote: settings.includeAuthorsNote,
        includePersona: settings.includePersona,
        includeWorldInfo: settings.includeWorldInfo,
        includeSummary: settings.includeSummary,
        includeHiddenMessages: settings.includeHiddenMessages,
        includeVectorRecall: settings.includeVectorRecall,
        connectionProfileId: profileId,
        connectionProfile: null
    };
}

/**
 * Populate connection profiles dropdown
 */
export async function populateConnectionProfiles() {
    const profileSelect = document.getElementById('sp_connection_profile');
    if (!profileSelect) return;

    const settings = getSettings();
    const result = renderConnectionProfileOptions(profileSelect, settings.connectionProfileId || settings.connectionProfile);

    if (result.selectedId && settings.connectionProfileId !== result.selectedId) {
        updateSettings({ connectionProfileId: result.selectedId, connectionProfile: '' });
    }
    refreshSettingsOverview();
}

/**
 * Get list of connection profiles from SillyTavern
 * @returns {Promise<Array>} Array of supported profile objects
 */
export async function getConnectionProfiles() {
    return getConnectionProfileList();
}
