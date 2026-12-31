/**
 * Storage module for Scratch Pad extension
 * Handles chatMetadata operations and thread CRUD
 */

import { createReasoningMeta, normalizeReasoningMeta } from './reasoning.js';
import { resolveConnectionProfileId } from './connectionProfiles.js';
import { deleteDraft, clearDrafts } from './draftStore.js';
import { getThreadMode, THREAD_MODE } from './threadModes.js';

import { chatScope } from './contextTracking.js';
import { preserveSnapshotsForUndo, restoreSnapshotsForUndo, pruneContextSnapshots } from './contextSnapshotStore.js';
import { cloneWithSharedText } from './immutableTextClone.js';
import { captureBranchAnchor, filterThreadForCurrentBranch, createBranchFilter, migrateBranchHistory } from './branchHistory.js';

const MODULE_NAME = 'scratchPad';

function normalizeExtra(extra) {
    if (!extra || typeof extra !== 'object') return null;
    const normalized = { ...extra };
    return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * Default context settings for threads
 * These determine what context is sent to the AI
 */
export const DEFAULT_CONTEXT_SETTINGS = Object.freeze({
    chatHistoryRangeMode: 'all',
    chatHistoryRangeStart: null,
    chatHistoryRangeEnd: null,
    swipeContextMode: 'none',
    characterCardOnly: false,
    includeCharacterCard: true,
    includeSystemPrompt: false,
    includeAuthorsNote: false,
    includePersona: true,
    includeWorldInfo: false,
    includeSummary: false,
    includeHiddenMessages: false,
    includeVectorRecall: false,
    contextSizeOverride: null, // Tokens; null uses the profile's or SillyTavern's context size
    connectionProfileId: null,
    connectionProfile: null
});

/**
 * Generate a unique ID for threads and messages
 * @returns {string} Unique identifier
 */
export function generateId() {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Get the current timestamp in ISO format
 * @returns {string} ISO timestamp
 */
export function getTimestamp() {
    return new Date().toISOString();
}

/**
 * Ensure scratch pad data structure exists in chatMetadata
 * @returns {Object} The scratch pad data object
 */
export function ensureScratchPadExists() {
    const { chatMetadata } = SillyTavern.getContext();

    if (!chatMetadata) {
        return null;
    }

    if (!chatMetadata[MODULE_NAME]) {
        chatMetadata[MODULE_NAME] = {
            settings: {},
            threads: []
        };
    }

    return chatMetadata[MODULE_NAME];
}

/**
 * Get the scratch pad data from current chat
 * @returns {Object|null} Scratch pad data or null if no chat active
 */
export function getScratchPadData() {
    const { chatMetadata } = SillyTavern.getContext();

    if (!chatMetadata) {
        return null;
    }

    return chatMetadata[MODULE_NAME] || null;
}

const savesInFlight = new Set();
let backgroundSave = null;

async function writeMetadata() {
    const { saveMetadata: saveMeta } = SillyTavern.getContext();
    const save = saveMeta();
    savesInFlight.add(save);
    try {
        await save;
    } finally {
        savesInFlight.delete(save);
    }
}

/**
 * Save the current chat metadata to server
 */
export async function saveMetadata() {
    if (backgroundSave) {
        // SillyTavern silently drops a save that waits over a second for another
        // one, so let the background save finish instead of competing with it
        const data = getScratchPadData();
        await backgroundSave;
        if (getScratchPadData() !== data) return; // the chat changed while waiting
    }
    await writeMetadata();
}

/**
 * Save without making the caller wait, e.g. to clean up after a cancelled reply.
 * Runs after saves already being written, so SillyTavern can't drop it, and is
 * skipped if the chat changes first. Later saveMetadata() calls wait for it.
 */
export function saveMetadataInBackground() {
    const data = getScratchPadData();
    const previous = backgroundSave;
    const save = (async () => {
        await previous;
        await Promise.allSettled([...savesInFlight]);
        if (!data || getScratchPadData() !== data) return;
        await writeMetadata();
    })().catch(error => {
        console.error('[ScratchPad] Failed to save metadata:', error);
    }).finally(() => {
        if (backgroundSave === save) backgroundSave = null;
    });
    backgroundSave = save;
}

/**
 * Schedule a metadata save that coalesces with other saves made shortly after.
 * Every save rewrites the whole chat file, so prefer this when nothing needs
 * the data on disk right away. Falls back to an immediate save on SillyTavern
 * builds without the debounced helper.
 */
export function saveMetadataDebounced() {
    const { saveMetadataDebounced: saveMetaDebounced } = SillyTavern.getContext();
    if (typeof saveMetaDebounced === 'function') {
        saveMetaDebounced();
        return;
    }
    // Callers don't await this, so a failed fallback save must not go unhandled
    saveMetadata().catch(error => {
        console.error('[ScratchPad] Failed to save metadata:', error);
    });
}

/**
 * Get all threads from current chat
 * @returns {Array} Array of threads
 */
export function getThreads() {
    const data = ensureScratchPadExists();
    return data ? data.threads : [];
}

/**
 * Get a specific thread by ID
 * @param {string} threadId Thread ID
 * @returns {Object|null} Thread object or null
 */
export function getThread(threadId) {
    const threads = getThreads();
    return threads.find(t => t.id === threadId) || null;
}

/**
 * Find a thread by fuzzy name match
 * @param {string} searchName Name to search for
 * @returns {Object|null} Best matching thread or null
 */
export function findThreadByName(searchName) {
    const threads = getThreads();
    const searchLower = searchName.toLowerCase();

    // Exact match first
    let match = threads.find(t => t.name.toLowerCase() === searchLower);
    if (match) return match;

    // Partial match
    match = threads.find(t => t.name.toLowerCase().includes(searchLower));
    if (match) return match;

    // Fuzzy match using Fuse if available
    const { Fuse } = SillyTavern.libs;
    if (Fuse && threads.length > 0) {
        const fuse = new Fuse(threads, {
            keys: ['name'],
            threshold: 0.4
        });
        const results = fuse.search(searchName);
        if (results.length > 0) {
            return results[0].item;
        }
    }

    return null;
}

/**
 * Create a new thread
 * @param {string} [name] Optional thread name
 * @param {Object} [contextSettings] Optional initial context settings
 * @param {'story'|'debug'} [mode] Fixed thread purpose; legacy threads are story threads
 * @returns {Object} The created thread
 */
export function createThread(name = 'New Thread', contextSettings = null, mode = THREAD_MODE.STORY) {
    const data = ensureScratchPadExists();
    if (!data) {
        return null;
    }

    const timestamp = getTimestamp();
    const thread = {
        id: generateId(),
        name: name,
        mode: getThreadMode({ mode }),
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: [],
        contextSettings: contextSettings ? { ...contextSettings } : null,
        titled: false
    };

    data.threads.unshift(thread);
    return thread;
}

/**
 * Update a thread's properties
 * @param {string} threadId Thread ID
 * @param {Object} updates Properties to update
 * @returns {Object|null} Updated thread or null
 */
export function updateThread(threadId, updates) {
    const thread = getThread(threadId);
    if (!thread) return null;

    // A rename/settings update must never convert an existing conversation.
    const { mode: ignoredMode, ...properties } = updates;
    Object.assign(thread, properties, { updatedAt: getTimestamp() });
    return thread;
}

/**
 * Delete a thread
 * @param {string} threadId Thread ID
 * @returns {boolean} Success status
 */
export function deleteThread(threadId) {
    const data = getScratchPadData();
    if (!data) return false;

    const index = data.threads.findIndex(t => t.id === threadId);
    if (index === -1) return false;

    const removed = data.threads[index];
    preserveSnapshotsForUndo(removed, removed.messages, data, chatScope(SillyTavern.getContext()));
    data.threads.splice(index, 1);
    pruneContextSnapshots(data);
    // Every delete path goes through here, so this keeps drafts from piling up
    deleteDraft(threadId);
    return true;
}

/**
 * Clear all threads
 * @returns {boolean} Success status
 */
export function clearAllThreads() {
    const data = getScratchPadData();
    if (!data) return false;

    data.threads = [];
    delete data.contextSnapshots;
    clearDrafts();
    return true;
}

/**
 * Add a message to a thread
 * @param {string} threadId Thread ID
 * @param {string} role 'user' or 'assistant'
 * @param {string} content Message content
 * @param {string} [status='complete'] Message status
 * @param {number|null} [chatMessageIndex=null] Chat message index when created (for branch filtering)
 * @returns {Object|null} Created message or null
 */
export function addMessage(threadId, role, content, status = 'complete', chatMessageIndex = null) {
    const thread = getThread(threadId);
    if (!thread) return null;

    // Capture current chat length if not provided
    let messageIndex = chatMessageIndex;
    if (messageIndex === null) {
        const { chat } = SillyTavern.getContext();
        messageIndex = chat ? chat.length : null;
    }

    migrateBranchHistory();
    const message = {
        id: generateId(),
        role: role,
        content: content,
        timestamp: getTimestamp(),
        status: status,
        chatMessageIndex: messageIndex,
        branchAnchor: captureBranchAnchor(SillyTavern.getContext(), messageIndex),
    };

    if (role === 'assistant') {
        message.thinking = null;
        message.reasoningMeta = createReasoningMeta();
        message.extra = {};
    }

    thread.messages.push(message);
    thread.updatedAt = getTimestamp();

    return message;
}

/**
 * Update a message in a thread
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @param {Object} updates Properties to update
 * @returns {Object|null} Updated message or null
 */
export function updateMessage(threadId, messageId, updates) {
    const thread = getThread(threadId);
    if (!thread) return null;

    const message = thread.messages.find(m => m.id === messageId);
    if (!message) return null;

    Object.assign(message, updates);
    thread.updatedAt = getTimestamp();

    return message;
}

/**
 * Get a message from a thread
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @returns {Object|null} Message object or null
 */
export function getMessage(threadId, messageId) {
    const thread = getThread(threadId);
    if (!thread) return null;

    return thread.messages.find(m => m.id === messageId) || null;
}

/**
 * Delete a message from a thread
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @returns {boolean} Success status
 */
export function deleteMessage(threadId, messageId) {
    const thread = getThread(threadId);
    if (!thread) return false;

    const index = thread.messages.findIndex(m => m.id === messageId);
    if (index === -1) return false;

    thread.messages.splice(index, 1);
    thread.updatedAt = getTimestamp();
    pruneContextSnapshots(getScratchPadData());

    return true;
}

/**
 * Get context settings for a thread
 * Returns the thread's settings merged with defaults for any missing values
 * @param {string} threadId Thread ID
 * @returns {Object} Context settings
 */
export function getThreadContextSettings(threadId) {
    const thread = getThread(threadId);
    if (!thread || !thread.contextSettings) {
        return { ...DEFAULT_CONTEXT_SETTINGS };
    }

    const settings = { ...DEFAULT_CONTEXT_SETTINGS, ...thread.contextSettings };
    if (!settings.connectionProfileId && settings.connectionProfile) {
        const migratedId = resolveConnectionProfileId(settings.connectionProfile);
        if (migratedId) {
            thread.contextSettings.connectionProfileId = migratedId;
            thread.contextSettings.connectionProfile = null;
            settings.connectionProfileId = migratedId;
            settings.connectionProfile = null;
        }
    }

    return settings;
}

/**
 * Update context settings for a thread
 * @param {string} threadId Thread ID
 * @param {Object} updates Settings to update
 * @returns {Object|null} Updated settings or null if thread not found
 */
export function updateThreadContextSettings(threadId, updates) {
    const thread = getThread(threadId);
    if (!thread) return null;

    if (!thread.contextSettings) {
        thread.contextSettings = { ...DEFAULT_CONTEXT_SETTINGS };
    }

    const normalizedUpdates = { ...updates };
    if (Object.hasOwn(normalizedUpdates, 'connectionProfile') && !Object.hasOwn(normalizedUpdates, 'connectionProfileId')) {
        normalizedUpdates.connectionProfileId = normalizedUpdates.connectionProfile
            ? (resolveConnectionProfileId(normalizedUpdates.connectionProfile) || normalizedUpdates.connectionProfile)
            : null;
        normalizedUpdates.connectionProfile = null;
    }

    Object.assign(thread.contextSettings, normalizedUpdates);
    thread.updatedAt = getTimestamp();

    return thread.contextSettings;
}

/**
 * Get the current chat length
 * @returns {number|null} Current chat length or null if no chat
 */
export function getCurrentChatLength() {
    const { chat } = SillyTavern.getContext();
    return chat ? chat.length : null;
}

/**
 * Get a thread filtered for the current branch
 * Messages anchored to an absent main-chat message remain in Other branch history
 * @param {string} threadId Thread ID
 * @returns {Object|null} Thread with filtered messages or null
 */
export function getThreadForCurrentBranch(threadId) {
    return filterThreadForCurrentBranch(getThread(threadId));
}

/**
 * Ensure swipe fields exist on an assistant message (lazy migration)
 * Creates swipes/swipeThinking/swipeTimestamps/swipeId from existing content if not present
 * @param {Object} message Message object
 * @returns {Object} The message (mutated in place)
 */
export function ensureSwipeFields(message) {
    if (!message || message.role !== 'assistant') return message;

    if (!Array.isArray(message.swipes) || message.swipes.length === 0) {
        message.swipes = [message.content || ''];
    }

    if (!Array.isArray(message.swipeThinking)) {
        message.swipeThinking = message.swipes.map(() => null);
    }
    while (message.swipeThinking.length < message.swipes.length) {
        message.swipeThinking.push(null);
    }
    if (message.swipeThinking.length > message.swipes.length) {
        message.swipeThinking = message.swipeThinking.slice(0, message.swipes.length);
    }

    if (!Array.isArray(message.swipeTimestamps)) {
        message.swipeTimestamps = message.swipes.map(() => message.timestamp || getTimestamp());
    }
    while (message.swipeTimestamps.length < message.swipes.length) {
        message.swipeTimestamps.push(getTimestamp());
    }
    if (message.swipeTimestamps.length > message.swipes.length) {
        message.swipeTimestamps = message.swipeTimestamps.slice(0, message.swipes.length);
    }

    if (!Array.isArray(message.swipeGenStarted)) {
        message.swipeGenStarted = message.swipes.map(() => message.gen_started || null);
    }
    while (message.swipeGenStarted.length < message.swipes.length) {
        message.swipeGenStarted.push(null);
    }
    if (message.swipeGenStarted.length > message.swipes.length) {
        message.swipeGenStarted = message.swipeGenStarted.slice(0, message.swipes.length);
    }

    if (!Array.isArray(message.swipeGenFinished)) {
        message.swipeGenFinished = message.swipes.map(() => message.gen_finished || null);
    }
    while (message.swipeGenFinished.length < message.swipes.length) {
        message.swipeGenFinished.push(null);
    }
    if (message.swipeGenFinished.length > message.swipes.length) {
        message.swipeGenFinished = message.swipeGenFinished.slice(0, message.swipes.length);
    }

    if (!Array.isArray(message.swipeExtra)) {
        const legacyExtra = normalizeExtra(message.extra);
        message.swipeExtra = message.swipes.map(() => legacyExtra ? { ...legacyExtra } : null);
    }
    while (message.swipeExtra.length < message.swipes.length) {
        message.swipeExtra.push(null);
    }
    if (message.swipeExtra.length > message.swipes.length) {
        message.swipeExtra = message.swipeExtra.slice(0, message.swipes.length);
    }

    if (!Number.isInteger(message.swipeId)) {
        message.swipeId = 0;
    }
    message.swipeId = Math.max(0, Math.min(message.swipeId, message.swipes.length - 1));

    if (!message.swipeExtra[message.swipeId] && normalizeExtra(message.extra)) {
        message.swipeExtra[message.swipeId] = normalizeExtra(message.extra);
    }

    if (!message.swipeThinking[message.swipeId] && message.thinking) {
        message.swipeThinking[message.swipeId] = message.thinking;
    }

    if (!Array.isArray(message.swipeReasoningMeta)) {
        message.swipeReasoningMeta = message.swipeThinking.map(() => null);
    }
    while (message.swipeReasoningMeta.length < message.swipes.length) {
        message.swipeReasoningMeta.push(null);
    }
    if (message.swipeReasoningMeta.length > message.swipes.length) {
        message.swipeReasoningMeta = message.swipeReasoningMeta.slice(0, message.swipes.length);
    }

    message.swipeReasoningMeta = message.swipeReasoningMeta.map((meta, idx) => {
        const fallback = message.swipeThinking[idx] || null;
        if (idx === message.swipeId && message.reasoningMeta) {
            return normalizeReasoningMeta(message.reasoningMeta, fallback);
        }
        return normalizeReasoningMeta(meta, fallback);
    });

    message.reasoningMeta = normalizeReasoningMeta(
        message.swipeReasoningMeta[message.swipeId],
        message.swipeThinking[message.swipeId] || null,
    );

    return message;
}

/**
 * Copy active swipe data to message top-level fields (backward compat)
 * @param {Object} message Message object
 */
export function syncSwipeToMessage(message) {
    if (!message || !message.swipes) return;

    const idx = message.swipeId ?? 0;
    message.content = message.swipes[idx] ?? '';
    message.thinking = message.swipeThinking?.[idx] ?? null;
    message.reasoningMeta = normalizeReasoningMeta(message.swipeReasoningMeta?.[idx], message.thinking);
    message.timestamp = message.swipeTimestamps?.[idx] ?? message.timestamp;
    message.gen_started = message.swipeGenStarted?.[idx] ?? message.gen_started ?? null;
    message.gen_finished = message.swipeGenFinished?.[idx] ?? message.gen_finished ?? null;

    const activeExtra = normalizeExtra(message.swipeExtra?.[idx]);
    const nextExtra = normalizeExtra(message.extra) || {};
    delete nextExtra.api;
    delete nextExtra.model;
    delete nextExtra.promptStats;
    delete nextExtra.contextSnapshotKey;
    delete nextExtra.contextComparisonSkipped;
    if (activeExtra) {
        Object.assign(nextExtra, activeExtra);
    }
    message.extra = nextExtra;
}

/**
 * Add a new swipe to an assistant message
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @param {string} content Swipe content
 * @param {string|null} thinking Thinking content
 * @param {string} timestamp ISO timestamp
 * @param {Object|null} reasoningMeta Reasoning metadata
 * @param {Object|null} extra Generation metadata
 * @returns {Object|null} Updated message or null
 */
export function addSwipe(threadId, messageId, content, thinking = null, timestamp = null, reasoningMeta = null, extra = null) {
    const message = getMessage(threadId, messageId);
    if (!message) return null;

    ensureSwipeFields(message);

    const ts = timestamp || getTimestamp();
    message.swipes.push(content);
    message.swipeThinking.push(thinking);
    message.swipeReasoningMeta.push(normalizeReasoningMeta(reasoningMeta, thinking));
    message.swipeTimestamps.push(ts);
    message.swipeGenStarted.push(null);
    message.swipeGenFinished.push(null);
    message.swipeExtra.push(normalizeExtra(extra));
    message.swipeId = message.swipes.length - 1;

    syncSwipeToMessage(message);

    const thread = getThread(threadId);
    if (thread) thread.updatedAt = getTimestamp();
    pruneContextSnapshots(getScratchPadData());

    return message;
}

/**
 * Set the active swipe index and sync to top-level fields
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @param {number} index Swipe index
 * @returns {Object|null} Updated message or null
 */
export function setActiveSwipe(threadId, messageId, index) {
    const message = getMessage(threadId, messageId);
    if (!message) return null;

    ensureSwipeFields(message);
    if (!message.swipes) return null;

    if (index < 0 || index >= message.swipes.length) return null;

    message.swipeId = index;
    syncSwipeToMessage(message);

    return message;
}

/**
 * Delete a swipe from an assistant message
 * @param {string} threadId Thread ID
 * @param {string} messageId Message ID
 * @param {number} index Swipe index to delete
 * @returns {Object} { empty: true } if no swipes left, or updated message
 */
export function deleteSwipe(threadId, messageId, index) {
    const message = getMessage(threadId, messageId);
    if (!message) return { empty: true };

    ensureSwipeFields(message);
    if (!message.swipes) return { empty: true };

    if (index < 0 || index >= message.swipes.length) return message;

    message.swipes.splice(index, 1);
    message.swipeThinking.splice(index, 1);
    if (Array.isArray(message.swipeReasoningMeta)) {
        message.swipeReasoningMeta.splice(index, 1);
    }
    if (Array.isArray(message.swipeGenStarted)) {
        message.swipeGenStarted.splice(index, 1);
    }
    if (Array.isArray(message.swipeGenFinished)) {
        message.swipeGenFinished.splice(index, 1);
    }
    if (Array.isArray(message.swipeExtra)) {
        message.swipeExtra.splice(index, 1);
    }
    message.swipeTimestamps.splice(index, 1);

    if (message.swipes.length === 0) {
        return { empty: true };
    }

    // Adjust swipeId if needed
    if (message.swipeId >= message.swipes.length) {
        message.swipeId = message.swipes.length - 1;
    } else if (message.swipeId > index) {
        message.swipeId--;
    } else if (message.swipeId === index) {
        // Deleted the active one; stay at same index or go to previous
        message.swipeId = Math.min(message.swipeId, message.swipes.length - 1);
    }

    syncSwipeToMessage(message);

    const thread = getThread(threadId);
    if (thread) thread.updatedAt = getTimestamp();
    pruneContextSnapshots(getScratchPadData());

    return message;
}

/**
 * Get all threads filtered for the current branch
 * @returns {Array} Array of threads with filtered messages
 */
export function getThreadsForCurrentBranch() {
    const isCurrent = createBranchFilter();
    return getThreads().map(thread => ({
        ...thread,
        messages: thread.messages.filter(isCurrent),
        branchedMessages: thread.messages.filter(message => !isCurrent(message)),
    }));
}

/**
 * Most recent activity in a thread: its newest message, swipe or edit, or
 * when it was created. Renames and context changes don't count.
 * @param {Object} thread Thread object
 * @returns {number} Milliseconds since the epoch, or 0 if unknown
 */
export function getThreadActivityTime(thread) {
    let latest = Date.parse(thread?.createdAt) || 0;
    const consider = value => {
        const time = Date.parse(value);
        if (Number.isFinite(time) && time > latest) latest = time;
    };

    const messages = [...(thread?.messages || []), ...(thread?.branchedMessages || [])];
    for (const message of messages) {
        consider(message?.timestamp);
        consider(message?.editedAt);
        if (Array.isArray(message?.swipeTimestamps)) {
            message.swipeTimestamps.forEach(consider);
        }
    }

    return latest;
}

/**
 * Order threads for the list: pinned threads first, then most recently active
 * @param {Array} threads Threads
 * @returns {Array} New sorted array
 */
export function sortThreadsForDisplay(threads) {
    return [...(threads || [])].sort((a, b) =>
        (Number(!!b.pinned) - Number(!!a.pinned))
        || (getThreadActivityTime(b) - getThreadActivityTime(a))
    );
}

/**
 * Pin a thread to the top of the list, or unpin it
 * @param {string} threadId Thread ID
 * @param {boolean} pinned Whether the thread should be pinned
 * @returns {Object|null} Thread or null
 */
export function setThreadPinned(threadId, pinned) {
    const thread = getThread(threadId);
    if (!thread) return null;

    // Not a content change, so leave updatedAt alone
    if (pinned) {
        thread.pinned = true;
    } else {
        delete thread.pinned;
    }
    return thread;
}

/**
 * Copy a message with new IDs so the copy is independent of the original
 * @param {Object} message Message
 * @returns {Object} Copy
 */
function cloneMessage(message) {
    return { ...cloneWithSharedText(message), id: generateId() };
}

/**
 * Start a new thread from a copy of a thread's messages up to and including
 * one message. The original thread is unchanged.
 * @param {string} threadId Source thread ID
 * @param {string} messageId Last message to copy
 * @returns {Object|null} The new thread, or null if not found
 */
export function forkThread(threadId, messageId) {
    const data = getScratchPadData();
    const source = getThread(threadId);
    if (!data || !source) return null;

    const index = source.messages.findIndex(m => m.id === messageId);
    if (index === -1) return null;

    const timestamp = getTimestamp();
    const thread = {
        id: generateId(),
        name: `${source.name} (branch)`,
        mode: getThreadMode(source),
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: source.messages.slice(0, index + 1)
            .filter(m => m.status !== 'pending')
            .map(cloneMessage),
        contextSettings: source.contextSettings ? structuredClone(source.contextSettings) : null,
        titled: true,
    };

    data.threads.unshift(thread);
    return thread;
}

/**
 * Remove messages from a thread, keeping what's needed to put them back
 * @param {string} threadId Thread ID
 * @param {string[]} messageIds Messages to remove
 * @returns {Array<{index: number, message: Object}>} Removed messages with their original positions
 */
export function removeMessages(threadId, messageIds) {
    const thread = getThread(threadId);
    if (!thread) return [];

    const ids = new Set(messageIds);
    const removed = [];
    thread.messages.forEach((message, index) => {
        if (ids.has(message.id)) removed.push({ index, message });
    });
    if (removed.length === 0) return [];

    const data = getScratchPadData();
    preserveSnapshotsForUndo(removed, removed.map(item => item.message), data, chatScope(SillyTavern.getContext()));
    thread.messages = thread.messages.filter(message => !ids.has(message.id));
    thread.updatedAt = getTimestamp();
    pruneContextSnapshots(data);
    return removed;
}

/**
 * Put back messages taken out by removeMessages
 * @param {string} threadId Thread ID
 * @param {Array<{index: number, message: Object}>} removed Result of removeMessages
 * @returns {boolean} Whether the thread was found
 */
export function restoreMessages(threadId, removed) {
    const thread = getThread(threadId);
    if (!thread) return false;

    restoreSnapshotsForUndo(removed, getScratchPadData(), chatScope(SillyTavern.getContext()));
    for (const { index, message } of [...removed].sort((a, b) => a.index - b.index)) {
        if (thread.messages.some(m => m.id === message.id)) continue;
        thread.messages.splice(Math.min(index, thread.messages.length), 0, message);
    }
    thread.updatedAt = getTimestamp();
    return true;
}

/**
 * Messages that go with a message when it's deleted. Deleting your question
 * also deletes the reply that answered it, so no reply is left without its
 * question; deleting a reply removes just that reply (and all its swipes).
 * @param {Object} thread Thread object
 * @param {string} messageId Message being deleted
 * @returns {string[]} IDs to delete
 */
export function getMessageIdsToDelete(thread, messageId) {
    const messages = thread?.messages || [];
    const index = messages.findIndex(m => m.id === messageId);
    if (index === -1) return [];

    const ids = [messageId];
    const next = messages[index + 1];
    if (messages[index].role === 'user' && next?.role === 'assistant') {
        ids.push(next.id);
    }
    return ids;
}

/**
 * Put a deleted thread back where it was
 * @param {Object} thread Thread object removed by deleteThread
 * @param {number} index Its former position
 * @returns {boolean} Whether it was restored
 */
export function restoreThread(thread, index) {
    const data = ensureScratchPadExists();
    if (!data || !thread || data.threads.some(t => t.id === thread.id)) return false;

    restoreSnapshotsForUndo(thread, data, chatScope(SillyTavern.getContext()));
    data.threads.splice(Math.min(Math.max(0, index), data.threads.length), 0, thread);
    return true;
}

/**
 * Add imported threads to the top of the current chat's list
 * @param {Object[]} threads Threads from parseThreadImport
 * @returns {number} How many were added
 */
export function addImportedThreads(threads) {
    const data = ensureScratchPadExists();
    if (!data || !Array.isArray(threads)) return 0;

    data.threads.unshift(...threads);
    return threads.length;
}

