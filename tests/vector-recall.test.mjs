import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import './helpers/regex-engine.mjs';

// Stand in for SillyTavern's own World Info module
globalThis.testLoreEntries = [];
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '../../../../world-info.js') {
            return { url: 'data:text/javascript,export const getSortedEntries = async () => globalThis.testLoreEntries;', shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const { getStringHash, buildRecallQuery, findRelatedMessages, activateRelatedLore } = await import('../src/vectorRecall.js');
const { buildPromptPreview, generateScratchPadResponse, getContextSizeInfo } = await import('../src/generation.js');
const { createThread, getThread } = await import('../src/storage.js');
const { parseThreadImport } = await import('../src/threadExport.js');
const { formatPromptStats } = await import('../src/ui/components.js');

const countWords = text => String(text || '').split(/\s+/).filter(Boolean).length;
const hit = (message, text = message.mes) => ({ hash: getStringHash(message.mes), text });

function setup(t, { matches = [], lore = {}, status = 200, scratchPad = {}, vectors = {}, ...overrides } = {}) {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; globalThis.testLoreEntries = []; });
    const requests = [];
    const calls = [];
    const listeners = new Map();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push({ url, body });
        // The real server lists every match in `hashes`, but only good ones in `metadata`
        const json = url.endsWith('query-multi') ? lore : { hashes: [...matches.map(m => m.hash), 1, 2, 3], metadata: matches };
        return { ok: status === 200, status, json: async () => json };
    };
    const context = {
        extensionSettings: {
            vectors: { source: 'openrouter', openrouter_model: 'embed-model', insert: 2, max_entries: 5, score_threshold: 0.4, ...vectors },
            scratchPad: { useStandardGeneration: true, oocSystemPrompt: 'OOC', chatHistoryLimit: 1, ...scratchPad },
        },
        chatMetadata: {},
        chat: [
            { is_user: false, name: 'Sera', mes: 'The amulet is hidden under the oak.' },
            { is_user: true, name: 'Aria', mes: 'I will remember that.' },
            { is_user: false, name: 'Sera', mes: 'The king is my father.' },
            { is_user: true, name: 'Aria', mes: 'Good morning.' },
        ],
        characters: [], name1: 'Aria', powerUserSettings: {}, mainApi: 'openai',
        chatCompletionSettings: { stream_openai: false },
        getCurrentChatId: () => 'chat-1',
        getRequestHeaders: () => ({ 'X-Test': '1' }),
        getTokenCountAsync: async text => countWords(text),
        saveMetadata: async () => {}, saveSettingsDebounced() {},
        substituteParams: text => text,
        eventTypes: { WORLDINFO_FORCE_ACTIVATE: 'force', TEXT_COMPLETION_SETTINGS_READY: 'text-ready' },
        eventSource: {
            on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
            removeListener(event, fn) { listeners.set(event, (listeners.get(event) || []).filter(item => item !== fn)); },
            async emit(event, data) { for (const fn of listeners.get(event) || []) await fn(data); },
        },
        generateRaw: async args => { calls.push(args); return 'Reply'; },
        ...overrides,
    };
    globalThis.SillyTavern = { getContext: () => context };
    globalThis.window = {};
    return { context, requests, calls, listeners };
}

const previewText = async (settings, question = 'Where is the amulet?') => {
    const thread = createThread('Test', settings);
    const preview = await buildPromptPreview(thread.id, question);
    return { text: preview.messages.map(m => m.content).join('\n'), stats: preview.stats };
};

test('the hash matches SillyTavern\'s getStringHash', () => {
    // Values taken from SillyTavern's public/scripts/utils.js
    assert.equal(getStringHash('The amulet is hidden under the oak.'), 4564490230347073);
    assert.equal(getStringHash('Lore Book'), 7621095859261904);
    assert.equal(getStringHash(null), 0);
});

test('the current question leads the search, followed by the last two', () => {
    const messages = [
        { role: 'user', content: 'first' }, { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'second' }, { role: 'user', content: 'unrelated', noContext: true },
        { role: 'user', content: 'third' },
    ];
    assert.equal(buildRecallQuery('  now ', messages), 'now\nthird\nsecond');
    assert.equal(buildRecallQuery('x'.repeat(9000)).length, 6000);
});

test('recall is off by default and sends no vector request', async t => {
    const { requests, context } = setup(t, {});
    context.extensionSettings.scratchPad.includeWorldInfo = true;
    const { text, stats } = await previewText({});
    assert.equal(requests.length, 0);
    assert.doesNotMatch(text, /RECALLED/);
    assert.equal(stats.recall, undefined);
});

test('related messages outside the history limit are sent in story order', async t => {
    const h = setup(t);
    globalThis.fetch = async (url, init) => {
        h.requests.push({ url, body: JSON.parse(init.body) });
        const { chat } = h.context;
        // Most relevant first; message 3 is already in the prompt
        return { ok: true, json: async () => ({ hashes: [], metadata: [hit(chat[3]), hit(chat[2]), hit(chat[0], 'hidden under'), hit(chat[1])] }) };
    };
    const { text, stats } = await previewText({ includeVectorRecall: true });
    const [{ url, body }] = h.requests;
    assert.equal(url, '/api/vector/query');
    assert.equal(body.collectionId, 'chat-1');
    assert.equal(body.source, 'openrouter');
    assert.equal(body.model, 'embed-model');
    assert.equal(body.threshold, 0.4);
    assert.equal(body.searchText, 'Where is the amulet?');

    const recalled = text.slice(text.indexOf('RECALLED ROLEPLAY MESSAGES'), text.indexOf('ROLEPLAY CHAT HISTORY'));
    assert.match(recalled, /\[Message #0 \| Sera\]\nThe amulet is hidden under the oak\.\n\n\[Message #2 \| Sera\]\nThe king is my father\./);
    assert.doesNotMatch(recalled, /I will remember|Good morning/, 'limited to Insert# and not repeated');
    assert.equal(stats.recall.messages, 2);
    assert.equal(stats.chatMessages, 1);
});

test('matches below the score threshold are ignored', async t => {
    const h = setup(t);
    // What the server returns when nothing reaches the threshold
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ hashes: h.context.chat.map(m => getStringHash(m.mes)), metadata: [] }) });
    assert.deepEqual(await findRelatedMessages(h.context, 'q', { excludedCount: 0 }), []);
});

test('a stored summary is sent in place of the message', async t => {
    const h = setup(t);
    h.context.chat[0].mes = 'A very long scene. '.repeat(20);
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ metadata: [hit(h.context.chat[0], 'Sera reveals the hiding place.')] }) });
    const { text } = await previewText({ includeVectorRecall: true });
    assert.match(text, /\[Message #0 \| Sera \| summary\]\nSera reveals the hiding place\./);
    assert.doesNotMatch(text, /A very long scene/);
});

test('hidden and edited messages are not recalled', async t => {
    const h = setup(t);
    const [first, , third] = h.context.chat;
    const metadata = [hit(first), hit(third)];
    first.is_system = true;
    third.mes = 'The king is my uncle.';
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ metadata }) });
    assert.deepEqual(await findRelatedMessages(h.context, 'q', { excludedCount: 0 }), []);
    assert.deepEqual((await findRelatedMessages(h.context, 'q', { excludedCount: 0, includeHidden: true })).map(m => m.numbers), [[0]]);
});

test('nothing is searched when the whole chat is already sent', async t => {
    const h = setup(t, { scratchPad: { chatHistoryLimit: 0 } });
    await previewText({ includeVectorRecall: true });
    assert.equal(h.requests.length, 0);
});

test('a message trimmed to fit can come back through recall', async t => {
    const filler = Array.from({ length: 12 }, (_, i) => ({ is_user: true, name: 'Aria', mes: `filler ${i} ${'word '.repeat(20)}` }));
    const target = { is_user: false, name: 'Sera', mes: 'The amulet is hidden under the oak.' };
    const h = setup(t, {
        matches: [hit(target)], chat: [target, ...filler], scratchPad: { chatHistoryLimit: 0 },
        chatCompletionSettings: { stream_openai: false, openai_max_context: 260, openai_max_tokens: 10 },
    });
    const { text, stats } = await previewText({ includeVectorRecall: true, includeCharacterCard: false });
    assert.equal(h.requests.length, 1);
    assert.match(text, /RECALLED[\s\S]*\[Message #0 \| Sera\]\nThe amulet/);
    assert.ok(stats.promptTokens <= 250);
    assert.ok(stats.chatMessages > 0);
});

test('related vectorized lore is activated just before the World Info scan', async t => {
    const entry = { world: 'Lore Book', uid: 7, content: 'The oak is cursed.', vectorized: true };
    globalThis.testLoreEntries = [entry, { ...entry, uid: 8, content: 'Unrelated.' }, { ...entry, uid: 9, vectorized: false }];
    const order = [];
    const h = setup(t, {
        lore: { [`world_${getStringHash('Lore Book')}`]: { hashes: [getStringHash(entry.content)], metadata: [] } },
        getWorldInfoPrompt: async () => { order.push('scan'); return { worldInfoBefore: 'The oak is cursed.' }; },
    });
    h.context.eventSource.on('force', entries => order.push(entries.map(e => e.uid)));
    const { text, stats } = await previewText({ includeVectorRecall: true, includeWorldInfo: true });
    assert.deepEqual(order, [[7], 'scan']);
    assert.match(text, /WORLD INFO ---\n\nThe oak is cursed\./);
    assert.equal(stats.recall.loreEntries, 1);
    assert.deepEqual(h.requests[0].body.collectionIds, [`world_${getStringHash('Lore Book')}`]);
    assert.equal(h.requests[0].body.topK, 5);
});

test('lore without vectors sends no request', async t => {
    const h = setup(t);
    assert.equal(await activateRelatedLore(h.context, 'q', async () => [{ world: 'W', content: 'x', vectorized: false }]), 0);
    assert.equal(h.requests.length, 0);
});

test('a failed vector search still answers and says so', async t => {
    const h = setup(t, { status: 500 });
    const thread = createThread('Test', { includeVectorRecall: true });
    const result = await generateScratchPadResponse('Q', thread.id);
    assert.equal(result.success, true, result.error);
    assert.equal(h.calls.length, 1);
    const stats = formatPromptStats(getThread(thread.id).messages.at(-1).extra.promptStats);
    assert.match(stats.summary, /recall failed/);
    assert.match(stats.detail, /HTTP 500/);
});

test('a thread context size overrides the main one for that thread only', async t => {
    const chat = Array.from({ length: 30 }, (_, i) => ({ is_user: true, name: 'Aria', mes: `line ${i} ${'word '.repeat(10)}` }));
    const h = setup(t, { chat, scratchPad: { chatHistoryLimit: 5 }, chatCompletionSettings: { stream_openai: false, openai_max_context: 200, openai_max_tokens: 50 } });
    const normal = await previewText({});
    const before = structuredClone(h.context.extensionSettings);
    assert.equal(normal.stats.tokenBudget, 150);
    const larger = await previewText({ contextSizeOverride: 5000 });
    assert.equal(larger.stats.tokenBudget, 4950);
    assert.equal(larger.stats.chatMessages, 30, 'the global message limit does not hold it back');

    assert.deepEqual(h.context.extensionSettings, before);
    assert.equal(h.context.chatCompletionSettings.openai_max_context, 200);
    assert.deepEqual(getContextSizeInfo({}), { defaultSize: 200, cap: null });
    await assert.rejects(previewText({ contextSizeOverride: 40 }), /larger than the response length/);
});

test('APIs that always use the main context size cap the override', async t => {
    setup(t, { mainApi: 'kobold', maxContext: 2048, textCompletionSettings: {} });
    assert.deepEqual(getContextSizeInfo({}), { defaultSize: 2048, cap: 2048 });
    assert.equal((await previewText({ contextSizeOverride: 65536 })).stats.tokenBudget, 2048);
});

test('text completion backends receive the thread context size, but other requests do not', async t => {
    const sent = [];
    const h = setup(t, {
        mainApi: 'textgenerationwebui', maxContext: 2048, textCompletionSettings: {},
        generateRaw: async args => {
            const other = { prompt: 'Main chat prompt', truncation_length: 2048, num_ctx: 2048 };
            const ours = { prompt: args.prompt, truncation_length: 2048, num_ctx: 2048 };
            await h.context.eventSource.emit('text-ready', other);
            await h.context.eventSource.emit('text-ready', ours);
            sent.push(other, ours);
            return 'Reply';
        },
    });
    const thread = createThread('Test', { contextSizeOverride: 16384 });
    const result = await generateScratchPadResponse('Q', thread.id);
    assert.equal(result.success, true, result.error);
    assert.deepEqual(sent.map(p => [p.truncation_length, p.num_ctx]), [[2048, 2048], [16384, 16384]]);
    assert.equal(h.listeners.get('text-ready').length, 0, 'the listener is removed');
});

test('long chats are trimmed without recounting after every message', async t => {
    let counts = 0;
    const chat = Array.from({ length: 2000 }, (_, i) => ({ is_user: true, name: 'Aria', mes: `line ${i}` }));
    setup(t, {
        chat, scratchPad: { chatHistoryLimit: 0 },
        getTokenCountAsync: async text => { counts++; return countWords(text); },
        chatCompletionSettings: { stream_openai: false, openai_max_context: 400, openai_max_tokens: 0 },
    });
    const { stats } = await previewText({ includeCharacterCard: false });
    assert.ok(counts < 20, `${counts} counts`);
    assert.ok(stats.promptTokens <= 400 && stats.promptTokens > 380, 'keeps as much history as fits');
});

test('imports keep the new settings only when valid', () => {
    const parse = contextSettings => parseThreadImport(JSON.stringify({ messages: [], contextSettings }), () => 'id')[0].contextSettings;
    assert.equal(parse({ contextSizeOverride: 65536, includeVectorRecall: true }).contextSizeOverride, 65536);
    assert.equal(parse({ includeVectorRecall: true }).includeVectorRecall, true);
    assert.equal(Object.hasOwn(parse({ contextSizeOverride: '9999' }), 'contextSizeOverride'), false);
});
