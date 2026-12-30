import test from 'node:test';
import assert from 'node:assert/strict';
import { regexMock } from './helpers/regex-engine.mjs';
import {
    cancelGeneration, editUserMessageAndRegenerate, generateGeneralAskResponse, generateRawPromptResponse,
    generateScratchPadResponse, generateSwipe, isGenerationActive, retryMessage,
} from '../src/generation.js';
import { addMessage, createThread, getThread, saveMetadata } from '../src/storage.js';

const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
// Fail instead of hanging when a cancelled request waits for something it shouldn't
const promptly = promise => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Cancel did not settle promptly')), 500)),
]);

/**
 * Mimics SillyTavern's save lock: one save at a time, and a save that waits too
 * long for the lock is dropped without an error. Every save stays open until
 * finishSave(), then `disk` holds what the chat file would contain.
 */
function setup(overrides = {}, { lockTimeout = 20, holdSaves = true } = {}) {
    regexMock.reset();
    const h = { disk: null, writes: 0, dropped: 0, requests: [], holdSaves };
    let current = null;
    h.context = {
        chatMetadata: {}, chat: [], characters: [], characterId: 0, mainApi: 'openai',
        extensionSettings: { scratchPad: { useStandardGeneration: true, oocSystemPrompt: 'OOC' } },
        chatCompletionSettings: { stream_openai: false },
        saveSettingsDebounced() {}, substituteParams: text => text,
        async saveMetadata() {
            for (let waited = 0; current; waited++) {
                if (waited >= lockTimeout) { h.dropped++; return; }
                await new Promise(resolve => setTimeout(resolve, 1));
            }
            const snapshot = structuredClone(h.context.chatMetadata.scratchPad);
            if (h.holdSaves) {
                current = deferred();
                try { await current.promise; } finally { current = null; }
            }
            h.disk = snapshot;
            h.writes++;
        },
        generateRaw: async args => { h.requests.push(args); return 'Reply'; },
        ...overrides,
    };
    h.finishSave = async () => { current?.resolve(); await settle(); };
    h.failSave = async error => { current?.reject(error); await settle(); };
    h.saving = () => current !== null;
    h.saved = thread => h.disk?.threads.find(item => item.id === thread.id)?.messages.map(m => [m.role, m.content, m.status]);
    globalThis.SillyTavern = { getContext: () => h.context };
    globalThis.window = {};
    return h;
}

const starters = {
    message: thread => generateScratchPadResponse('Question', thread.id),
    'general ask': thread => generateGeneralAskResponse('Question', thread.id),
    'raw prompt': thread => generateRawPromptResponse('Question', thread.id),
    edit(thread) {
        const user = addMessage(thread.id, 'user', 'Original');
        addMessage(thread.id, 'assistant', 'Old reply');
        return editUserMessageAndRegenerate(thread.id, user.id, 'Question');
    },
    retry(thread) {
        addMessage(thread.id, 'user', 'Question');
        const failed = addMessage(thread.id, 'assistant', '', 'failed');
        return retryMessage(thread.id, failed.id);
    },
};

for (const [name, start] of Object.entries(starters)) {
    test(`cancelling a ${name} during its first save never contacts the model`, async () => {
        const h = setup();
        const thread = createThread('Early cancel');
        const task = start(thread);
        await settle();
        assert.equal(h.saving(), true);

        assert.equal(cancelGeneration(), true);
        assert.deepEqual(await promptly(task), { success: false, cancelled: true });
        assert.equal(isGenerationActive(), false);
        assert.deepEqual(thread.messages.map(m => [m.role, m.content]), [['user', 'Question']], 'the question is kept');

        // Outlast the host's lock, which would drop a competing cleanup save
        await new Promise(resolve => setTimeout(resolve, 60));
        await h.finishSave();
        await h.finishSave();
        assert.deepEqual(h.saved(thread), [['user', 'Question', 'complete']], 'the pending reply is removed from disk');
        assert.equal(h.dropped, 0);
        assert.equal(h.requests.length, 0);
    });

    test(`cancelling a ${name} while the model replies does not wait for the cleanup save`, async () => {
        const reached = deferred();
        const h = setup({ generateRaw: () => { reached.resolve(); return new Promise(() => {}); } }, { holdSaves: false });
        const thread = createThread('Slow cleanup');
        const task = start(thread);
        await reached.promise;
        h.holdSaves = true;

        assert.equal(cancelGeneration(), true);
        assert.equal((await promptly(task)).cancelled, true);
        await settle();
        assert.equal(h.saving(), true, 'the cleanup is still being written');
        assert.equal(isGenerationActive(), false);
        await h.finishSave();
        assert.deepEqual(h.saved(thread), [['user', 'Question', 'complete']]);
    });
}

test('cancelling a swipe during its save restores the previous reply without contacting the model', async () => {
    const h = setup();
    const thread = createThread('Swipe');
    addMessage(thread.id, 'user', 'Question');
    const reply = addMessage(thread.id, 'assistant', 'First reply');
    const task = generateSwipe(thread.id, reply.id);
    await settle();
    assert.equal(reply.status, 'pending');

    assert.equal(cancelGeneration(), true);
    assert.equal((await promptly(task)).cancelled, true);
    assert.deepEqual([reply.status, reply.content, reply.swipes], ['complete', 'First reply', ['First reply']]);
    await h.finishSave();
    await h.finishSave();
    assert.deepEqual(h.saved(thread).at(-1), ['assistant', 'First reply', 'complete']);
    assert.equal(h.requests.length, 0);
});

test('cancelling a swipe while the model replies does not wait for the cleanup save', async () => {
    const reached = deferred();
    const h = setup({ generateRaw: () => { reached.resolve(); return new Promise(() => {}); } }, { holdSaves: false });
    const thread = createThread('Swipe');
    addMessage(thread.id, 'user', 'Question');
    const reply = addMessage(thread.id, 'assistant', 'First reply');
    const task = generateSwipe(thread.id, reply.id);
    await reached.promise;
    h.holdSaves = true;
    cancelGeneration();
    assert.equal((await promptly(task)).cancelled, true);
    assert.deepEqual(reply.swipes, ['First reply']);
    await settle();
    assert.equal(h.saving(), true);
    await h.finishSave();
});

for (const kind of ['message', 'swipe']) {
    test(`cancelling a ${kind} while its prompt is being built never contacts the model`, async () => {
        const building = deferred();
        const release = deferred();
        const h = setup({
            getWorldInfoPrompt: async () => { building.resolve(); await release.promise; return {}; },
        }, { holdSaves: false });
        const thread = createThread('Prompt', { includeWorldInfo: true });
        let reply = null;
        if (kind === 'swipe') {
            addMessage(thread.id, 'user', 'Question');
            reply = addMessage(thread.id, 'assistant', 'First reply');
        }
        const task = reply ? generateSwipe(thread.id, reply.id) : generateScratchPadResponse('Question', thread.id);
        await promptly(building.promise);

        assert.equal(cancelGeneration(), true);
        assert.equal((await promptly(task)).cancelled, true);
        release.resolve();
        await settle();
        assert.equal(h.requests.length, 0);
        assert.deepEqual(thread.messages.map(m => m.content), reply ? ['Question', 'First reply'] : ['Question']);
        if (reply) assert.deepEqual(reply.swipes ?? ['First reply'], ['First reply']);
    });
}

test('a message sent right after Cancel is saved even when the cleanup save is slow', async () => {
    const reached = deferred();
    const h = setup({ generateRaw: () => { reached.resolve(); return new Promise(() => {}); } }, { holdSaves: false });
    const thread = createThread('Resend');
    const first = generateScratchPadResponse('First', thread.id);
    await reached.promise;
    h.holdSaves = true;
    cancelGeneration();
    await promptly(first);

    h.context.generateRaw = async args => { h.requests.push(args); return 'Second reply'; };
    const second = generateScratchPadResponse('Second', thread.id);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.requests.length, 0, 'the request waits until the question is saved');
    await h.finishSave(); // cleanup
    assert.equal(h.saving(), true);
    h.holdSaves = false;
    await h.finishSave(); // question and pending reply
    assert.equal((await promptly(second)).success, true);
    assert.equal(h.dropped, 0);
    assert.deepEqual(h.saved(thread), [['user', 'First', 'complete'], ['user', 'Second', 'complete'], ['assistant', 'Second reply', 'complete']]);
});

test('a resend can itself be cancelled while it waits for the cleanup save', async () => {
    const h = setup();
    const thread = createThread('Twice');
    const first = generateScratchPadResponse('First', thread.id);
    await settle();
    cancelGeneration();
    await promptly(first);
    const second = generateScratchPadResponse('Second', thread.id);
    await settle();
    assert.equal(cancelGeneration(), true);
    assert.equal((await promptly(second)).cancelled, true);
    h.holdSaves = false;
    await h.finishSave();
    await saveMetadata();
    assert.deepEqual(h.saved(thread), [['user', 'First', 'complete'], ['user', 'Second', 'complete']]);
    assert.equal(h.requests.length, 0);
});

test('the cleanup save is skipped once another chat is open', async () => {
    const h = setup();
    const thread = createThread('Old chat');
    const task = generateScratchPadResponse('Question', thread.id);
    await settle();
    cancelGeneration();
    await promptly(task);
    h.context.chatMetadata = {}; // the host is loading the next chat
    await h.finishSave();
    assert.equal(h.writes, 1, 'only the save that was already running is written');
    assert.equal(h.saving(), false);
    assert.equal(getThread(thread.id), null);
});

test('a failed cleanup save is reported without blocking later saves', async () => {
    const reached = deferred();
    const h = setup({ generateRaw: () => { reached.resolve(); return new Promise(() => {}); } }, { holdSaves: false });
    const thread = createThread('Failed save');
    const task = generateScratchPadResponse('Question', thread.id);
    await reached.promise;
    h.holdSaves = true;
    cancelGeneration();
    await promptly(task);
    await settle();
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
        await h.failSave(new Error('disk full'));
    } finally { console.error = originalError; }
    assert.equal(errors.length, 1);
    h.holdSaves = false;
    await promptly(saveMetadata());
    assert.deepEqual(h.saved(thread), [['user', 'Question', 'complete']]);
});

test('Cancel after the reply arrived keeps the reply and reports nothing to cancel', async () => {
    const h = setup({}, { holdSaves: false });
    h.context.generateRaw = async () => { h.holdSaves = true; return 'Finished reply'; };
    const thread = createThread('Late cancel');
    const task = generateScratchPadResponse('Question', thread.id);
    await settle();
    assert.equal(h.saving(), true, 'the finished reply is being saved');
    assert.equal(cancelGeneration(), false);
    await h.finishSave();
    assert.equal((await promptly(task)).success, true);
    assert.equal(thread.messages.at(-1).content, 'Finished reply');
});

test('Cancel does not wait for a transport that ignores its abort signal', async () => {
    const waiting = deferred();
    const resume = deferred();
    setup({
        extensionSettings: { scratchPad: { useStandardGeneration: false } },
        chatCompletionSettings: { stream_openai: true, chat_completion_source: 'openai' },
        getChatCompletionModel: () => 'model',
        ChatCompletionService: {
            presetToGeneratePayload: async (_, __, payload) => payload,
            sendRequest: async () => async function* () {
                yield { text: 'Partial', state: {} };
                waiting.resolve();
                await resume.promise;
                yield { text: 'Partial and late', state: {} };
            },
        },
    }, { holdSaves: false });
    const thread = createThread('Stubborn');
    const tokens = [];
    const task = generateScratchPadResponse('Question', thread.id, text => tokens.push(text));
    await waiting.promise;
    cancelGeneration();
    assert.equal((await promptly(task)).cancelled, true);
    resume.resolve();
    await settle();
    assert.deepEqual(tokens, ['Partial'], 'nothing streams after Cancel');
    assert.deepEqual(thread.messages.map(m => m.role), ['user']);
});
