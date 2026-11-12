import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { regexMock, regex_placement } from './helpers/regex-engine.mjs';
import { getPromptChat } from '../src/contextSources.js';
import { buildPromptPreview, generateScratchPadResponse, generateSwipe } from '../src/generation.js';
import { createThread, updateThreadContextSettings } from '../src/storage.js';

afterEach(() => { delete globalThis.swipeLinkedUserEditGetUserText; });

function setup(settings = {}, threadSettings = {}) {
    regexMock.reset();
    const calls = [];
    const context = {
        chatId: 'chat', getCurrentChatId() { return this.chatId; },
        chat: [
            { is_user: true, name: 'Player', mes: 'CANONICAL', swipe_id: 0, swipes: ['CANONICAL', 'USER_ALTERNATIVE'] },
            { is_user: false, name: 'Bot', mes: 'AI_OLDER', swipe_id: 0, swipes: ['AI_OLDER', 'AI_LATEST'] },
        ],
        chatMetadata: {}, characters: [], characterId: 0, name1: 'Player', mainApi: 'openai',
        chatCompletionSettings: { stream_openai: false },
        extensionSettings: { scratchPad: { useStandardGeneration: true, oocSystemPrompt: 'Answer.', ...settings } },
        saveMetadata: async () => {}, saveSettingsDebounced() {}, substituteParams: text => text,
        generateRaw: async args => { calls.push(args); return 'Answer'; },
        sendGenerationRequest: async (_type, args) => { calls.push(args); return { choices: [{ message: { content: 'Answer' } }] }; },
        extractMessageFromData: data => data.choices[0].message.content,
    };
    globalThis.SillyTavern = { getContext: () => context };
    globalThis.window = {};
    const resolved = new Map([[context.chat[0], 'LINKED_OLDER']]);
    globalThis.swipeLinkedUserEditGetUserText = (message, index) => {
        assert.equal(context.chat[index], message, 'the bridge receives the live message and original index');
        return resolved.get(message) ?? null;
    };
    const thread = createThread('Context', { includeCharacterCard: false, includePersona: false, ...threadSettings });
    thread.titled = true;
    const text = args => Array.isArray(args.prompt)
        ? args.prompt.map(message => message.content).join('\n')
        : args.messages ? args.messages.map(message => message.content).join('\n') : `${args.systemPrompt}\n${args.prompt}`;
    return {
        context, calls, thread, resolved, last: () => text(calls.at(-1)),
        async preview() { return (await buildPromptPreview(thread.id, 'Question')).messages.map(m => m.content).join('\n'); },
        async ask() {
            const result = await generateScratchPadResponse('Question', thread.id);
            assert.equal(result.success, true, result.error);
        },
    };
}

for (const useStandardGeneration of [true, false]) for (const useMultiMessageFormat of [true, false]) {
    test(`selected linked text reaches preview and requests (standard=${useStandardGeneration}, multi=${useMultiMessageFormat})`, async () => {
        const h = setup({ useStandardGeneration, useMultiMessageFormat });
        const original = structuredClone(h.context.chat);
        assert.match(await h.preview(), /\[Message #0 \| Player\]\nLINKED_OLDER/);
        assert.deepEqual(h.context.chat, original, 'preview preserves the chat');
        await h.ask();
        assert.match(h.last(), /\[Message #0 \| Player\]\nLINKED_OLDER/);
        assert.doesNotMatch(h.last(), /CANONICAL|USER_ALTERNATIVE/);
        assert.equal(h.context.chat[0].mes, 'CANONICAL');
        assert.deepEqual(h.context.chat[0].swipes, original[0].swipes);
    });
}

test('prompt view falls back without the bridge, retains empty overrides, and leaves hidden messages alone', async () => {
    const h = setup();
    const chat = h.context.chat;
    const original = structuredClone(chat);
    assert.notEqual(getPromptChat(chat)[0], chat[0]);
    assert.equal(getPromptChat(chat)[1], chat[1]);
    h.resolved.set(chat[0], '');
    assert.equal(getPromptChat(chat)[0].mes, '');
    assert.doesNotMatch(await h.preview(), /CANONICAL|LINKED_OLDER/);
    h.resolved.set(chat[0], 'LINKED_OLDER');
    chat[0].is_system = true;
    assert.equal(getPromptChat(chat)[0], chat[0]);
    delete chat[0].is_system;
    delete globalThis.swipeLinkedUserEditGetUserText;
    assert.equal(getPromptChat(chat), chat);
    assert.match(await h.preview(), /CANONICAL/);
    assert.deepEqual(chat, original);
});

test('history ranges still resolve a linked turn from replies outside the range and apply full-chat regex depth', async () => {
    const h = setup({}, { chatHistoryRangeMode: 'start_to', chatHistoryRangeEnd: 1 });
    regexMock.process = (text, _placement, { depth }) => `${depth}:${text.replace('LINKED', 'PROCESSED')}`;
    const prompt = await h.preview();
    assert.match(prompt, /\[Message #0 \| Player\]\n1:PROCESSED_OLDER/);
    assert.doesNotMatch(prompt, /CANONICAL|AI_OLDER/);
    assert.deepEqual(regexMock.calls.map(({ text, placement, options }) => [text, placement, options.depth]),
        [['LINKED_OLDER', regex_placement.USER_INPUT, 1]]);
});

test('swipe comparisons replace the selected user text but preserve identical unselected alternatives', async () => {
    const h = setup({}, { swipeContextMode: 'both' });
    h.context.chat[0].swipes.push('CANONICAL');
    const before = structuredClone(h.context.chat);
    const prompt = await h.preview();
    assert.match(prompt, /\[Message #0 \| Player\]\nLINKED_OLDER/);
    assert.match(prompt, /Swipe 1 \(currently selected\): see Message #0/);
    assert.match(prompt, /Swipe 2:\nUSER_ALTERNATIVE/);
    assert.match(prompt, /Swipe 3:\nCANONICAL/);
    assert.match(prompt, /Swipe 2:\nAI_LATEST/);
    assert.deepEqual(h.context.chat, before);
});

test('World Info scans selected user text and context notices track subsequent changes', async () => {
    const h = setup({}, { includeWorldInfo: true });
    const scans = [];
    h.context.getWorldInfoPrompt = async chat => { scans.push(chat); return {}; };
    await h.ask();
    assert.ok(scans[0].some(line => line.includes('LINKED_OLDER')));
    assert.ok(scans[0].every(line => !line.includes('CANONICAL')));
    assert.match(await h.preview(), /Unchanged: Included main-chat messages/);
    h.resolved.set(h.context.chat[0], 'MANUAL_OVERRIDE');
    const preview = await h.preview();
    assert.match(preview, /Changed: Message #0/);
    assert.match(preview, /\[Message #0 \| Player\]\nMANUAL_OVERRIDE/);
    await h.ask();
    assert.match(await h.preview(), /Unchanged: Included main-chat messages/);
});

test('Scratchpad regeneration reads the newly selected text again', async () => {
    const h = setup();
    await h.ask();
    h.resolved.set(h.context.chat[0], 'NEW_SELECTION');
    const reply = h.thread.messages.find(message => message.role === 'assistant');
    const result = await generateSwipe(h.thread.id, reply.id);
    assert.equal(result.success, true, result.error);
    assert.match(h.last(), /\[Message #0 \| Player\]\nNEW_SELECTION/);
    assert.equal(h.context.chat[0].mes, 'CANONICAL');
});

test('connection profiles receive the same selected user text', async () => {
    const h = setup({ useAlternativeApi: true, connectionProfileId: 'profile' });
    h.context.extensionSettings.connectionManager = { profiles: [{ id: 'profile', name: 'Profile', api: 'openai' }] };
    const profileRequests = [];
    h.context.ConnectionManagerRequestService = {
        isProfileSupported: () => true,
        sendRequest: async (_id, messages) => { profileRequests.push(messages); return { content: 'Answer' }; },
    };
    await h.ask();
    assert.equal(profileRequests.length, 1);
    assert.match(profileRequests[0].map(message => message.content).join('\n'), /\[Message #0 \| Player\]\nLINKED_OLDER/);
    assert.equal(h.calls.length, 0);
});

test('Card Only mode omits linked chat text', async () => {
    const h = setup({}, { characterCardOnly: true });
    const resolver = globalThis.swipeLinkedUserEditGetUserText;
    globalThis.swipeLinkedUserEditGetUserText = () => assert.fail('Card Only does not read main-chat context');
    assert.doesNotMatch(await h.preview(), /CANONICAL|LINKED_OLDER|AI_OLDER/);
    globalThis.swipeLinkedUserEditGetUserText = resolver;
    updateThreadContextSettings(h.thread.id, { characterCardOnly: false });
    assert.match(await h.preview(), /LINKED_OLDER/);
});
