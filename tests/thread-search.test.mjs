import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/ui/threadList.js', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');

function freeze(value) {
    Object.values(value).forEach(child => { if (child && typeof child === 'object') freeze(child); });
    return Object.freeze(value);
}

function harness({ semanticEnabled = true } = {}) {
    const threads = freeze([
        { id: 'title', name: 'Aurora notes', updatedAt: 1, messages: [] },
        { id: 'current', name: 'Field log', updatedAt: 3, messages: [
            { content: 'Current AURORA sighting', swipes: ['Current AURORA sighting', 'Hidden comet'], current: true },
            { content: 'Older entry', swipes: ['Older entry', 'Off-branch aurora'], current: false },
        ] },
        { id: 'other', name: 'Old log', updatedAt: 2, messages: [
            { content: 'Unselected answer', swipes: ['Unselected answer', 'Distant aurora'], current: false },
        ] },
    ]);
    class Element extends EventTarget {
        constructor() {
            super(); this.children = []; this.className = ''; this.dataset = {}; this.style = {};
            this.classList = {
                contains: name => this.className.split(' ').includes(name),
                toggle: (name, enabled) => { this.className = this.className.split(' ').filter(c => c !== name).concat(enabled ? [name] : []).join(' '); },
            };
        }
        appendChild(child) { this.children.push(child); return child; }
        set innerHTML(_) { this.children = []; }
        setAttribute() {}
        focus() {}
        setSelectionRange() {}
        querySelectorAll(selector) {
            return this.children.flatMap(child => [
                ...(child.classList.contains(selector.slice(1)) ? [child] : []), ...child.querySelectorAll(selector),
            ]);
        }
    }
    const container = new Element();
    const timers = new Map(); let now = 0, nextId = 0, semanticCalls = 0;
    const context = vm.createContext({
        console, Event, AbortController,
        document: { createElement: () => new Element() },
        setTimeout: (callback, delay) => { timers.set(++nextId, { callback, at: now + delay }); return nextId; },
        clearTimeout: id => timers.delete(id),
        getThreads: () => threads,
        getThreadsForCurrentBranch: () => threads.map(thread => ({ ...thread,
            messages: thread.messages.filter(message => message.current),
            branchedMessages: thread.messages.filter(message => !message.current),
        })),
        sortThreadsForDisplay: list => list.sort((a, b) => b.updatedAt - a.updatedAt),
        getCurrentChatLength: () => 20,
        createBranchFilter: () => message => message.current,
        getThreadActivityTime: thread => thread.updatedAt,
        isPinnedMode: () => false,
        isSemanticSearchEnabled: () => semanticEnabled,
        searchThreadsSemantic: async () => { semanticCalls++; return []; },
        resetQueryCache() {},
        Icons: {}, SillyTavern: { libs: {} },
        createButton: () => new Element(),
        renderItem: (thread, options) => Object.assign(new Element(), { threadId: thread.id, options }),
    });
    vm.runInContext(`${source}\ncreateThreadItem = (thread, options) => renderItem(thread, options);`, context);
    const run = code => vm.runInContext(code, context);
    context.container = container;
    run('renderThreadList(container)');
    return {
        threads, container, context, run,
        get cache() { return run('searchIndexCache'); },
        get semanticCalls() { return semanticCalls; },
        get pendingTimers() { return timers.size; },
        get results() {
            return container.querySelectorAll('.sp-thread-list')[0].children
                .map(item => [item.threadId, item.options]);
        },
        input(value) {
            const input = container.querySelectorAll('.sp-thread-search-input')[0];
            input.value = value; input.dispatchEvent(new Event('input'));
        },
        mode(mode) {
            container.querySelectorAll('.sp-search-mode-btn').find(button => button.dataset.mode === mode)
                .dispatchEvent(new Event('click'));
        },
        advance(ms = 180) {
            const until = now + ms;
            for (;;) {
                const due = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (!due || due[1].at > until) break;
                now = due[1].at; timers.delete(due[0]); due[1].callback();
            }
            now = until;
        },
    };
}

test('keyword typing reuses indexes and cancels a pending empty-query cleanup', () => {
    const h = harness();
    h.input('aur'); h.advance();
    assert.equal(h.cache.size, h.threads.length);
    const indexes = [...h.cache.values()];
    h.input('aurora'); h.advance();
    assert.deepEqual([...h.cache.values()], indexes);
    indexes.forEach((index, i) => assert.equal([...h.cache.values()][i], index));

    h.input(''); h.advance(179);
    assert.equal(h.cache.size, h.threads.length, 'keep indexes until the browse debounce settles');
    h.input('aurora'); h.advance(1);
    assert.equal(h.cache.size, h.threads.length, 'resuming typing cancels the pending browse render');
    h.advance(179);
    indexes.forEach((index, i) => assert.equal([...h.cache.values()][i], index));
});

for (const clearedQuery of ['', '  \t ']) {
    test(`settled ${JSON.stringify(clearedQuery)} query releases indexes and rebuilds identical results`, () => {
        const h = harness();
        const beforeData = JSON.stringify(h.threads);
        const queries = ['aurora', 'hidden comet', 'distant aurora', 'not present'];
        const beforeResults = queries.map(query => { h.input(query); h.advance(); return JSON.stringify(h.results); });
        const beforeIndex = [...h.cache.values()][0];
        const ranked = JSON.parse(beforeResults[0]);
        assert.deepEqual(ranked.map(([id, options]) => [id, options.matchType, options.branchLabel]), [
            ['title', 'Title', 'Current branch'],
            ['current', 'Message', 'Current branch'],
            ['other', 'Message', 'Other branch'],
        ]);
        assert.equal(ranked[2][1].previewText, 'Distant aurora', 'find unselected off-branch swipes');

        h.input(clearedQuery); h.advance();
        assert.equal(h.cache.size, 0);
        assert.equal(JSON.stringify(h.threads), beforeData, 'canonical titles, messages and every swipe survive');
        const afterResults = queries.map(query => { h.input(query); h.advance(); return JSON.stringify(h.results); });
        assert.deepEqual(afterResults, beforeResults, 'preserve ordering, snippets, match types and branch labels');
        assert.notEqual([...h.cache.values()][0], beforeIndex, 'rebuild indexes on returning to keyword search');
    });
}

test('switching to semantic search releases the lexical index and returning rebuilds it', async () => {
    const h = harness();
    h.input('aurora'); h.advance();
    const beforeResults = JSON.stringify(h.results), beforeData = JSON.stringify(h.threads);
    assert.equal(h.cache.size, 3);
    h.mode('semantic');
    assert.equal(h.cache.size, 0);
    assert.equal(h.semanticCalls, 1);
    await Promise.resolve();
    h.mode('text');
    assert.equal(h.cache.size, 3);
    assert.equal(JSON.stringify(h.results), beforeResults);
    assert.equal(JSON.stringify(h.threads), beforeData);
});

test('unavailable semantic mode leaves an active keyword index warm', () => {
    const h = harness({ semanticEnabled: false });
    h.input('aurora'); h.advance();
    const beforeIndex = [...h.cache.values()][0];
    h.mode('semantic');
    assert.equal(h.semanticCalls, 0);
    assert.equal([...h.cache.values()][0], beforeIndex);
});

test('view disposal and chat reset release indexes and cancel pending keyword work', () => {
    for (const reset of ['container.dispatchEvent(new Event("sp-thread-list-dispose"))', 'resetThreadListState()']) {
        const h = harness();
        h.input('aurora'); h.advance();
        assert.equal(h.cache.size, 3);
        h.input('comet');
        h.run(reset);
        assert.equal(h.cache.size, 0);
        assert.equal(h.pendingTimers, 0);
        h.advance();
        assert.equal(h.cache.size, 0, 'a disposed view cannot repopulate the cache');
    }
});
