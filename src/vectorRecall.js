/**
 * Recall from SillyTavern's Vector Storage for Scratch Pad prompts: main-chat
 * messages (or their stored summaries) and vectorized lorebook entries related
 * to what the user is asking. It only queries vectors Vector Storage has
 * already saved; it never adds or deletes any.
 */

/** The current question plus this many earlier ones drive the search. */
const PREVIOUS_QUESTIONS = 2;
/** Embedding models reject or cut very long inputs; the current question goes first. */
const MAX_QUERY_LENGTH = 6000;
/** Saved messages are split into chunks, so ask for more matches than messages. */
const CHUNKS_PER_MESSAGE = 4;
const MAX_MATCHES = 1000;
const REQUEST_TIMEOUT_MS = 60_000;

// Vector Storage's own settings key for each source's model
const MODEL_KEYS = Object.freeze({
    electronhub: 'electronhub_model',
    openrouter: 'openrouter_model',
    togetherai: 'togetherai_model',
    openai: 'openai_model',
    cohere: 'cohere_model',
    ollama: 'ollama_model',
    llamacpp: 'llamacpp_model',
    vllm: 'vllm_model',
    webllm: 'webllm_model',
    palm: 'google_model',
    vertexai: 'google_model',
    chutes: 'chutes_model',
    nanogpt: 'nanogpt_model',
    siliconflow: 'siliconflow_model',
    workers_ai: 'workers_ai_model',
});
const LOCAL_SERVER_SOURCES = Object.freeze(['ollama', 'llamacpp', 'vllm', 'koboldcpp']);

/**
 * SillyTavern's getStringHash (public/scripts/utils.js). Vector Storage uses it
 * to identify messages and entries, so the result must match exactly.
 * @param {string} text Text to hash
 * @returns {number} Hash
 */
export function getStringHash(text) {
    if (typeof text !== 'string') return 0;
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Text to search with: the current question, then the last few before it, so a
 * follow-up like "and why?" still finds what the thread is about.
 * @param {string} question Current question
 * @param {Array} previousMessages Earlier messages in the thread
 * @returns {string} Search text
 */
export function buildRecallQuery(question, previousMessages = []) {
    const earlier = previousMessages
        .filter(message => message?.role === 'user' && !message.noContext && typeof message.content === 'string')
        .slice(-PREVIOUS_QUESTIONS)
        .reverse()
        .map(message => message.content);
    return [question, ...earlier]
        .map(text => String(text ?? '').trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, MAX_QUERY_LENGTH)
        .trim();
}

function getVectorSettings(context) {
    const settings = context.extensionSettings?.vectors;
    if (!settings?.source) throw new Error('Vector Storage is not set up in SillyTavern.');
    return settings;
}

/**
 * How many recalled chat messages to send, from Vector Storage's "Insert#"
 * @param {Object} context SillyTavern context
 * @returns {number} Message count
 */
export function getRecallLimit(context) {
    const limit = Number(getVectorSettings(context).insert);
    return Number.isInteger(limit) && limit >= 0 ? limit : 3;
}

/** Source settings a vector request needs. Mirrors Vector Storage's getVectorsRequestBody. */
function buildSourceBody(context, settings) {
    const { source } = settings;
    const body = { source };
    if (MODEL_KEYS[source]) body.model = settings[MODEL_KEYS[source]];
    if (LOCAL_SERVER_SOURCES.includes(source)) {
        body.apiUrl = settings.use_alt_endpoint
            ? settings.alt_endpoint_url
            : context.textCompletionSettings?.server_urls?.[source];
        if (!body.apiUrl) throw new Error(`Vector Storage has no server URL for ${source}.`);
    }

    const chatSettings = context.chatCompletionSettings || {};
    if (source === 'ollama') {
        body.keep = !!settings.ollama_keep;
    } else if (source === 'extras') {
        body.extrasUrl = context.extensionSettings.apiUrl;
        body.extrasKey = context.extensionSettings.apiKey;
    } else if (source === 'palm') {
        body.api = 'makersuite';
    } else if (source === 'vertexai') {
        body.api = 'vertexai';
        body.vertexai_auth_mode = chatSettings.vertexai_auth_mode;
        body.vertexai_region = chatSettings.vertexai_region;
        body.vertexai_express_project_id = chatSettings.vertexai_express_project_id;
    } else if (source === 'siliconflow') {
        body.siliconflow_endpoint = chatSettings.siliconflow_endpoint;
    } else if (source === 'workers_ai') {
        body.model ||= '@cf/baai/bge-m3';
        body.workers_ai_account_id = chatSettings.workers_ai_account_id;
    }
    return body;
}

async function postJson(context, url, body) {
    const response = await fetch(url, {
        method: 'POST',
        headers: context.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Vector Storage request failed (HTTP ${response.status}).`);
    return await response.json();
}

/** These two sources embed the search text in the browser instead of on the server. */
async function embedInBrowser(context, settings, body, query) {
    if (settings.source === 'webllm') {
        // src/ lives under extensions/third-party/sillytavern_scratchpad/
        const { WebLlmVectorProvider } = await import('../../../vectors/webllm.js');
        const [embedding] = await new WebLlmVectorProvider().embedTexts([query], settings.webllm_model);
        return { embeddings: { [query]: embedding } };
    }
    if (settings.source === 'koboldcpp') {
        const data = await postJson(context, '/api/backends/kobold/embed', { items: [query], server: body.apiUrl });
        if (!data?.model || !data.embeddings?.[0]?.length) throw new Error('KoboldCpp returned no embedding.');
        return { model: data.model, embeddings: { [query]: data.embeddings[0] } };
    }
    return {};
}

async function buildQueryBody(context, settings, query, topK) {
    const body = buildSourceBody(context, settings);
    return {
        ...body,
        ...await embedInBrowser(context, settings, body, query),
        searchText: query,
        topK,
        threshold: Number(settings.score_threshold) || 0,
    };
}

/**
 * Find main-chat messages related to the query, most relevant first.
 *
 * The server returns two lists: `hashes` holds every match, while `metadata`
 * holds only those that reach the score threshold. Only `metadata` is used, so
 * unlike the main chat's own recall, the threshold really filters.
 * @param {Object} context SillyTavern context
 * @param {string} query Search text
 * @param {Object} options
 * @param {number} options.excludedCount Messages already in the prompt, which may take up matches
 * @param {boolean} [options.includeHidden] Whether hidden messages may be recalled
 * @returns {Promise<Array<{numbers: number[], summary: string|null}>>} Matches. `numbers` lists every message
 *   with that exact text; `summary` is set when Vector Storage saved a summary instead of the message's own text
 */
export async function findRelatedMessages(context, query, { excludedCount, includeHidden = false }) {
    const chatId = context.getCurrentChatId?.();
    const limit = getRecallLimit(context);
    if (!chatId || !query || limit === 0) return [];

    const settings = getVectorSettings(context);
    const topK = Math.min(MAX_MATCHES, (limit + excludedCount) * CHUNKS_PER_MESSAGE);
    const result = await postJson(context, '/api/vector/query', {
        ...await buildQueryBody(context, settings, query, topK),
        collectionId: chatId,
    });
    return matchMessages(context, Array.isArray(result?.metadata) ? result.metadata : [], includeHidden);
}

function matchMessages(context, matches, includeHidden) {
    // Vector Storage hashes the message text with macros resolved. Edited and
    // deleted messages no longer match, so their old vectors are ignored.
    const byHash = new Map();
    (context.chat || []).forEach((message, number) => {
        if (!message?.mes || (message.is_system && !includeHidden)) return;
        const text = String(context.substituteParams?.(message.mes) ?? message.mes);
        const hash = getStringHash(text);
        if (byHash.has(hash)) byHash.get(hash).numbers.push(number);
        else byHash.set(hash, { text, numbers: [number], chunks: [] });
    });

    const found = new Set();
    for (const match of matches) {
        const message = byHash.get(Number(match?.hash));
        if (!message) continue;
        found.add(message);
        if (typeof match.text === 'string' && match.text.trim()) message.chunks.push(match.text.trim());
    }

    const squash = text => text.replace(/\s+/g, '');
    return [...found].map(({ text, numbers, chunks }) => {
        const messageText = squash(text);
        // A chunk of the message's own text just points at the full message
        const isSummary = chunks.length > 0 && chunks.every(chunk => !messageText.includes(squash(chunk)));
        return { numbers, summary: isSummary ? chunks.join('\n') : null };
    });
}

const loadSortedEntries = async () => (await import('../../../../world-info.js')).getSortedEntries();

/**
 * Mark vectorized lorebook entries related to the query for activation, the way
 * Vector Storage does for the main chat. The next World Info scan picks them up
 * and still applies its own filters and budget, so call this right before one.
 * @param {Object} context SillyTavern context
 * @param {string} query Search text
 * @param {Function} [loadEntries] Loads the chat's lorebook entries
 * @returns {Promise<number>} Number of entries marked
 */
export async function activateRelatedLore(context, query, loadEntries = loadSortedEntries) {
    if (!query) return 0;
    const settings = getVectorSettings(context);
    const includeAll = settings.enabled_world_info && settings.enabled_for_all;
    const entries = (await loadEntries() || [])
        .filter(entry => entry?.world && entry.content && !entry.disable && (entry.vectorized || includeAll));
    if (!entries.length) return 0;

    const maxEntries = Number(settings.max_entries) || 5;
    const worlds = [...new Set(entries.map(entry => entry.world))];
    const results = await postJson(context, '/api/vector/query-multi', {
        ...await buildQueryBody(context, settings, query, maxEntries),
        collectionIds: worlds.map(world => `world_${getStringHash(world)}`),
    });

    const hashes = new Set(Object.values(results || {}).flatMap(result => result?.hashes || []).map(Number));
    const related = entries.filter(entry => hashes.has(getStringHash(entry.content)));
    if (related.length) await context.eventSource.emit(context.eventTypes.WORLDINFO_FORCE_ACTIVATE, related);
    return related.length;
}
