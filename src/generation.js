/**
 * Generation module for Scratch Pad extension
 * Handles AI generation and prompt building
 */

import { getSettings, isGlobalApiProfileForced } from './settings.js';
import { getThreads, getThread, updateThread, addMessage, updateMessage, getMessage, saveMetadata, saveMetadataInBackground, DEFAULT_CONTEXT_SETTINGS, getThreadContextSettings, ensureSwipeFields, addSwipe, setActiveSwipe, deleteSwipe, syncSwipeToMessage, getTimestamp } from './storage.js';
import { getConnectionProfile, getConnectionProfileApiMap, resolveConnectionProfileId } from './connectionProfiles.js';
import { parseThinkingFromText, extractReasoningFromResult, mergeReasoningCandidates, createHiddenReasoningCandidate, createReasoningMeta, REASONING_SOURCE, REASONING_STATE } from './reasoning.js';
import { isStreamingSupported, streamGeneration, buildStreamReasoning, hasChatCompletionService, requestChatCompletion } from './streaming.js';
import { isAbortError, throwIfAborted, awaitWithSignal } from './requestLifecycle.js';
import { appendAuthorsNoteToMessages, appendAuthorsNoteToPromptParts } from './authorsNote.js';
import { buildSwipeContext, getSwipeMessageIndices } from './swipeContext.js';
import { chatScope, captureChatContext, fingerprintChatMessage, previousContext, contextChangeNotice, prepareContextSnapshot, recordSuccessfulContext, CONTEXT_REFERENCE_INSTRUCTION } from './contextTracking.js';
import { createPromptRegexProcessor } from './promptRegex.js';
import { buildCharacterCardsContext, buildPersonaContext, buildWorldInfoContext, filterHiddenMessages, formatChatHistory, getLatestSummary, getUserName, createPromptTextResolver } from './contextSources.js';
import { buildRecallQuery, findRelatedMessages, activateRelatedLore, getRecallLimit } from './vectorRecall.js';
import { isDebugThread } from './threadModes.js';
import { buildDebugSnapshot, DEBUG_SYSTEM_PROMPT } from './debugContext.js';
import { readDebugRuntime } from './debugRuntime.js';
import { autoSpeakText } from './tts.js';
import { getStSystemPrompt } from './systemPrompt.js';
import { filterThreadForCurrentBranch } from './branchHistory.js';

const QUESTION_HEADING = '--- USER QUESTION ---';
const TITLE_REGEX = /^\*\*Title:\s*(.+?)\*\*\s*/m;

/**
 * Get the Author's Note from the current chat's metadata
 * @returns {string} Author's Note text, or empty string if not set
 */
function getAuthorsNote() {
    const { chatMetadata } = SillyTavern.getContext();
    const note = chatMetadata?.note_prompt;
    return (typeof note === 'string' && note.trim()) ? note.trim() : '';
}

/**
 * Pick the main-chat messages a thread sends. Ranges use 1-based positions in
 * the full chat. Hidden messages are dropped unless the thread includes them,
 * and the history limit counts only messages the model will see.
 * @param {Array} chat Main chat
 * @param {Object} settings Thread context settings plus chatHistoryLimit
 * @returns {Array} Selected messages
 */
function selectChatHistory(chat, settings) {
    if (!chat || chat.length === 0) return [];

    const keepVisible = messages => settings.includeHiddenMessages ? messages.filter(Boolean) : filterHiddenMessages(messages);
    const range = selectChatRange(chat, settings);
    if (range) return keepVisible(range);

    const historyLimit = settings.chatHistoryLimit || 0;
    const visible = keepVisible(chat);
    return historyLimit > 0 ? visible.slice(-historyLimit) : visible;
}

/**
 * Slice the chat to the thread's message range
 * @param {Array} chat Main chat
 * @param {Object} settings Thread context settings
 * @returns {Array|null} Messages in range, or null when no complete range is set
 */
function selectChatRange(chat, settings) {
    const rangeMode = settings.chatHistoryRangeMode || 'all';
    const rangeStart = settings.chatHistoryRangeStart;
    const rangeEnd = settings.chatHistoryRangeEnd;
    const total = chat.length;
    let startIndex = 0;
    let endIndex = total - 1;

    if (rangeMode === 'start_to') {
        if (!rangeEnd) return null;
        endIndex = Math.min(total - 1, Math.max(0, rangeEnd - 1));
    } else if (rangeMode === 'from_to_end') {
        if (!rangeStart) return null;
        startIndex = Math.min(total - 1, Math.max(0, rangeStart - 1));
    } else if (rangeMode === 'between') {
        if (!rangeStart || !rangeEnd) return null;
        startIndex = Math.min(total - 1, Math.max(0, rangeStart - 1));
        endIndex = Math.min(total - 1, Math.max(0, rangeEnd - 1));
        if (startIndex > endIndex) {
            [startIndex, endIndex] = [endIndex, startIndex];
        }
    } else {
        return null;
    }

    return chat.slice(startIndex, endIndex + 1);
}

function isCompleteThreadMessage(message) {
    return !message?.status || message.status === 'complete';
}

/**
 * Format thread history for context
 * @param {Array} messages Thread messages array
 * @returns {string} Formatted thread history
 */
function formatThreadHistory(messages) {
    if (!messages || messages.length === 0) return '';

    return messages
        .filter(isCompleteThreadMessage)
        .map(msg => {
            const role = msg.role === 'user' ? 'User' : 'Assistant';
            return `${role}: ${msg.content}`;
        }).join('\n\n');
}

/**
 * Build thread messages as an array of {role, content} objects for multi-message mode
 * @param {Array} messages Thread messages array
 * @returns {Array<{role: string, content: string}>} Messages array
 */
function buildThreadMessages(messages) {
    if (!messages || messages.length === 0) return [];

    return messages
        .filter(isCompleteThreadMessage)
        .map(msg => ({
            role: msg.role === 'user' ? 'user' : 'assistant',
            content: msg.content
        }));
}

/**
 * Context size and response length that apply without a thread override: the
 * connection profile's preset when one is used, otherwise SillyTavern's own.
 * @param {Object} context SillyTavern context
 * @param {string|null} [profileId] Connection Manager profile ID
 * @returns {{contextSize: number|null, responseLength: number}}
 */
function getContextWindow(context, profileId = null) {
    const profileWindow = getProfileContextWindow(context, profileId);
    if (profileWindow) return profileWindow;

    const chatSettings = context?.chatCompletionSettings || {};
    const textSettings = context?.textCompletionSettings || {};

    const maxContext = context?.mainApi === 'openai'
        ? Number(chatSettings.openai_max_context ?? context?.maxContext)
        : Number(context?.maxContext);
    const responseLength = context?.mainApi === 'openai'
        ? Number(chatSettings.openai_max_tokens ?? 0)
        : Number(textSettings.amount_gen ?? textSettings.max_length ?? 0);

    return {
        contextSize: Number.isFinite(maxContext) && maxContext > 0 ? maxContext : null,
        responseLength: Number.isFinite(responseLength) && responseLength > 0 ? responseLength : 0,
    };
}

// These backends are always sent SillyTavern's own context size, so a larger
// prompt would be cut off by the backend instead of being read.
const FIXED_CONTEXT_APIS = Object.freeze(['kobold', 'koboldhorde', 'novel']);

/** Largest size a thread override can reach, or null when only the model limits it. */
function getContextSizeCap(context, profileId) {
    const isFixed = !profileId && FIXED_CONTEXT_APIS.includes(context?.mainApi);
    return isFixed ? getContextWindow(context, profileId).contextSize : null;
}

/**
 * Get the usable prompt budget: the context size minus the response length.
 * @param {Object} context SillyTavern context
 * @param {string|null} [profileId] Connection Manager profile ID
 * @param {number|null} [contextSizeOverride] The thread's own context size
 * @returns {number|null} Prompt token budget, or null if unavailable
 */
function getPromptTokenBudget(context, profileId = null, contextSizeOverride = null) {
    const { contextSize, responseLength } = getContextWindow(context, profileId);
    if (!contextSizeOverride) {
        return contextSize ? Math.max(1, contextSize - responseLength) : null;
    }

    const size = Math.min(contextSizeOverride, getContextSizeCap(context, profileId) ?? Infinity);
    if (size <= responseLength) {
        throw new Error(`This thread's context size (${size} tokens) must be larger than the response length (${responseLength} tokens).`);
    }
    return size - responseLength;
}

/**
 * Context size a thread uses without an override, and the most an override can reach
 * @param {Object|null} contextSettings Thread context settings
 * @returns {{defaultSize: number|null, cap: number|null}} Tokens; null when unknown or not capped
 */
export function getContextSizeInfo(contextSettings) {
    const context = SillyTavern.getContext();
    const { profileId } = getEffectiveProfileResolution(contextSettings);
    return {
        defaultSize: getContextWindow(context, profileId).contextSize,
        cap: getContextSizeCap(context, profileId),
    };
}

function firstFiniteNumber(...values) {
    for (const value of values) {
        const numberValue = Number(value);
        if (Number.isFinite(numberValue) && numberValue > 0) {
            return numberValue;
        }
    }
    return null;
}

function getProfileContextWindow(context, profileId) {
    const profile = getConnectionProfile(profileId, context);
    if (!profile) return null;

    const apiMap = getConnectionProfileApiMap(profile, context);
    const presetApiId = apiMap?.selected === 'openai' ? 'openai' : 'textgenerationwebui';
    const preset = profile.preset && typeof context?.getPresetManager === 'function'
        ? context.getPresetManager(presetApiId)?.getCompletionPresetByName?.(profile.preset)
        : null;

    const chatSettings = context?.chatCompletionSettings || {};
    const textSettings = context?.textCompletionSettings || {};

    const maxContext = apiMap?.selected === 'openai'
        ? firstFiniteNumber(preset?.openai_max_context, chatSettings.openai_max_context, context?.maxContext)
        : firstFiniteNumber(preset?.max_length, textSettings.max_length, context?.maxContext);
    const responseLength = apiMap?.selected === 'openai'
        ? firstFiniteNumber(preset?.openai_max_tokens, chatSettings.openai_max_tokens)
        : firstFiniteNumber(preset?.genamt, textSettings.amount_gen, textSettings.max_length);

    if (!maxContext) return null;

    return { contextSize: maxContext, responseLength: responseLength || 0 };
}

/**
 * Count prompt tokens with SillyTavern's active tokenizer, falling back to a
 * conservative character estimate if the tokenizer is not available in tests.
 * @param {string} text Text to count
 * @returns {Promise<number>} Token count
 */
async function countPromptTokens(text) {
    const context = SillyTavern.getContext();
    const normalized = String(text || '').replace(/\r/gm, '');
    const padding = context?.powerUserSettings?.token_padding ?? 0;

    if (typeof context?.getTokenCountAsync === 'function') {
        return await context.getTokenCountAsync(normalized, padding);
    }

    return Math.ceil(normalized.length / 4) + Number(padding || 0);
}

/**
 * Convert a prompt payload to the text SillyTavern's tokenizer should budget.
 * @param {Object} promptData Prompt payload
 * @returns {string} Joined prompt text
 */
function promptDataToTokenText(promptData) {
    if (Array.isArray(promptData.messages)) {
        return [
            promptData.systemPrompt || '',
            ...promptData.messages.map(message => message?.content || ''),
        ].filter(Boolean).join('\n\n');
    }

    return [promptData.systemPrompt || '', promptData.prompt || ''].filter(Boolean).join('\n\n');
}

/**
 * Remove the oldest variable context item while preserving the current question
 * and fixed instructions.
 * @param {Array} chatMessages Roleplay chat messages
 * @param {Array} scratchpadMessages Previous scratchpad messages
 * @returns {'chat'|'thread'|null} Which list lost an item, or null if both are empty
 */
function removeOldestVariableContext(chatMessages, scratchpadMessages) {
    if (scratchpadMessages.length >= chatMessages.length && scratchpadMessages.length > 0) {
        scratchpadMessages.shift();
        return 'thread';
    }

    const removable = chatMessages.findIndex(message => !message.scratchPadRequired);
    if (removable !== -1) {
        chatMessages.splice(removable, 1);
        return 'chat';
    }

    if (scratchpadMessages.length > 0) {
        scratchpadMessages.shift();
        return 'thread';
    }

    return null;
}

/**
 * Parse thread title from AI response
 * @param {string} response AI response text
 * @returns {Object} { title: string|null, cleanedResponse: string }
 */
export function parseThreadTitle(response) {
    const match = response.match(TITLE_REGEX);

    if (match) {
        return {
            title: match[1].trim(),
            cleanedResponse: response.replace(TITLE_REGEX, '').trim()
        };
    }

    return {
        title: null,
        cleanedResponse: response
    };
}

/**
 * Parse thinking content from AI response
 * Supports <thinking>...</thinking> and <think>...</think> tags
 * @param {string} response AI response text
 * @returns {Object} { thinking: string|null, cleanedResponse: string }
 */
export function parseThinking(response) {
    const { thinking, cleanedResponse } = parseThinkingFromText(response);
    return { thinking, cleanedResponse };
}

/**
 * Generate a fallback thread name from user's question
 * @param {string} question User's question
 * @returns {string} Truncated question as thread name
 */
export function generateFallbackTitle(question) {
    const maxLength = 30;
    if (question.length <= maxLength) {
        return question;
    }
    return question.substring(0, maxLength) + '...';
}

/**
 * Get the effective connection profile for a thread
 * Priority: Thread override -> Global setting -> null (default API)
 * @param {string} threadId Thread ID
 * @returns {string|null} Profile ID to use, or null for default API
 */
export function getEffectiveProfileForThread(threadId) {
    return getEffectiveProfileResolutionForThread(threadId).profileId;
}

function getEffectiveProfileResolutionForThread(threadId) {
    return getEffectiveProfileResolution(getThreadContextSettings(threadId));
}

/**
 * Resolve which connection profile a set of thread context settings uses
 * @param {Object} threadSettings Thread context settings
 * @returns {{profileId: string|null, missingValue: string|null, scope: string|null}}
 */
function getEffectiveProfileResolution(threadSettings) {
    const settings = getSettings();
    const globalValue = settings.connectionProfileId || settings.connectionProfile;

    if (isGlobalApiProfileForced()) {
        const globalProfileId = resolveConnectionProfileId(globalValue);
        if (globalProfileId) {
            return { profileId: globalProfileId, missingValue: null, scope: 'global' };
        }
        if (globalValue) {
            return { profileId: null, missingValue: globalValue, scope: 'global' };
        }
        return { profileId: null, missingValue: null, scope: 'global' };
    }

    const threadValue = threadSettings?.connectionProfileId || threadSettings?.connectionProfile;
    const threadProfileId = resolveConnectionProfileId(threadValue);
    if (threadProfileId) {
        return { profileId: threadProfileId, missingValue: null, scope: 'thread' };
    }
    if (threadValue) {
        return { profileId: null, missingValue: threadValue, scope: 'thread' };
    }

    if (settings.useAlternativeApi) {
        const globalProfileId = resolveConnectionProfileId(globalValue);
        if (globalProfileId) {
            return { profileId: globalProfileId, missingValue: null, scope: 'global' };
        }
        if (globalValue) {
            return { profileId: null, missingValue: globalValue, scope: 'global' };
        }
    }

    return { profileId: null, missingValue: null, scope: null };
}

const warnedProfileFallbacks = new Set();

function warnProfileFallback(resolution) {
    if (!resolution?.missingValue) return;

    const key = `${resolution.scope}:${resolution.missingValue}`;
    if (warnedProfileFallbacks.has(key)) return;
    warnedProfileFallbacks.add(key);

    const message = `Scratch Pad connection profile not found (${resolution.missingValue}); using the active SillyTavern API.`;
    console.warn(`[ScratchPad] ${message}`);
    try {
        toastr?.warning?.(message, 'Scratch Pad');
    } catch {
        // Tests and headless environments may not have toastr.
    }
}

function trimGenerationString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeGenerationInfo(info) {
    const api = trimGenerationString(info?.api);
    const model = trimGenerationString(info?.model);
    return api || model ? { api, model } : null;
}

function getTrackerGenerationInfo() {
    try {
        const tracker = globalThis.window?.['TokenUsageTracker'];
        if (!tracker) return null;

        return normalizeGenerationInfo({
            api: tracker.getCurrentSourceId?.(),
            model: tracker.getCurrentModelId?.(),
        });
    } catch {
        return null;
    }
}

function getActiveGenerationInfo(context = SillyTavern.getContext()) {
    const trackerInfo = getTrackerGenerationInfo();
    const mainApi = trimGenerationString(context?.mainApi);
    const chatSettings = context?.chatCompletionSettings || {};
    const textSettings = context?.textCompletionSettings || {};

    switch (mainApi) {
        case 'openai':
            return normalizeGenerationInfo({
                api: chatSettings.chat_completion_source || trackerInfo?.api || 'openai',
                model: context?.getChatCompletionModel?.() || trackerInfo?.model,
            });
        case 'textgenerationwebui': {
            const type = trimGenerationString(textSettings.type);
            return normalizeGenerationInfo({
                api: type === 'ooba' ? 'textgenerationwebui' : type || trackerInfo?.api || 'textgenerationwebui',
                model: context?.onlineStatus || trackerInfo?.model,
            });
        }
        case 'kobold':
            return normalizeGenerationInfo({
                api: 'kobold',
                model: context?.onlineStatus || trackerInfo?.model,
            });
        default:
            return normalizeGenerationInfo({
                api: trackerInfo?.api || mainApi,
                model: trackerInfo?.model,
            });
    }
}

function getProfileGenerationInfo(profile) {
    return normalizeGenerationInfo({
        api: profile?.api,
        model: profile?.model,
    });
}

function getGenerationInfoForResolution(resolution, context = SillyTavern.getContext()) {
    if (resolution?.profileId) {
        const profile = getConnectionProfile(resolution.profileId, context);
        const profileInfo = getProfileGenerationInfo(profile);
        if (profileInfo) return profileInfo;
    }

    return getActiveGenerationInfo(context);
}

function generationInfoToExtra(generationInfo, promptStats = null) {
    const normalized = normalizeGenerationInfo(generationInfo);
    const extra = normalized ? { ...normalized } : {};
    if (promptStats) {
        extra.promptStats = { ...promptStats };
    }
    return extra;
}

function buildReasoningPayload(responseText, streamReasoning = null, resultReasoning = null, hiddenReasoning = null) {
    const parsed = parseThinkingFromText(responseText);
    const merged = mergeReasoningCandidates(streamReasoning, resultReasoning, parsed.reasoning, hiddenReasoning);
    return {
        thinking: merged.text || null,
        reasoningMeta: {
            state: merged.state,
            durationMs: merged.durationMs,
            source: merged.source,
            signature: merged.signature,
        },
        cleanedResponse: parsed.cleanedResponse,
    };
}

function buildMessagesForGeneration({ systemPrompt = '', prompt = '', messages: prebuiltMessages = null, debug = false }) {
    const context = SillyTavern.getContext();
    const substitute = debug ? (text => text) : (context.substituteParams || (text => text));

    if (prebuiltMessages) {
        const msgs = [];
        if (systemPrompt) {
            msgs.push({ role: 'system', content: substitute(systemPrompt) });
        }
        for (const msg of prebuiltMessages) {
            msgs.push({ role: msg.role, content: substitute(msg.content) });
        }
        return msgs;
    }

    const msgs = [];
    if (systemPrompt) {
        msgs.push({ role: 'system', content: substitute(systemPrompt) });
    }
    msgs.push({ role: 'user', content: substitute(prompt) });
    return msgs;
}

function createReasoningCandidate(text, source = REASONING_SOURCE.RESULT) {
    const value = typeof text === 'string' ? text.trim() : '';
    return {
        text: value,
        ...createReasoningMeta({
            state: value ? REASONING_STATE.VISIBLE : REASONING_STATE.NONE,
            source,
        }),
    };
}

function isHiddenReasoningProfile(profile, context = SillyTavern.getContext()) {
    const apiMap = getConnectionProfileApiMap(profile, context);
    if (apiMap?.selected !== 'openai') return false;

    const model = String(profile?.model || '').trim();
    if (!model) return false;

    const hiddenReasoningModels = [
        'gpt-4.5',
        'o1',
        'o3',
        'gemini-2.0-flash-thinking-exp',
        'gemini-2.0-pro-exp',
    ];

    return hiddenReasoningModels.some(prefix => model.startsWith(prefix));
}

function createHiddenReasoningCandidateForProfile(durationMs, profile, context = SillyTavern.getContext()) {
    if (!isHiddenReasoningProfile(profile, context)) return null;

    return {
        text: '',
        ...createReasoningMeta({
            state: REASONING_STATE.HIDDEN,
            durationMs,
            source: REASONING_SOURCE.RESULT,
        }),
    };
}

async function reportProfileTokenUsage(inputText, generationResult, profile) {
    try {
        const tracker = window['TokenUsageTracker'];
        if (!tracker) return;

        const inputTokens = await tracker.countTokens(inputText);
        const outputTokens = await tracker.countTokens(generationResult.text || '');
        const reasoningText = generationResult.streamReasoning?.text || generationResult.resultReasoning?.text || '';
        const reasoningTokens = reasoningText ? await tracker.countTokens(reasoningText) : 0;
        const context = SillyTavern.getContext();
        const apiMap = getConnectionProfileApiMap(profile, context);
        const modelId = profile?.model || tracker.getCurrentModelId();
        const sourceId = apiMap?.source || apiMap?.type || profile?.api || tracker.getCurrentSourceId();
        const chatId = context.getCurrentChatId?.() || null;
        tracker.recordUsage(inputTokens, outputTokens, chatId, modelId, sourceId, reasoningTokens);
    } catch (e) {
        console.warn('[ScratchPad] Token usage reporting failed:', e);
    }
}

/**
 * Request fields that give a text completion backend the thread's own context
 * size. Without them it would cut the prompt down to SillyTavern's setting.
 * Chat completion requests carry no context size.
 */
function getContextSizePayload(contextSize, api) {
    return contextSize && api === 'textgenerationwebui'
        ? { truncation_length: contextSize, num_ctx: contextSize }
        : {};
}

/** Call generateRaw with the thread's own context size, leaving SillyTavern's setting alone. */
async function generateRawWithContextSize(context, args, contextSize) {
    const payload = getContextSizePayload(contextSize, context.mainApi);
    const event = context.eventTypes?.TEXT_COMPLETION_SETTINGS_READY;
    if (!Object.keys(payload).length || !event || !context.eventSource) return await context.generateRaw(args);

    // The main chat may send its own request meanwhile; only change ours
    const applyContextSize = params => {
        if (String(params?.prompt).includes(QUESTION_HEADING)) Object.assign(params, payload);
    };
    context.eventSource.on(event, applyContextSize);
    try {
        return await context.generateRaw(args);
    } finally {
        context.eventSource.removeListener(event, applyContextSize);
    }
}

async function callConnectionProfileGeneration({ profileId, systemPrompt = '', prompt = '', messages: prebuiltMessages = null, onToken, debug = false, contextSize = null, signal }) {
    const context = SillyTavern.getContext();
    const service = context.ConnectionManagerRequestService;
    const profile = getConnectionProfile(profileId, context);
    if (!service || !profile) throw new Error(`Connection profile with ID "${profileId}" not found.`);

    const requestMessages = buildMessagesForGeneration({ systemPrompt, prompt, messages: prebuiltMessages, debug });
    const startedAt = Date.now();
    throwIfAborted(signal);
    // Do not retry API failures as another request: an abort may be wrapped by
    // Connection Manager, and a provider may already have billed a partial reply.
    const response = await service.sendRequest(profileId, requestMessages, undefined, {
        extractData: true, includePreset: true,
        ...(debug ? { includeInstruct: false } : {}),
        stream: Boolean(onToken), signal,
    }, getContextSizePayload(contextSize, getConnectionProfileApiMap(profile, context)?.selected));
    throwIfAborted(signal);
    let text = '', reasoning = '';
    if (typeof response === 'function') {
        for await (const chunk of response()) {
            throwIfAborted(signal);
            text = chunk?.text ?? text;
            reasoning = chunk?.state?.reasoning ?? reasoning;
            if (chunk?.text !== undefined) onToken?.(text, false);
        }
    } else {
        text = response?.content || '';
        reasoning = response?.reasoning || '';
    }
    throwIfAborted(signal);
    const generationResult = {
        text,
        streamReasoning: typeof response === 'function' ? createReasoningCandidate(reasoning, REASONING_SOURCE.STREAM) : null,
        resultReasoning: typeof response === 'function' ? null : createReasoningCandidate(reasoning),
        hiddenReasoning: createHiddenReasoningCandidateForProfile(Date.now() - startedAt, profile, context),
    };
    await reportProfileTokenUsage(requestMessages.map(message => message.content || '').join('\n'), generationResult, profile);
    return generationResult;
}

/**
 * Unified generation helper.
 * Uses ST's request service when available, with an isolated abort signal.
 * Older hosts use the legacy adapter selected before sending; provider errors
 * never launch an automatic second generation.
 *
 * @param {Object} options
 * @param {string} options.systemPrompt System prompt
 * @param {string} [options.prompt] User prompt (concatenated format)
 * @param {Array} [options.messages] Pre-built messages array (multi-message format)
 * @param {Function} [options.onToken] Callback for streaming tokens: (accumulatedText, false)
 * @returns {Promise<{text: string, streamReasoning: Object|null, resultReasoning: Object|null}>}
 */
async function callGeneration({ systemPrompt, prompt, messages: prebuiltMessages, onToken, debug = false, contextSize = null, signal }) {
    const context = SillyTavern.getContext();
    const currentApi = context.mainApi;
    let generationResult;
    const startedAt = Date.now();
    const messages = buildMessagesForGeneration({ systemPrompt, prompt, messages: prebuiltMessages, debug });
    throwIfAborted(signal);

    if (onToken && currentApi === 'openai' && isStreamingSupported()) {
        let text = '', reasoning = '';
        for await (const chunk of streamGeneration({ messages, signal })) {
            throwIfAborted(signal);
            text += chunk.text || '';
            reasoning += chunk.reasoning || '';
            if (chunk.text) onToken(text, false);
        }
        generationResult = { text, streamReasoning: buildStreamReasoning(reasoning), resultReasoning: null };
    } else if (currentApi === 'openai' && hasChatCompletionService(context)) {
        const response = await requestChatCompletion({ messages, signal });
        generationResult = { text: response?.content || '', streamReasoning: null, resultReasoning: createReasoningCandidate(response?.reasoning || '') };
    } else if (currentApi === 'openai' && typeof context.sendGenerationRequest === 'function') {
        // Legacy host capability, chosen before sending. Failures never launch
        // another generation, and cancellation never calls the host's global stop.
        const data = await awaitWithSignal(() => context.sendGenerationRequest('quiet', { prompt: messages }), signal);
        if (data?.error) throw new Error(data.error.message || 'The provider reported an error.');
        generationResult = { text: context.extractMessageFromData(data) || '', streamReasoning: null, resultReasoning: extractReasoningFromResult(data) };
    } else {
        let args;
        if (debug) {
            const content = (messages.map(message => `[${message.role.toUpperCase()}]\n${message.content}`).join('\n\n') + '\n\n[ASSISTANT]\n').replace(/\{\{/g, '{\u200b{');
            args = { prompt: [{ role: 'system', content }], instructOverride: true, trimNames: false };
        } else {
            args = prebuiltMessages ? { prompt: messages } : { systemPrompt, prompt };
        }
        const text = await awaitWithSignal(() => generateRawWithContextSize(context, args, contextSize), signal);
        generationResult = { text: text || '', streamReasoning: null, resultReasoning: null };
    }
    throwIfAborted(signal);

    const durationMs = Date.now() - startedAt;
    if (generationResult) {
        generationResult.hiddenReasoning = createHiddenReasoningCandidate(durationMs, context);
    }

    // Report token usage to Token Usage Tracker
    try {
        const tracker = window['TokenUsageTracker'];
        if (tracker) {
            let inputText;
            if (prebuiltMessages) {
                inputText = (systemPrompt || '') + '\n' + prebuiltMessages.map(m => m.content).join('\n');
            } else {
                inputText = (systemPrompt || '') + '\n' + (prompt || '');
            }
            const inputTokens = await tracker.countTokens(inputText);
            const outputTokens = await tracker.countTokens(generationResult.text || '');

            let reasoningTokens = 0;
            const reasoningText = generationResult.streamReasoning?.text || '';
            if (reasoningText) {
                reasoningTokens = await tracker.countTokens(reasoningText);
            }

            const modelId = tracker.getCurrentModelId();
            const sourceId = tracker.getCurrentSourceId();
            const chatId = SillyTavern.getContext().getCurrentChatId?.() || null;
            tracker.recordUsage(inputTokens, outputTokens, chatId, modelId, sourceId, reasoningTokens);
        }
    } catch (e) {
        console.warn('[ScratchPad] Token usage reporting failed:', e);
    }

    return generationResult;
}

/**
 * Compatibility generation using SillyTavern's generateRaw helper.
 * This keeps Scratch Pad in control of the context payload while still routing
 * through SillyTavern's API abstraction for providers that dislike the direct
 * request path.
 *
 * Returns the same shape as callGeneration() for downstream compatibility.
 * @param {Object} options
 * @param {string} [options.systemPrompt] System prompt
 * @param {string} [options.prompt] User prompt (concatenated format)
 * @param {Array} [options.messages] Pre-built messages array (multi-message format)
 * @returns {Promise<{text: string, streamReasoning: null, resultReasoning: null}>}
 */
async function callStandardGeneration({ systemPrompt = '', prompt = '', messages: prebuiltMessages = null, contextSize = null, signal }) {
    const context = SillyTavern.getContext();
    const startedAt = Date.now();

    function buildMessages() {
        const substitute = context.substituteParams || ((text) => text);
        const msgs = [];
        if (systemPrompt) {
            msgs.push({ role: 'system', content: substitute(systemPrompt) });
        }
        for (const msg of prebuiltMessages || []) {
            msgs.push({ role: msg.role, content: substitute(msg.content) });
        }
        return msgs;
    }

    try {
        let text;
        if (prebuiltMessages) {
            text = await awaitWithSignal(() => generateRawWithContextSize(context, { prompt: buildMessages() }, contextSize), signal);
        } else {
            text = await awaitWithSignal(() => generateRawWithContextSize(context, { systemPrompt, prompt }, contextSize), signal);
        }

        // Report token usage (approximate, mirrors the custom generation path)
        try {
            const tracker = window['TokenUsageTracker'];
            if (tracker) {
                const inputText = prebuiltMessages
                    ? (systemPrompt || '') + '\n' + prebuiltMessages.map(m => m.content).join('\n')
                    : (systemPrompt || '') + '\n' + (prompt || '');
                const inputTokens = await tracker.countTokens(inputText);
                const outputTokens = await tracker.countTokens(text || '');
                const modelId = tracker.getCurrentModelId();
                const sourceId = tracker.getCurrentSourceId();
                const chatId = SillyTavern.getContext().getCurrentChatId?.() || null;
                tracker.recordUsage(inputTokens, outputTokens, chatId, modelId, sourceId, 0);
            }
        } catch (e) {
            console.warn('[ScratchPad] Token usage reporting failed:', e);
        }

        return {
            text: text || '',
            streamReasoning: null,
            resultReasoning: null,
            hiddenReasoning: createHiddenReasoningCandidate(Date.now() - startedAt, context),
        };
    } catch (err) {
        if (err.name === 'AbortError' || /abort|cancel/i.test(err.message)) {
            throw err;
        }
        throw err;
    }
}

/**
 * Own a request's cancellation from the moment it is sent, so Cancel also works
 * while the chat is saving and the prompt is being built.
 * @param {Function} run Receives the request; its result is returned
 * @returns {Promise<Object>} The result, or a cancelled result if run was stopped
 */
async function withCancellableRequest(run) {
    const request = { controller: new AbortController() };
    // If another request is running, this one fails when it reaches the provider
    activeRequest ??= request;
    try {
        return await run(request);
    } catch (error) {
        if (request.controller.signal.aborted) return { success: false, cancelled: true };
        throw error;
    } finally {
        releaseRequest(request);
    }
}

function releaseRequest(request) {
    if (activeRequest === request) activeRequest = null;
}

async function runGenerationForThread({ threadId, promptData, onStream = null, useStandardGeneration = false, profileResolution = null, generationInfo = null, request = { controller: new AbortController() } }) {
    if (activeRequest && activeRequest !== request) throw new Error('A Scratch Pad request is already running.');
    activeRequest = request;
    const { signal } = request.controller;

    try {
        const resolution = profileResolution || getEffectiveProfileResolutionForThread(threadId);
        const resolvedGenerationInfo = normalizeGenerationInfo(generationInfo) || getGenerationInfoForResolution(resolution);
        warnProfileFallback(resolution);

        // A transport that is slow to stop must not keep streaming after Cancel
        const onToken = onStream ? (partialText) => { if (!signal.aborted) onStream(partialText, false); } : undefined;
        const send = () => {
            if (resolution.profileId) {
                return callConnectionProfileGeneration({
                    profileId: resolution.profileId,
                    systemPrompt: promptData.systemPrompt,
                    prompt: promptData.prompt,
                    messages: promptData.messages,
                    onToken,
                    debug: promptData.debug === true,
                    contextSize: promptData.contextSize,
                    signal,
                });
            }
            if (useStandardGeneration && !promptData.debug) {
                return callStandardGeneration({ ...promptData, signal });
            }
            return callGeneration({
                systemPrompt: promptData.systemPrompt,
                prompt: promptData.prompt,
                messages: promptData.messages,
                onToken,
                debug: promptData.debug === true,
                contextSize: promptData.contextSize,
                signal,
            });
        };
        const result = await awaitWithSignal(send, signal);

        throwIfAborted(signal);
        if (onStream) onStream(result.text, true);
        result.generationInfo = resolvedGenerationInfo;
        return result;
    } catch (error) {
        throwIfAborted(signal);
        throw error;
    } finally {
        // The reply is settled: Cancel must not discard it while it is saved
        releaseRequest(request);
    }
}

/**
 * Extract swipe context (user question + sliced thread) from a thread/message pair.
 * Used by both buildPromptForSwipe (custom generation) and standard generation swipe path.
 * @param {string} threadId Thread ID
 * @param {string} messageId Target assistant message ID
 * @returns {Object|null} { userQuestion, contextThread } or null
 */
function getSwipeContext(threadId, messageId) {
    const thread = getThread(threadId);
    if (!thread) return null;

    const messageIndex = thread.messages.findIndex(m => m.id === messageId);
    if (messageIndex === -1) return null;

    // Find the preceding user message
    let userQuestion = '';
    for (let i = messageIndex - 1; i >= 0; i--) {
        if (thread.messages[i].role === 'user') {
            userQuestion = thread.messages[i].content;
            break;
        }
    }
    if (!userQuestion) return null;

    // Create context thread sliced to before the target, without the triggering user msg
    const contextThread = { ...thread, messages: thread.messages.slice(0, messageIndex) };
    // Alternate replies compare against the selected reply they replace. Its
    // own snapshot follows the selected Scratch Pad swipe, including after reload.
    contextThread.contextComparisonMessage = thread.messages[messageIndex];
    let userIdx = -1;
    for (let i = contextThread.messages.length - 1; i >= 0; i--) {
        if (contextThread.messages[i].role === 'user') { userIdx = i; break; }
    }
    if (userIdx !== -1) {
        contextThread.messages = [
            ...contextThread.messages.slice(0, userIdx),
            ...contextThread.messages.slice(userIdx + 1)
        ];
    }

    return { userQuestion, contextThread };
}

function excludeMessagesFromThread(thread, messageIds) {
    const excluded = new Set(messageIds.filter(Boolean));
    return {
        ...thread,
        messages: (thread?.messages || []).filter(message => !excluded.has(message.id)),
    };
}

const RECALL_NOTE = 'Other messages from this roleplay that may relate to the question. They are not consecutive; use the message numbers to place them. Entries marked as a summary are condensed.';

export const GENERAL_ASK_SYSTEM_PROMPT = 'You are a helpful general-purpose AI assistant. Answer the user directly and do not rely on any prior chat context.';

// Only newly completed replies trigger speech. Keeping this out of rendering
// avoids replaying saved messages when opening a thread or changing swipes.
function speakGeneratedResponse(text, originatingScope, options = {}) {
    if (options.autoTts === false) return;
    if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return;
    void autoSpeakText(text);
}

/** Drop a cancelled reply now and save later: a save rewrites the whole chat file. */
function discardCancelledReply(threadId, messageId) {
    const messages = getThread(threadId)?.messages;
    const index = messages?.findIndex(message => message.id === messageId) ?? -1;
    if (index === -1) return;
    messages.splice(index, 1);
    saveMetadataInBackground();
}

async function generateNoContextResponse(userPrompt, threadId, onStream = null, systemPrompt = '', options = {}) {
    return await withCancellableRequest(request =>
        requestNoContextResponse(userPrompt, threadId, onStream, systemPrompt, options, request));
}

async function requestNoContextResponse(userPrompt, threadId, onStream, systemPrompt, options, request) {
    const context = SillyTavern.getContext();
    const originatingScope = chatScope(context);

    const thread = getThread(threadId);
    if (!thread) {
        return { success: false, error: 'Thread not found' };
    }

    // Capture chat index at question time for branch filtering
    const chatIndexAtQuestion = context.chat ? context.chat.length : null;

    const userMessage = addMessage(threadId, 'user', userPrompt, 'complete', chatIndexAtQuestion);
    if (!userMessage) {
        return { success: false, error: 'Failed to add user message' };
    }
    userMessage.noContext = true;

    const assistantMessage = addMessage(threadId, 'assistant', '', 'pending', chatIndexAtQuestion);
    if (!assistantMessage) {
        return { success: false, error: 'Failed to add assistant message' };
    }
    assistantMessage.noContext = true;
    assistantMessage.gen_started = new Date().toISOString();
    assistantMessage.gen_finished = null;
    const profileResolution = getEffectiveProfileResolutionForThread(threadId);
    const generationInfo = getGenerationInfoForResolution(profileResolution);
    assistantMessage.extra = generationInfoToExtra(generationInfo);

    pendingGenerationMessageIds.add(assistantMessage.id);
    let genFinished = null;
    try {
        await awaitWithSignal(saveMetadata, request.controller.signal);
        const globalSettings = getSettings();
        const result = await runGenerationForThread({
            threadId,
            promptData: { systemPrompt, prompt: userPrompt },
            onStream,
            useStandardGeneration: globalSettings.useStandardGeneration,
            profileResolution,
            generationInfo,
            request,
        });
        const resultGenerationInfo = result.generationInfo || generationInfo;

        genFinished = new Date().toISOString();
        const responseText = result.text || '';
        const reasoningPayload = buildReasoningPayload(responseText, result.streamReasoning, result.resultReasoning, result.hiddenReasoning);
        const combinedThinking = reasoningPayload.thinking;
        const reasoningMeta = reasoningPayload.reasoningMeta;
        const responseWithoutThinking = reasoningPayload.cleanedResponse;


        updateMessage(threadId, assistantMessage.id, {
            content: responseWithoutThinking,
            thinking: combinedThinking,
            reasoningMeta,
            noContext: true,
            gen_started: assistantMessage.gen_started,
            gen_finished: genFinished,
            extra: generationInfoToExtra(resultGenerationInfo),
            status: 'complete'
        });

        if (thread.messages.length <= 2) {
            updateThread(threadId, { name: generateFallbackTitle(userPrompt), titled: true });
        }

        await saveMetadata();

        speakGeneratedResponse(responseWithoutThinking, originatingScope, options);
        return { success: true, response: responseWithoutThinking, thinking: combinedThinking, reasoningMeta, gen_started: assistantMessage.gen_started, gen_finished: genFinished, generationInfo: resultGenerationInfo };

    } catch (error) {
        genFinished = genFinished || new Date().toISOString();
        // Check if this was a cancellation
        if (isAbortError(error)) {
            discardCancelledReply(threadId, assistantMessage.id);
            return { success: false, cancelled: true };
        }

        console.error('[ScratchPad] Generation error:', error);

        updateMessage(threadId, assistantMessage.id, {
            content: '',
            noContext: true,
            gen_started: assistantMessage.gen_started,
            gen_finished: genFinished,
            extra: generationInfoToExtra(generationInfo),
            status: 'failed',
            error: error.message
        });

        await saveMetadata();

        return { success: false, error: error.message };
    } finally {
        pendingGenerationMessageIds.delete(assistantMessage.id);
    }
}

export async function generateRawPromptResponse(userPrompt, threadId, onStream = null, options = {}) {
    return generateNoContextResponse(userPrompt, threadId, onStream, '', options);
}

export async function generateGeneralAskResponse(userPrompt, threadId, onStream = null, options = {}) {
    return generateNoContextResponse(userPrompt, threadId, onStream, GENERAL_ASK_SYSTEM_PROMPT, options);
}

async function buildDebugPrompt(userQuestion, thread, isFirstMessage, profileId) {
    const context = SillyTavern.getContext();
    const resolution = getEffectiveProfileResolution(thread.contextSettings);
    const profile = getConnectionProfile(profileId, context);
    const api = getConnectionProfileApiMap(profile, context)?.selected;
    const preset = profile?.preset ? context.getPresetManager?.(api)?.getCompletionPresetByName?.(profile.preset) : null;
    const snapshot = buildDebugSnapshot(context, { profile, preset, resolution, runtime: await readDebugRuntime() });
    const tokenBudget = getPromptTokenBudget(context, profileId);
    const history = buildThreadMessages(thread.messages);
    const initialCount = history.length;
    const systemPrompt = DEBUG_SYSTEM_PROMPT + (isFirstMessage
        ? '\nBegin with a brief troubleshooting title on its own line: **Title: [3-6 words]**'
        : '');
    // Keep literal macros as reference text, even on ST's raw text backend path.
    // A zero-width separator prevents subsequent macro expansion or execution.
    const literal = value => String(value).replace(/\{\{/g, '{\u200b{');
    const reference = `--- CURRENT CONFIGURATION SNAPSHOT (REFERENCE DATA) ---\n${JSON.stringify(snapshot, null, 2)}`;
    const assemble = () => ({
        debug: true, systemPrompt,
        messages: [
            ...history,
            { role: 'user', content: `${reference}\n\n--- TROUBLESHOOTING QUESTION ---\n${userQuestion}` },
        ].map(message => ({ ...message, content: literal(message.content) })),
    });
    let data = assemble();
    let tokens = await countPromptTokens(promptDataToTokenText(data));
    while (tokenBudget && tokens > tokenBudget && history.length) {
        history.shift();
        if (history[0]?.role === 'assistant') history.shift();
        data = assemble();
        tokens = await countPromptTokens(promptDataToTokenText(data));
    }
    if (tokenBudget && tokens > tokenBudget) throw new Error('The configuration snapshot and question exceed the available prompt budget. Increase the context window or shorten the question.');
    data.stats = { promptTokens: tokens, tokenBudget, chatMessages: 0, chatMessagesTrimmed: 0, threadMessagesTrimmed: initialCount - history.length };
    return data;
}

/**
 * Build the complete prompt for scratch pad generation
 * @param {string} userQuestion User's question
 * @param {Object} thread Thread object
 * @param {boolean} isFirstMessage Whether this is the first message in the thread
 * @param {string|null} [profileId] Optional Connection Manager profile ID for budget resolution
 * @returns {Promise<Object>} { systemPrompt, prompt } or { systemPrompt, messages } when multi-message mode
 */
async function buildPrompt(userQuestion, thread, isFirstMessage = false, profileId = null) {
    thread = filterThreadForCurrentBranch(thread);
    // Fixed thread purpose takes precedence over every story-context toggle.
    if (isDebugThread(thread)) return buildDebugPrompt(userQuestion, thread, isFirstMessage, profileId);
    const context = SillyTavern.getContext();
    const { chat } = context;
    const globalSettings = getSettings();

    // Use thread's context settings, falling back to defaults for missing values
    const contextSettings = thread?.contextSettings
        ? { ...DEFAULT_CONTEXT_SETTINGS, ...thread.contextSettings }
        : DEFAULT_CONTEXT_SETTINGS;

    // Merge: thread settings for context options, global for oocSystemPrompt and chatHistoryLimit
    const settings = {
        ...contextSettings,
        oocSystemPrompt: globalSettings.oocSystemPrompt,
        // A thread with its own context size fills that instead
        chatHistoryLimit: contextSettings.contextSizeOverride ? 0 : globalSettings.chatHistoryLimit
    };

    // OOC system instruction
    let systemPrompt = settings.oocSystemPrompt;
    systemPrompt += `\n\n${CONTEXT_REFERENCE_INSTRUCTION}`;

    // Add title instruction only for first message
    if (isFirstMessage) {
        systemPrompt += '\n\nAt the very beginning of your first response in this new conversation, provide a brief title (3-6 words) for this discussion on its own line, formatted as: **Title: [Your Title Here]**\n\nThen provide your response.';
    }

    const processRegexText = settings.characterCardOnly
        ? text => text
        : await createPromptRegexProcessor(chat, context.ToolManager?.isToolCallingSupported?.() || false);
    const capture = captureChatContext(context);
    const resolvedText = new Map();
    const resolveText = text => {
        const value = String(text ?? '');
        if (!resolvedText.has(value)) resolvedText.set(value, context.substituteParams?.(value) ?? value);
        const resolved = resolvedText.get(value);
        if (resolved.includes('{{')) capture.ambiguousText = true;
        return resolved;
    };
    const processChatText = (text, message) => resolveText(processRegexText(text, message));
    const previous = previousContext(thread, context);
    const requiredIndices = settings.characterCardOnly ? [] : getSwipeMessageIndices(chat, settings.swipeContextMode).filter(index => index >= 0);
    const selectedSources = settings.characterCardOnly ? [] : selectChatHistory(chat, settings);
    const selectedNumbers = new Set(selectedSources.map(message => chat.indexOf(message)));
    requiredIndices.forEach(index => selectedNumbers.add(index));
    const getMessageText = createPromptTextResolver(requiredIndices);
    const prepareMessage = async number => {
        const message = chat[number];
        const processed = { ...message, name: message.name ? resolveText(message.name) : message.name, mes: processChatText(getMessageText(message, number), message), scratchPadMessageNumber: number, scratchPadRequired: requiredIndices.includes(number) };
        processed.scratchPadContextEntry = { id: capture.identities[number], number, hash: await fingerprintChatMessage(processed, getUserName(context)) };
        return processed;
    };
    const selectedChat = await Promise.all([...selectedNumbers].sort((a, b) => a - b).map(prepareMessage));
    const scratchpadMessages = (!settings.characterCardOnly && thread && thread.messages && thread.messages.length > 0)
        ? thread.messages.filter(isCompleteThreadMessage).slice()
        : [];
    const initialChatCount = selectedChat.length;
    const initialThreadCount = scratchpadMessages.length;
    // Keep requested alternatives intact even when older history is trimmed.
    const swipeContext = settings.characterCardOnly ? '' : buildSwipeContext(chat, settings.swipeContextMode, processChatText, { selectedInHistory: true, getSelectedText: getMessageText });
    const userName = getUserName(context);
    const tokenBudget = getPromptTokenBudget(context, profileId, settings.contextSizeOverride);

    // Context that doesn't shrink when the prompt is trimmed to fit
    const stSystemPrompt = settings.includeSystemPrompt ? await getStSystemPrompt(context) : '';
    const characterCards = (settings.includeCharacterCard || settings.characterCardOnly)
        ? buildCharacterCardsContext(context)
        : '';
    const personaContext = settings.includePersona ? buildPersonaContext(context) : '';
    const authorsNote = settings.includeAuthorsNote ? getAuthorsNote() : '';
    const summaryContext = (settings.includeSummary && !settings.characterCardOnly) ? getLatestSummary(chat) : '';
    const recallQuery = settings.includeVectorRecall && !settings.characterCardOnly
        ? buildRecallQuery(context.substituteParams?.(userQuestion) ?? userQuestion, scratchpadMessages)
        : '';
    const recall = { messages: 0, loreEntries: 0, error: null };
    const noteRecallError = error => {
        console.warn('[ScratchPad] Vector recall failed:', error);
        recall.error = error?.message || String(error);
    };
    let worldInfoContext = '';
    if (settings.includeWorldInfo) {
        if (recallQuery && typeof context.getWorldInfoPrompt === 'function') {
            try {
                recall.loreEntries = await activateRelatedLore(context, recallQuery);
            } catch (e) {
                noteRecallError(e);
            }
        }
        try {
            worldInfoContext = await buildWorldInfoContext(context, selectedChat, userQuestion, tokenBudget);
        } catch (e) {
            console.warn('[ScratchPad] Could not scan World Info:', e);
        }
    }

    // Main-chat messages the model reads in this request, for change tracking.
    // A recalled summary doesn't count: the message itself wasn't sent.
    const getContextEntries = (chatMessages, recalledMessages) => [...chatMessages, ...recalledMessages.filter(message => !message.scratchPadSummary)]
        .map(message => message.scratchPadContextEntry);

    function buildPromptData(chatMessages, previousScratchpadMessages, recalledMessages) {
        const changeNotice = contextChangeNotice(capture, getContextEntries(chatMessages, recalledMessages), previous);
        const recalledContext = recalledMessages.length ? `${RECALL_NOTE}\n\n${formatChatHistory(recalledMessages, userName)}` : '';
        // Multi-message format: return structured messages array
        if (globalSettings.useMultiMessageFormat) {
            const messages = [];

            if (stSystemPrompt) {
                messages.push({ role: 'system', content: stSystemPrompt });
            }
            if (characterCards) {
                messages.push({ role: 'system', content: characterCards });
            }
            if (personaContext) {
                messages.push({ role: 'system', content: `User persona:\n\n${personaContext}` });
            }
            if (worldInfoContext) {
                messages.push({ role: 'system', content: `World Info:\n\n${worldInfoContext}` });
            }

            appendAuthorsNoteToMessages(messages, settings.includeAuthorsNote, authorsNote);

            if (summaryContext) {
                messages.push({ role: 'system', content: `Story summary:\n\n${summaryContext}` });
            }

            if (recalledContext) {
                messages.push({ role: 'system', content: `Recalled roleplay messages:\n\n${recalledContext}` });
            }

            if (chatMessages.length > 0) {
                const chatHistory = formatChatHistory(chatMessages, userName);
                if (chatHistory) {
                    messages.push({ role: 'system', content: `--- ROLEPLAY CHAT HISTORY ---\n\n${chatHistory}` });
                }
            }

            if (swipeContext) {
                messages.push({ role: 'system', content: swipeContext });
            }

            // Thread history as alternating user/assistant messages
            if (previousScratchpadMessages.length > 0) {
                const threadMessages = buildThreadMessages(previousScratchpadMessages);
                messages.push(...threadMessages);
            }

            // Current user question
            messages.push({ role: 'user', content: `${changeNotice}\n\n${QUESTION_HEADING}\n\n${userQuestion}` });

            return { systemPrompt, messages };
        }

        // Default: concatenated single-prompt format
        const parts = [];
        const addSection = (label, content) => {
            if (!content) return;
            parts.push(`--- ${label} ---`);
            parts.push(content);
        };

        addSection('SYSTEM PROMPT', stSystemPrompt);
        addSection('CHARACTER INFORMATION', characterCards);
        addSection('USER PERSONA', personaContext);
        addSection('WORLD INFO', worldInfoContext);
        appendAuthorsNoteToPromptParts(parts, settings.includeAuthorsNote, authorsNote);
        addSection('STORY SUMMARY', summaryContext);
        addSection('RECALLED ROLEPLAY MESSAGES', recalledContext);
        addSection('ROLEPLAY CHAT HISTORY', formatChatHistory(chatMessages, userName));

        if (swipeContext) {
            parts.push(swipeContext);
        }

        // Thread history (for continuity)
        addSection('PREVIOUS SCRATCH PAD DISCUSSION', formatThreadHistory(previousScratchpadMessages));

        // User question
        parts.push(changeNotice);
        parts.push(QUESTION_HEADING);
        parts.push(userQuestion);

        return {
            systemPrompt: systemPrompt,
            prompt: parts.join('\n\n')
        };
    }

    // Assemble the prompt after cutting some items: the oldest history first,
    // then, once no history is left to cut, the least relevant recalled messages.
    let relatedMessages = [];
    let recallLimit = 0;
    const historyCuts = scratchpadMessages.length + selectedChat.filter(message => !message.scratchPadRequired).length;
    const assemble = async cuts => {
        const chatMessages = selectedChat.slice();
        const threadMessages = scratchpadMessages.slice();
        for (let i = 0; i < cuts && removeOldestVariableContext(chatMessages, threadMessages); i++);

        const sent = new Set(chatMessages.map(message => message.scratchPadMessageNumber));
        const recalledMessages = relatedMessages
            .filter(related => !related.numbers.some(number => sent.has(number)))
            .slice(0, Math.max(0, recallLimit - Math.max(0, cuts - historyCuts)))
            .map(related => related.message)
            .sort((a, b) => a.scratchPadMessageNumber - b.scratchPadMessageNumber);
        const promptData = buildPromptData(chatMessages, threadMessages, recalledMessages);
        const tokenCount = await countPromptTokens(promptDataToTokenText(promptData));
        return { promptData, tokenCount, chatMessages, threadMessages, recalledMessages, fits: !tokenBudget || tokenCount <= tokenBudget };
    };

    let result = await assemble(0);

    // Recall can only add something when part of the chat is missing
    const visibleCount = (settings.includeHiddenMessages ? (chat || []).filter(Boolean) : filterHiddenMessages(chat)).length;
    if (recallQuery && (selectedChat.length < visibleCount || !result.fits)) {
        try {
            recallLimit = getRecallLimit(context);
            relatedMessages = await prepareRelatedMessages(
                await findRelatedMessages(context, recallQuery, { excludedCount: selectedChat.length, includeHidden: settings.includeHiddenMessages }));
            if (relatedMessages.length) result = await assemble(0);
        } catch (e) {
            relatedMessages = [];
            noteRecallError(e);
        }
    }

    if (!result.fits) {
        // Token counts are slow on long chats, so search for the smallest cut
        // that fits instead of recounting after every dropped message.
        let tooFew = 0;
        let enough = historyCuts + recallLimit;
        result = await assemble(enough);
        while (result.fits && enough - tooFew > 1) {
            const middle = Math.floor((tooFew + enough) / 2);
            const attempt = await assemble(middle);
            if (attempt.fits) {
                result = attempt;
                enough = middle;
            } else {
                tooFew = middle;
            }
        }

        if (!result.fits && swipeContext) {
            throw new Error('The requested swipe context exceeds the available prompt budget. Choose one message role, reduce other context, or use a larger context window.');
        }

        const removedContextItems = (initialChatCount - result.chatMessages.length) + (initialThreadCount - result.threadMessages.length);
        if (!result.fits) {
            console.warn(`[ScratchPad] Fixed prompt context exceeds the configured token budget (${result.tokenCount}/${tokenBudget}).`);
        } else if (removedContextItems > 0) {
            console.info(`[ScratchPad] Trimmed ${removedContextItems} context item(s) to fit ${result.tokenCount}/${tokenBudget} prompt tokens.`);
        }
    }

    /** Resolve matches to the text to send, up to the most that could be needed. */
    async function prepareRelatedMessages(matches) {
        const prepared = [];
        let missing = 0;
        for (const { numbers, summary } of matches) {
            if (missing >= recallLimit) break;
            // Matches already in the prompt matter only if they get trimmed
            const isSent = numbers.some(number => selectedNumbers.has(number));
            const message = await prepareMessage(numbers[0]);
            if (summary) {
                message.mes = processChatText(summary, chat[numbers[0]]);
                message.name = `${message.name || (message.is_user ? userName : 'Character')} | summary`;
                message.scratchPadSummary = true;
            }
            if (!message.mes?.trim()) continue;
            prepared.push({ numbers, message });
            if (!isSent) missing++;
        }
        return prepared;
    }

    const { promptData } = result;
    recall.messages = result.recalledMessages.length;
    promptData.stats = {
        promptTokens: result.tokenCount,
        tokenBudget: tokenBudget || null,
        chatMessages: result.chatMessages.length,
        chatMessagesTrimmed: initialChatCount - result.chatMessages.length,
        threadMessagesTrimmed: initialThreadCount - result.threadMessages.length,
        ...(recallQuery ? { recall } : {}),
    };
    promptData.contextSize = settings.contextSizeOverride || null;
    promptData.contextTracking = await prepareContextSnapshot(capture, getContextEntries(result.chatMessages, result.recalledMessages));

    return promptData;
}

/**
 * Build the prompt the next question in a thread would send, without sending it
 * @param {string|null} threadId Thread ID, or null for the New Thread view
 * @param {string} question Question to preview with
 * @param {Object|null} [contextSettings] Context settings for a thread that doesn't exist yet
 * @returns {Promise<{messages: Array<{role: string, content: string}>, stats: Object}>}
 */
export async function buildPromptPreview(threadId, question, contextSettings = null) {
    const thread = threadId ? getThread(threadId) : null;
    const promptThread = thread
        ? { ...thread, messages: thread.messages.filter(isCompleteThreadMessage) }
        : { messages: [], contextSettings: contextSettings || null };
    const resolution = thread
        ? getEffectiveProfileResolutionForThread(threadId)
        : getEffectiveProfileResolution({ ...DEFAULT_CONTEXT_SETTINGS, ...(contextSettings || {}) });

    const promptData = await buildPrompt(question, promptThread, !thread?.titled, resolution.profileId);
    return {
        messages: buildMessagesForGeneration(promptData),
        stats: promptData.stats,
    };
}

// The request Cancel applies to, from send until its reply arrives or fails
let activeRequest = null;
// Cover the entire request, including metadata saves and async prompt building.
// Saved pending messages without an owner in this page cannot finish themselves.
const pendingGenerationMessageIds = new Set();

/**
 * Recover saved replies whose requests were lost on refresh or navigation.
 * Live requests survive switching views/chats and must keep their pending state.
 * @returns {number} Number of recovered messages (caller persists the changes)
 */
export function recoverInterruptedGenerations() {
    let recovered = 0;
    for (const thread of getThreads()) {
        for (const message of thread.messages) {
            if (message.role !== 'assistant' || message.status !== 'pending'
                || pendingGenerationMessageIds.has(message.id)) continue;

            // A new swipe is saved empty before requesting it. Restore an older
            // response when possible, preserving its reasoning and model data.
            if (Array.isArray(message.swipes) && message.swipes.length > 1) {
                ensureSwipeFields(message);
                const interruptedIndex = message.swipeId;
                const previousIndex = message.swipes.findLastIndex((text, index) =>
                    index !== interruptedIndex && typeof text === 'string' && text.trim()
                );
                if (previousIndex !== -1 && !message.swipes[interruptedIndex]?.trim()
                    && !message.swipeThinking[interruptedIndex]) {
                    deleteSwipe(thread.id, message.id, interruptedIndex);
                    setActiveSwipe(thread.id, message.id, previousIndex > interruptedIndex ? previousIndex - 1 : previousIndex);
                    message.status = 'complete';
                    delete message.error;
                    recovered++;
                    continue;
                }
            }

            message.status = 'failed';
            message.error = 'Generation interrupted by a page refresh or navigation. Retry to generate a new response.';
            recovered++;
        }
    }
    return recovered;
}

/**
 * Cancel any active generation
 * @returns {boolean} True if there was an active generation to cancel
 */
export function cancelGeneration() {
    if (!activeRequest) return false;
    activeRequest.controller.abort();
    return true;
}

/**
 * Check if generation is currently active
 * @returns {boolean} True if generation is active
 */
export function isGenerationActive() {
    return activeRequest !== null;
}

async function generateAssistantForUserMessage(threadId, userMessage, isFirstMessage, onStream, options, request) {
    const { signal } = request.controller;
    const originatingScope = chatScope(SillyTavern.getContext());
    const chatIndexAtQuestion = userMessage.chatMessageIndex ?? (SillyTavern.getContext().chat ? SillyTavern.getContext().chat.length : null);

    const assistantMessage = addMessage(threadId, 'assistant', '', 'pending', chatIndexAtQuestion);
    if (!assistantMessage) {
        return { success: false, error: 'Failed to add assistant message' };
    }
    if (userMessage.noContext) {
        assistantMessage.noContext = true;
    }
    assistantMessage.gen_started = new Date().toISOString();
    assistantMessage.gen_finished = null;
    const profileResolution = getEffectiveProfileResolutionForThread(threadId);
    const generationInfo = getGenerationInfoForResolution(profileResolution);
    assistantMessage.extra = generationInfoToExtra(generationInfo);

    pendingGenerationMessageIds.add(assistantMessage.id);
    let genFinished = null;
    try {
        await awaitWithSignal(saveMetadata, signal);
        if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return { success: false, error: 'Chat changed before generation started.' };
        const currentThread = getThread(threadId);  // Re-fetch to get latest messages
        if (!currentThread) {
            return { success: false, error: 'Thread not found' };
        }
        const promptThread = excludeMessagesFromThread(currentThread, [userMessage.id, assistantMessage.id]);
        const globalSettings = getSettings();
        const promptData = await awaitWithSignal(
            () => buildPrompt(userMessage.content, promptThread, isFirstMessage, profileResolution.profileId), signal);
        if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return { success: false, error: 'Chat changed before generation started.' };
        const result = await runGenerationForThread({
            threadId,
            promptData,
            onStream,
            useStandardGeneration: globalSettings.useStandardGeneration,
            profileResolution,
            generationInfo,
            request,
        });
        const resultGenerationInfo = result.generationInfo || generationInfo;

        if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return { success: false, error: 'Chat changed during generation; context comparison was not updated.' };

        genFinished = new Date().toISOString();
        const responseText = result.text || '';
        const reasoningPayload = buildReasoningPayload(responseText, result.streamReasoning, result.resultReasoning, result.hiddenReasoning);
        const combinedThinking = reasoningPayload.thinking;
        const reasoningMeta = reasoningPayload.reasoningMeta;
        const responseWithoutThinking = reasoningPayload.cleanedResponse;

        // Always strip titles from responses; only update thread name on first message
        const { title, cleanedResponse } = parseThreadTitle(responseWithoutThinking);
        let finalResponse = cleanedResponse;
        if (isFirstMessage) {
            if (title) {
                updateThread(threadId, { name: title, titled: true });
            } else {
                updateThread(threadId, { name: generateFallbackTitle(userMessage.content), titled: true });
            }
        }


        // Update assistant message with content and thinking
        updateMessage(threadId, assistantMessage.id, {
            content: finalResponse,
            thinking: combinedThinking,
            reasoningMeta,
            gen_started: assistantMessage.gen_started,
            gen_finished: genFinished,
            extra: finalResponse.trim() ? recordSuccessfulContext(promptData.contextTracking, generationInfoToExtra(resultGenerationInfo, promptData.stats))
                : { ...generationInfoToExtra(resultGenerationInfo, promptData.stats), contextComparisonSkipped: true },
            status: 'complete'
        });

        await saveMetadata();

        speakGeneratedResponse(finalResponse, originatingScope, options);
        return { success: true, response: finalResponse, thinking: combinedThinking, reasoningMeta, gen_started: assistantMessage.gen_started, gen_finished: genFinished, generationInfo: resultGenerationInfo };

    } catch (error) {
        genFinished = genFinished || new Date().toISOString();
        if (isAbortError(error)) {
            discardCancelledReply(threadId, assistantMessage.id);
            return { success: false, cancelled: true };
        }

        console.error('[ScratchPad] Generation error:', error);

        // Mark message as failed
        updateMessage(threadId, assistantMessage.id, {
            content: '',
            gen_started: assistantMessage.gen_started,
            gen_finished: genFinished,
            extra: generationInfoToExtra(generationInfo),
            status: 'failed',
            error: error.message
        });

        await saveMetadata();

        return { success: false, error: error.message };
    } finally {
        pendingGenerationMessageIds.delete(assistantMessage.id);
    }
}

/**
 * Generate a scratch pad response
 * @param {string} userQuestion User's question
 * @param {string} threadId Thread ID
 * @param {Function} onStream Callback for streaming updates
 * @param {{autoTts?: boolean}} options Set autoTts to false for quiet script requests
 * @returns {Promise<Object>} { success, response, thinking, reasoningMeta, error }
 */
export async function generateScratchPadResponse(userQuestion, threadId, onStream = null, options = {}) {
    return await withCancellableRequest(request =>
        requestScratchPadResponse(userQuestion, threadId, onStream, options, request));
}

async function requestScratchPadResponse(userQuestion, threadId, onStream, options, request) {
    const context = SillyTavern.getContext();

    const thread = getThread(threadId);
    if (!thread) {
        return { success: false, error: 'Thread not found' };
    }

    // Capture chat index at question time for branch filtering
    const chatIndexAtQuestion = context.chat ? context.chat.length : null;

    // Add user message
    const userMessage = addMessage(threadId, 'user', userQuestion, 'complete', chatIndexAtQuestion);
    if (!userMessage) {
        return { success: false, error: 'Failed to add user message' };
    }

    return await generateAssistantForUserMessage(threadId, userMessage, !thread.titled, onStream, options, request);
}

/**
 * Edit a user message, discard later thread context, and regenerate the next response.
 * @param {string} threadId Thread ID
 * @param {string} messageId User message ID
 * @param {string} newContent Edited user message content
 * @param {Function} onStream Callback for streaming updates
 * @returns {Promise<Object>} { success, response, thinking, reasoningMeta, error }
 */
export async function editUserMessageAndRegenerate(threadId, messageId, newContent, onStream = null) {
    const thread = getThread(threadId);
    if (!thread) {
        return { success: false, error: 'Thread not found' };
    }

    const messageIndex = thread.messages.findIndex(m => m.id === messageId);
    if (messageIndex === -1) {
        return { success: false, error: 'Message not found' };
    }

    const userMessage = thread.messages[messageIndex];
    if (userMessage.role !== 'user') {
        return { success: false, error: 'Only user messages can be edited' };
    }

    const editedContent = String(newContent || '').trim();
    if (!editedContent) {
        return { success: false, error: 'Message cannot be empty' };
    }

    const editedAt = getTimestamp();
    userMessage.content = editedContent;
    userMessage.editedAt = editedAt;
    userMessage.status = 'complete';
    thread.messages.splice(messageIndex + 1);
    thread.updatedAt = editedAt;

    return await withCancellableRequest(request => generateAssistantForUserMessage(
        threadId, userMessage, !thread.titled && messageIndex === 0, onStream, {}, request));
}

/**
 * Build prompt for a swipe regeneration
 * Slices thread messages to before the target message so all swipes see the same context
 * @param {string} threadId Thread ID
 * @param {string} messageId Target assistant message ID
 * @param {string|null} [profileId] Optional Connection Manager profile ID for budget resolution
 * @returns {Promise<Object|null>} { systemPrompt, prompt, userQuestion } or { systemPrompt, messages, userQuestion } or null
 */
async function buildPromptForSwipe(threadId, messageId, profileId = null) {
    const swipeCtx = getSwipeContext(threadId, messageId);
    if (!swipeCtx) return null;
    const promptData = await buildPrompt(swipeCtx.userQuestion, swipeCtx.contextThread, false, profileId);
    return { ...promptData, userQuestion: swipeCtx.userQuestion };
}

/**
 * Generate a new swipe for an existing assistant message
 * @param {string} threadId Thread ID
 * @param {string} messageId Target assistant message ID
 * @param {Function} onStream Callback for streaming updates
 * @returns {Promise<Object>} { success, response, thinking, reasoningMeta, swipeIndex, error, cancelled }
 */
export async function generateSwipe(threadId, messageId, onStream = null) {
    return await withCancellableRequest(request => requestSwipe(threadId, messageId, onStream, request));
}

async function requestSwipe(threadId, messageId, onStream, request) {
    const { signal } = request.controller;
    const originatingScope = chatScope(SillyTavern.getContext());
    const thread = getThread(threadId);
    if (!thread) return { success: false, error: 'Thread not found' };

    const message = getMessage(threadId, messageId);
    if (!message || message.role !== 'assistant') {
        return { success: false, error: 'Assistant message not found' };
    }

    const globalSettings = getSettings();
    const profileResolution = getEffectiveProfileResolutionForThread(threadId);
    const generationInfo = getGenerationInfoForResolution(profileResolution);

    // Build prompt / context for swipe
    let swipeCtx = null;
    let promptData = null;
    if (globalSettings.useStandardGeneration) {
        swipeCtx = getSwipeContext(threadId, messageId);
        if (!swipeCtx) return { success: false, error: 'Could not build prompt for swipe' };
        promptData = await awaitWithSignal(
            () => buildPrompt(swipeCtx.userQuestion, swipeCtx.contextThread, false, profileResolution.profileId), signal);
    } else {
        promptData = await awaitWithSignal(
            () => buildPromptForSwipe(threadId, messageId, profileResolution.profileId), signal);
        if (!promptData) return { success: false, error: 'Could not build prompt for swipe' };
    }

    // Initialize swipe fields and add empty swipe
    if (promptData.contextTracking?.capture.scope && originatingScope !== promptData.contextTracking.capture.scope) return { success: false, error: 'Chat changed before generation started.' };
    if (originatingScope && originatingScope !== chatScope(SillyTavern.getContext())) return { success: false, error: 'Chat changed before generation started.' };
    ensureSwipeFields(message);
    const previousSwipeId = message.swipeId;
    addSwipe(threadId, messageId, '', null, null, null, generationInfoToExtra(generationInfo));
    const newSwipeIndex = message.swipeId;
    const genStarted = new Date().toISOString();
    message.swipeGenStarted[newSwipeIndex] = genStarted;
    message.swipeGenFinished[newSwipeIndex] = null;
    message.swipeExtra[newSwipeIndex] = generationInfoToExtra(generationInfo);
    message.gen_started = genStarted;
    message.gen_finished = null;
    message.extra = generationInfoToExtra(generationInfo);
    message.status = 'pending';
    pendingGenerationMessageIds.add(message.id);
    let genFinished = null;
    try {
        await awaitWithSignal(saveMetadata, signal);
        if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return { success: false, error: 'Chat changed before generation started.' };
        const result = await runGenerationForThread({
            threadId,
            promptData,
            onStream,
            useStandardGeneration: globalSettings.useStandardGeneration,
            profileResolution,
            generationInfo,
            request,
        });
        const resultGenerationInfo = result.generationInfo || generationInfo;

        if (originatingScope && chatScope(SillyTavern.getContext()) !== originatingScope) return { success: false, error: 'Chat changed during generation; context comparison was not updated.' };

        genFinished = new Date().toISOString();
        const responseText = result.text || '';
        const reasoningPayload = buildReasoningPayload(responseText, result.streamReasoning, result.resultReasoning, result.hiddenReasoning);
        const combinedThinking = reasoningPayload.thinking;
        const reasoningMeta = reasoningPayload.reasoningMeta;
        const responseWithoutThinking = reasoningPayload.cleanedResponse;

        // Strip title tags from swipe responses and apply extracted title to thread
        const { title, cleanedResponse: finalResponse } = parseThreadTitle(responseWithoutThinking);
        if (title) {
            updateThread(threadId, { name: title, titled: true });
        }


        // Update the swipe content
        message.swipes[newSwipeIndex] = finalResponse;
        message.swipeThinking[newSwipeIndex] = combinedThinking;
        message.swipeReasoningMeta[newSwipeIndex] = reasoningMeta;
        message.swipeTimestamps[newSwipeIndex] = new Date().toISOString();
        message.swipeGenStarted[newSwipeIndex] = genStarted;
        message.swipeGenFinished[newSwipeIndex] = genFinished;
        message.swipeExtra[newSwipeIndex] = finalResponse.trim() ? recordSuccessfulContext(promptData.contextTracking, generationInfoToExtra(resultGenerationInfo, promptData.stats))
            : { ...generationInfoToExtra(resultGenerationInfo, promptData.stats), contextComparisonSkipped: true };
        message.status = 'complete';
        syncSwipeToMessage(message);
        await saveMetadata();

        speakGeneratedResponse(finalResponse, originatingScope);
        return { success: true, response: finalResponse, thinking: combinedThinking, reasoningMeta, swipeIndex: newSwipeIndex, gen_started: genStarted, gen_finished: genFinished, generationInfo: resultGenerationInfo };

    } catch (error) {
        genFinished = genFinished || new Date().toISOString();
        if (isAbortError(error)) {
            deleteSwipe(threadId, messageId, newSwipeIndex);
            setActiveSwipe(threadId, messageId, Math.min(previousSwipeId, (message.swipes?.length || 1) - 1));
            message.status = 'complete';
            syncSwipeToMessage(message);
            if (getMessage(threadId, messageId)) saveMetadataInBackground();
            return { success: false, cancelled: true };
        }

        console.error('[ScratchPad] Swipe generation error:', error);

        // Remove the failed swipe and restore previous
        deleteSwipe(threadId, messageId, newSwipeIndex);
        setActiveSwipe(threadId, messageId, Math.min(previousSwipeId, (message.swipes?.length || 1) - 1));
        message.status = 'complete';
        syncSwipeToMessage(message);
        await saveMetadata();

        return { success: false, error: error.message };
    } finally {
        pendingGenerationMessageIds.delete(message.id);
    }
}

/**
 * Retry a failed message
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID to retry
 * @param {Function} onStream Callback for streaming updates
 * @returns {Promise<Object>} { success, response, error }
 */
export async function retryMessage(threadId, messageId, onStream = null) {
    return await withCancellableRequest(request => requestRetry(threadId, messageId, onStream, request));
}

async function requestRetry(threadId, messageId, onStream, request) {
    const thread = getThread(threadId);
    if (!thread) {
        return { success: false, error: 'Thread not found' };
    }

    let message = getMessage(threadId, messageId);
    if (!message) {
        message = [...thread.messages].reverse().find(m => m.role === 'assistant' && m.status === 'failed') || null;
    }
    if (!message) {
        return { success: false, error: 'Message not found' };
    }

    // If the message has swipes, remove the failed swipe and generate a new one
    if (message.swipes && message.swipes.some(swipe => typeof swipe === 'string' && swipe.trim())) {
        const failedIdx = message.swipeId ?? (message.swipes.length - 1);
        deleteSwipe(threadId, message.id, failedIdx);
        message.status = 'complete';
        syncSwipeToMessage(message);
        await awaitWithSignal(saveMetadata, request.controller.signal);
        return await requestSwipe(threadId, message.id, onStream, request);
    }

    // Legacy path: no swipes
    const messageIndex = thread.messages.findIndex(m => m.id === message.id);
    if (messageIndex === -1) {
        return { success: false, error: 'Message not found' };
    }

    // Find the user message before this assistant message
    let userQuestion = '';
    let userMsgIndex = -1;
    for (let i = messageIndex - 1; i >= 0; i--) {
        if (thread.messages[i].role === 'user') {
            userQuestion = thread.messages[i].content;
            userMsgIndex = i;
            break;
        }
    }

    if (!userQuestion) {
        return { success: false, error: 'Could not find original question' };
    }

    // Remove the failed message
    thread.messages.splice(messageIndex, 1);

    // Also remove the user message so the new request can re-add it. Nothing may
    // wait in between, or a cancel there would lose the question.
    if (userMsgIndex !== -1) {
        thread.messages.splice(userMsgIndex, 1);
    }

    // Re-generate
    return await requestScratchPadResponse(userQuestion, threadId, onStream, {}, request);
}

/**
 * Regenerate an assistant message by adding a new swipe alternative
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID to regenerate
 * @param {Function} onStream Callback for streaming updates
 * @returns {Promise<Object>} { success, response, error }
 */
export async function regenerateMessage(threadId, messageId, onStream = null) {
    return await generateSwipe(threadId, messageId, onStream);
}

/**
 * Check if a chat is active
 * @returns {boolean} True if a chat is active
 */
export function isChatActive() {
    const { characterId, groupId } = SillyTavern.getContext();
    const hasCharacterTarget = characterId !== undefined && characterId !== null && characterId !== -1;
    const hasGroupTarget = groupId !== undefined && groupId !== null && groupId !== -1;
    return hasCharacterTarget || hasGroupTarget;
}

/**
 * Check if Guided Generations extension is installed
 * @returns {boolean}
 */
export function isGuidedGenerationsInstalled() {
    return !!document.querySelector('#gg_swipe_button');
}

/**
 * Make text safe to hand to Guided Generations, which pastes the chat input
 * unquoted into an STscript command (`/inject ... ${input} |`) and runs it.
 * Model output could otherwise end that command with `|` and run commands of
 * its own, open a `{: closure :}`, or expand `{{macros}}`.
 * - `|`, `{` and `}` get a backslash: the parser reads `\|` and `\{:` as plain
 *   text and SillyTavern unescapes `\{` and `\}` afterwards, so the guidance
 *   arrives unchanged.
 * - Existing backslashes are dropped so none can cancel those escapes (with
 *   strict escaping on, `\\|` is a literal backslash followed by a real pipe).
 * - A leading `word=` gets a backslash before `=` so it isn't read as a named
 *   argument of /inject.
 * @param {string} text Untrusted text
 * @returns {string} Text that stays inside one unnamed argument
 */
export function neutralizeSlashCommandText(text) {
    return String(text ?? '')
        .replace(/\\/g, '')
        .replace(/[|{}]/g, '\\$&')
        .replace(/^(\s*\w+)=/, '$1\\=');
}

/**
 * Trigger Guided Generations swipe with given text
 * @param {string} guidanceText - Text to use as guidance
 * @returns {Promise<Object>} { success, error }
 */
export async function triggerGuidedSwipe(guidanceText) {
    const swipeBtn = document.querySelector('#gg_swipe_button');
    if (!swipeBtn) {
        return { success: false, error: 'Guided Generations extension not found' };
    }

    const input = document.querySelector('#send_textarea');
    if (!input) {
        return { success: false, error: 'Input field not found' };
    }

    try {
        // Fill the main ST input with guidance. Guided Generations runs it as
        // part of a slash command, so escape anything the parser would act on
        input.value = neutralizeSlashCommandText(guidanceText);
        input.dispatchEvent(new Event('input', { bubbles: true }));

        // Small delay to ensure input is registered
        await new Promise(resolve => setTimeout(resolve, 50));

        // Click the GG swipe button
        swipeBtn.click();

        return { success: true };
    } catch (error) {
        console.error('[ScratchPad] Failed to trigger guided swipe:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Trigger Guided Generations response with given text
 * @param {string} guidanceText - Text to use as guidance
 * @returns {Promise<Object>} { success, error }
 */
export async function triggerGuidedResponse(guidanceText) {
    const responseBtn = document.querySelector('#gg_response_button');
    if (!responseBtn) {
        return { success: false, error: 'Guided Generations extension not found' };
    }

    const input = document.querySelector('#send_textarea');
    if (!input) {
        return { success: false, error: 'Input field not found' };
    }

    try {
        input.value = neutralizeSlashCommandText(guidanceText);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 50));
        responseBtn.click();

        return { success: true };
    } catch (error) {
        console.error('[ScratchPad] Failed to trigger guided response:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Generate an AI-suggested title for a thread based on its content
 * @param {Object} thread Thread object
 * @returns {Promise<Object>} { success, title, error }
 */
export async function generateThreadTitle(thread) {
    thread = filterThreadForCurrentBranch(thread);
    if (!thread || !thread.messages || thread.messages.length === 0) {
        return { success: false, error: 'Thread has no messages' };
    }

    try {
        // Build a concise summary of the thread for context
        const threadHistory = formatThreadHistory(thread.messages);

        const systemPrompt = 'You are a helpful assistant that creates concise, descriptive titles for conversations.';

        const prompt = `Based on the following conversation, suggest a brief, descriptive title (3-6 words maximum) that captures the main topic or question being discussed.

--- CONVERSATION ---
${threadHistory}

Respond with ONLY the title, nothing else. Do not use quotes or formatting.`;

        const { text: response } = await runGenerationForThread({
            threadId: thread.id,
            promptData: { systemPrompt, prompt, debug: isDebugThread(thread) },
            useStandardGeneration: getSettings().useStandardGeneration,
        });

        // Clean up the response (remove quotes, extra whitespace, etc.)
        let title = (response || '').trim();
        title = title.replace(/^["']|["']$/g, ''); // Remove surrounding quotes
        title = title.replace(/^\*\*Title:\s*/i, ''); // Remove "Title:" prefix if present
        title = title.replace(/^\*\*(.*?)\*\*$/, '$1'); // Remove markdown bold
        title = title.trim();

        // Limit length
        if (title.length > 60) {
            title = title.substring(0, 57) + '...';
        }

        return { success: true, title };

    } catch (error) {
        console.error('[ScratchPad] Title generation error:', error);
        return { success: false, error: error.message };
    }
}
