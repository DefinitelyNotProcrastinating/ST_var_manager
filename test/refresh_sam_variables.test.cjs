const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'sam_state_manager.js'), 'utf8');

function makeRuntime(chat, baseStatic = { gold: 1 }, options = {}) {
    const localVariables = {};
    const messageWrites = [];
    const doc = { readyState: 'loading', addEventListener() {}, removeEventListener() {} };
    const win = { document: doc };
    win.top = win;
    const context = {
        chat,
        characterId: 0,
        characters: [{ data: { extensions: { world: 'character-world' } } }],
        loadWorldInfo: async () => ({ entries: { 0: { comment: '__SAM_base_data__', content: JSON.stringify(baseStatic) } } }),
        variables: { local: { get: key => localVariables[key] } },
        substituteParamsExtended: (template, values) => Object.entries(values).reduce(
            (text, [key, value]) => text.replace(new RegExp(`{{${key}}}`, 'gi'), () => (
                typeof value === 'function' ? value() : value
            )), template,
        ),
        ConnectionManagerRequestService: {
            sendRequest: options.sendRequest || (async () => '<JSONPatch>[]</JSONPatch>'),
        },
    };
    const lodash = {
        cloneDeep: value => structuredClone(value),
        isEqual: (left, right) => JSON.stringify(left) === JSON.stringify(right),
        merge(target, ...sources) {
            for (const sourceValue of sources) {
                for (const [key, value] of Object.entries(sourceValue || {})) {
                    if (value && typeof value === 'object' && !Array.isArray(value)) {
                        target[key] = this.merge(target[key] && typeof target[key] === 'object' ? target[key] : {}, value);
                    } else {
                        target[key] = structuredClone(value);
                    }
                }
            }
            return target;
        },
        get(object, keys) { return keys.reduce((value, key) => value?.[key], object); },
        set(object, keys, value) {
            const parts = Array.isArray(keys) ? keys : keys.split('.');
            let current = object;
            for (const part of parts.slice(0, -1)) current = current[part] ??= {};
            current[parts.at(-1)] = value;
            return object;
        },
        unset(object, keys) {
            const parts = Array.isArray(keys) ? keys : keys.split('.');
            const parent = parts.slice(0, -1).reduce((value, key) => value?.[key], object);
            if (parent) delete parent[parts.at(-1)];
        },
    };
    const injected = source.replace(
        '    const startup = () => { initSAM(); };',
        `    window.__samTest = {
        dispatcher,
        queuePendingRefresh,
        regenerateLatestVariableUpdate,
        getSettings: () => samSettings,
        bindSummaryPanel: panel => { k.contentArea = { firstElementChild: panel }; UI_STATE.activeTab = "SUMMARY"; bindPanelEvents(); },
        setState: state => { curr_state = state; },
        setUpdateMode: mode => { samSettings.update_mode = mode; },
        renderUpdateHtml: () => { k.contentArea = { innerHTML: "", firstElementChild: null }; UI_STATE.activeTab = "UPDATE"; renderTabContent(); return k.contentArea.innerHTML; },
        enableIndependent: () => { go_flag = true; samSettings.update_mode = "independent"; samSettings.independent_update.connection_profile_id = "test-profile"; },
        bindDataPanel: panel => { go_flag = true; k.contentArea = { firstElementChild: panel }; UI_STATE.activeTab = "DATA"; bindPanelEvents(); },
        openDataPanel: container => { go_flag = true; k.contentArea = container; UI_STATE.activeTab = "DATA"; UI_STATE.panelOpen = true; renderTabContent(); },
        requestRefresh: handlers.handleRefreshSamVariables,
        serialize_db,
    };\n    const startup = () => { initSAM(); };`,
    );
    assert.notEqual(injected, source, 'test hook insertion point must exist');
    vm.runInNewContext(injected, {
        window: win,
        document: doc,
        navigator: { userAgent: 'Node test' },
        SillyTavern: { getContext: () => context },
        tavern_events: {},
        _: lodash,
        $: () => {},
        toastr: { warning() {}, error() {}, success() {}, info() {}, ...options.toastr },
        getWorldbook: async () => options.worldbookEntries ?? [{ name: '[update_rule] test', content: 'Update gold according to the reply.' }],
        eventEmit() {},
        generateRaw: options.generateRaw,
        structuredClone,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        console,
        updateVariablesWith: async callback => {
            const result = callback(localVariables);
            if (options.afterVariables) await options.afterVariables();
            return result;
        },
        setChatMessages: async messages => {
            messageWrites.push(messages);
            if (options.failMessageWrite?.(messageWrites.length)) throw new Error('test message write failure');
        },
    });
    return { sam: win.__samTest, localVariables, messageWrites, context };
}

test('L2 requests and Debug previews include the selected worldbook entries once', async t => {
    const worldbookEntries = [
        { name: '[important_setting] include', content: 'included-setting-body' },
        { name: '[important_setting] [skip] exclude', content: 'excluded-setting-body' },
        { name: 'ordinary', content: 'ordinary-setting-body' },
    ];
    const cases = [
        { name: 'all with default template', mode: 'all', roles: ['user', 'user', 'user'] },
        { name: 'selective with repeated macro', mode: 'selective', roles: ['user', null, null],
            template: '{{WORLDBOOK_CONTENT}}\n{{worldbook_content}}\n{{chat_content}}' },
        { name: 'selective without macro', mode: 'selective', roles: ['system', null, null],
            template: '{{chat_content}}' },
        { name: 'off with default template', mode: 'off', roles: [null, null, null] },
    ];

    for (const { name, mode, roles, template } of cases) {
        await t.test(name, async () => {
            const requests = [];
            const runtime = makeRuntime([{ is_user: false, name: 'AI', mes: '原始消息' }], {}, {
                worldbookEntries,
                generateRaw: async ({ ordered_prompts }) => {
                    requests.push(ordered_prompts);
                    return '已总结';
                },
            });
            runtime.sam.enableIndependent();
            const settings = runtime.sam.getSettings();
            Object.assign(settings.summary_worldbook, { mode, exclude_keywords: '[skip]' });
            if (template) settings.summary_prompt = template;

            const elements = new Map();
            const panel = {
                querySelector(selector) {
                    if (!elements.has(selector)) elements.set(selector, { style: {}, closest: () => null });
                    return elements.get(selector);
                },
                querySelectorAll: () => [],
            };
            runtime.sam.bindSummaryPanel(panel);
            await panel.querySelector('#btn_show_summary_prompt').onclick();
            assert.equal(requests.length, 0);
            await panel.querySelector('#btn_run_summary').onclick();
            assert.equal(requests.length, 1);
            assert.equal(runtime.localVariables.SAM_data.summary_progress, 1);

            const [messages] = requests;
            for (const [index, { content }] of worldbookEntries.entries()) {
                const expectedRole = roles[index];
                const matchingMessages = Array.from(messages).filter(message => message.content.includes(content));
                assert.deepEqual(matchingMessages.map(message => message.role), expectedRole ? [expectedRole] : []);
                if (expectedRole) assert.equal(matchingMessages[0].content.split(content).length, 2);
            }
            assert.equal(panel.querySelector('#debug_prompt_area').value,
                messages.map(message => `[${message.role.toUpperCase()}]\n${message.content}`).join('\n\n'));
        });
    }
});

function editData(sam, state) {
    const button = {};
    const area = { value: JSON.stringify(state) };
    sam.bindDataPanel({
        querySelector: selector => ({ '#btn_commit_data': button, '#data_json_area': area })[selector],
        querySelectorAll: () => [],
    });
    return button;
}

test('one data panel save survives a refresh between variable and message writes', async () => {
    const chat = [{ is_user: false, mes: '剧情\n<JSONPatch>[{"op":"inc","path":"/gold","value":3}]</JSONPatch>\n<SAMCheckpoint>{"static":{"gold":4}}</SAMCheckpoint>' }];
    const successes = [];
    let refresh = true;
    const { sam, localVariables, messageWrites } = makeRuntime(chat, {}, {
        afterVariables: () => {
            if (!refresh) return;
            refresh = false;
            return sam.dispatcher('REFRESH_SAM_VARIABLES');
        },
        toastr: { success: message => successes.push(message) },
    });
    localVariables.otherScript = '保留';
    const button = editData(sam, { static: { gold: 20 } });
    await button.onclick();
    assert.equal(successes.length, 1);
    assert.equal(localVariables.SAM_data.static.gold, 20);
    assert.equal(JSON.parse(sam.serialize_db()).gold, 20);
    assert.equal(messageWrites.length, 1);
    assert.match(chat[0].mes, /剧情\n<JSONPatch>/);
    assert.doesNotMatch(chat[0].mes, /<SAMCheckpoint>/);
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data.static.gold, 20);
    assert.equal(localVariables.otherScript, '保留');
});

test('data panel does not save a draft into a changed chat or swipe', async () => {
    for (const changeChat of [true, false]) {
        const chat = [{ is_user: false, mes: '原文', swipe_id: 0 }];
        const successes = [];
        const { sam, context, localVariables, messageWrites } = makeRuntime(chat, {}, {
            toastr: { success: message => successes.push(message) },
        });
        const saving = editData(sam, { static: { gold: 20 } }).onclick();
        if (changeChat) context.chat = [{ is_user: false, mes: '新聊天' }];
        else chat[0].swipe_id++;
        await saving;
        assert.equal(successes.length, 0);
        assert.equal(localVariables.SAM_data, undefined);
        assert.equal(messageWrites.length, 0);
        assert.equal(chat[0].mes, '原文');
    }
});

test('data panel save waits for an earlier refresh and updates the visible editor', async () => {
    let notifyStarted, release;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    const chat = [{ is_user: false, mes: '原文' }];
    const { sam, localVariables, messageWrites } = makeRuntime(chat, { gold: 1 }, {
        afterVariables: () => { notifyStarted(); return waiting; },
    });
    let button, editor;
    const container = {
        set innerHTML(html) {
            button = {};
            const encoded = html.match(/id="data_json_area"[^>]*>([\s\S]*?)<\/textarea>/)[1];
            editor = { value: encoded.replaceAll('&quot;', '"') };
            this.firstElementChild = {
                querySelector: selector => ({ '#btn_commit_data': button, '#data_json_area': editor })[selector],
                querySelectorAll: () => [],
            };
        },
    };
    sam.openDataPanel(container);
    await sam.requestRefresh();
    await started;
    editor.value = '{"static":{"gold":20}}';
    const saving = button.onclick();
    await button.onclick();
    release();
    await saving;
    assert.equal(messageWrites.length, 1);
    assert.equal(localVariables.SAM_data.static.gold, 20);
    assert.equal(JSON.parse(editor.value).static.gold, 20);
});

test('data panel does not leave a failed save in memory or in the message', async () => {
    const chat = [{ is_user: false, mes: '原文' }];
    const { sam, localVariables } = makeRuntime(chat, { gold: 1 }, { failMessageWrite: n => n === 1 });
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    const button = editData(sam, { static: { gold: 20 } });
    await button.onclick();
    assert.equal(chat[0].mes, '原文');
    assert.equal(localVariables.SAM_data.static.gold, 1);
    assert.equal(JSON.parse(sam.serialize_db()).gold, 1);
    await button.onclick();
    assert.equal(localVariables.SAM_data.static.gold, 20);
});

test('data panel rejects edits while busy and handles a chat without an AI reply', async () => {
    const { sam, localVariables, messageWrites } = makeRuntime([{ is_user: true, mes: '开场' }]);
    const button = editData(sam, { static: { gold: 20 } });
    for (const state of ['AWAIT_GENERATION', 'PROCESSING', 'SUMMARIZING']) {
        sam.setState(state);
        await button.onclick();
        assert.equal(localVariables.SAM_data, undefined);
    }
    sam.setState('IDLE');
    await button.onclick();
    assert.equal(localVariables.SAM_data.static.gold, 20);
    assert.equal(messageWrites.length, 0);
});

test('summary edits use the same commit path without replacing static variables', async () => {
    const chat = [{ is_user: false, mes: '原文' }];
    const { sam, localVariables } = makeRuntime(chat);
    const data = { static: { gold: 20 }, responseSummary: { L2: [{ content: '原摘要' }] }, summary_progress: 1 };
    await editData(sam, data).onclick();
    const button = {};
    sam.bindSummaryPanel({
        querySelector: selector => selector === '#btn_commit_data' ? button : { closest: () => null },
        querySelectorAll: selector => selector === '.sam_summary_display textarea'
            ? [{ dataset: { level: 'L2', idx: '0' }, value: '新摘要' }] : [],
    });
    await button.onclick();
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data.responseSummary.L2[0].content, '新摘要');
    assert.equal(localVariables.SAM_data.summary_progress, 1);
    assert.equal(localVariables.SAM_data.static.gold, 20);
    assert.equal(chat[0].mes.match(/data_block_end/g).length, 1);
});

test('broadcast rebuilds from latest checkpoint and replays later patch', async () => {
    const chat = [
        { is_user: false, mes: '<JSONPatch>[{"op":"replace","path":"/gold","value":9}]</JSONPatch>' },
        { is_user: false, mes: '$$$$$$data_block$$$$$$\n{"static":{"gold":20}}\n$$$$$$data_block_end$$$$$$' },
        { is_user: true, mes: '继续' },
        { is_user: false, mes: '<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>' },
    ];
    const { sam, localVariables, messageWrites } = makeRuntime(chat);
    localVariables.database_script_value = { untouched: true };
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data.static.gold, 25);
    assert.deepEqual(localVariables.database_script_value, { untouched: true });
    assert.equal(messageWrites.length, 0);
});

test('broadcast initializes from base data when chat has no AI message', async () => {
    const { sam, localVariables, messageWrites } = makeRuntime([], { gold: 42 });
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data.static.gold, 42);
    assert.equal(messageWrites.length, 0);
});

test('broadcast waits until generation becomes idle', async () => {
    const chat = [{ is_user: false, mes: '<JSONPatch>[{"op":"replace","path":"/gold","value":7}]</JSONPatch>' }];
    const { sam, localVariables } = makeRuntime(chat);
    sam.setState('AWAIT_GENERATION');
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data, undefined);
    sam.setState('IDLE');
    await sam.dispatcher('NOOP');
    assert.equal(localVariables.SAM_data.static.gold, 7);
});

test('broadcast queued during manual summary is rebuilt after summary finishes', async () => {
    const chat = [{ is_user: false, mes: '<JSONPatch>[{"op":"replace","path":"/gold","value":11}]</JSONPatch>' }];
    const { sam, localVariables } = makeRuntime(chat);
    sam.setState('SUMMARIZING');
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data, undefined);
    sam.setState('IDLE');
    sam.queuePendingRefresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(localVariables.SAM_data.static.gold, 11);
});

test('re-update replaces the latest patch from the previous-floor state', async () => {
    const original = 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const chat = [{ is_user: false, mes: original }];
    const requests = [];
    const { sam, localVariables, messageWrites } = makeRuntime(chat, { gold: 1 }, {
        sendRequest: async (profile, messages) => {
            requests.push({ profile, prompt: messages[0].content, floor: chat[0].mes, cachedGold: localVariables.SAM_data.static.gold });
            return '<JSONPatch>[{"op":"inc","path":"/gold","value":3}]</JSONPatch>';
        },
    });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].profile, 'test-profile');
    assert.equal(requests[0].cachedGold, 1);
    assert.equal(requests[0].floor, original, 'old message remains persisted until the new request succeeds');
    assert.equal(requests[0].prompt.includes('"gold": 1'), true);
    assert.equal(requests[0].prompt.includes('"value":5'), false);
    assert.equal(localVariables.SAM_data.static.gold, 4);
    assert.equal((chat[0].mes.match(/<JSONPatch>/g) || []).length, 1);
    assert.equal(chat[0].mes.includes('"value": 3'), true);
    assert.equal(messageWrites.some(write => write[0].message === 'story'), true);
});

test('re-update refreshes an existing checkpoint without losing summary metadata', async () => {
    const checkpoint = {
        static: { gold: 6 },
        responseSummary: { L1: [], L2: [{ index_begin: 0, index_end: 2, content: 'summary' }], L3: [] },
        summary_progress: 2,
    };
    const chat = [{
        is_user: false,
        mes: `story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>\n$$$$$$data_block$$$$$$\n${JSON.stringify(checkpoint)}\n$$$$$$data_block_end$$$$$$`,
    }];
    const { sam, localVariables } = makeRuntime(chat, { gold: 1 }, {
        sendRequest: async () => '<JSONPatch>[{"op":"inc","path":"/gold","value":3}]</JSONPatch>',
    });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), true);
    assert.equal(localVariables.SAM_data.static.gold, 4);
    assert.equal(localVariables.SAM_data.summary_progress, 2);
    assert.equal(localVariables.SAM_data.responseSummary.L2.length, 1);
    assert.equal((chat[0].mes.match(/\$\$\$\$\$\$data_block\$\$\$\$\$\$/g) || []).length, 1);
    await sam.dispatcher('REFRESH_SAM_VARIABLES');
    assert.equal(localVariables.SAM_data.static.gold, 4);
    assert.equal(localVariables.SAM_data.summary_progress, 2);
});

test('failed re-update keeps the original patch and restores cached state', async () => {
    const original = 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const chat = [{ is_user: false, mes: original }];
    const { sam, localVariables, messageWrites } = makeRuntime(chat, { gold: 1 }, {
        sendRequest: async () => { throw new Error('test request failure'); },
    });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), false);
    assert.equal(chat[0].mes, original);
    assert.equal(localVariables.SAM_data.static.gold, 6);
    assert.equal(messageWrites.length, 0);
});

test('re-update does not write to a different chat after an asynchronous request', async () => {
    const original = 'old story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const oldChat = [{ is_user: false, mes: original }];
    const newChat = [{ is_user: false, mes: '<JSONPatch>[{"op":"replace","path":"/gold","value":9}]</JSONPatch>' }];
    let runtime;
    runtime = makeRuntime(oldChat, { gold: 1 }, {
        sendRequest: async () => {
            runtime.context.chat = newChat;
            return '<JSONPatch>[{"op":"inc","path":"/gold","value":3}]</JSONPatch>';
        },
    });
    runtime.sam.enableIndependent();
    assert.equal(await runtime.sam.regenerateLatestVariableUpdate(), false);
    assert.equal(oldChat[0].mes, original);
    assert.equal(newChat[0].mes.includes('"value":9'), true);
    assert.equal(runtime.localVariables.SAM_data.static.gold, 9);
    assert.equal(runtime.messageWrites.length, 0);
});

test('repeated re-updates never accumulate the previous result', async () => {
    const chat = [{ is_user: false, mes: 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>' }];
    let nextValue = 3;
    const { sam, localVariables } = makeRuntime(chat, { gold: 1 }, {
        sendRequest: async () => `<JSONPatch>[{"op":"inc","path":"/gold","value":${nextValue}}]</JSONPatch>`,
    });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), true);
    assert.equal(localVariables.SAM_data.static.gold, 4);
    nextValue = 2;
    assert.equal(await sam.regenerateLatestVariableUpdate(), true);
    assert.equal(localVariables.SAM_data.static.gold, 3);
    assert.equal((chat[0].mes.match(/<JSONPatch>/g) || []).length, 1);
});

test('re-update without update rules leaves the old result untouched', async () => {
    const original = 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const chat = [{ is_user: false, mes: original }];
    const { sam, localVariables, messageWrites } = makeRuntime(chat, { gold: 1 }, { worldbookEntries: [] });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), false);
    assert.equal(chat[0].mes, original);
    assert.equal(localVariables.SAM_data.static.gold, 6);
    assert.equal(messageWrites.length, 0);
});

test('re-update restores the original patch when writing the replacement fails', async () => {
    const original = 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const chat = [{ is_user: false, mes: original }];
    const { sam, localVariables, messageWrites } = makeRuntime(chat, { gold: 1 }, {
        sendRequest: async () => '<JSONPatch>[{"op":"inc","path":"/gold","value":3}]</JSONPatch>',
        failMessageWrite: writeNumber => writeNumber === 2,
    });
    sam.enableIndependent();
    assert.equal(await sam.regenerateLatestVariableUpdate(), false);
    assert.equal(chat[0].mes, original);
    assert.equal(localVariables.SAM_data.static.gold, 6);
    assert.equal(messageWrites.length, 3);
});

test('merged mode keeps the visible re-update button disabled and rejects invocation', async () => {
    const original = 'story\n<JSONPatch>[{"op":"inc","path":"/gold","value":5}]</JSONPatch>';
    const chat = [{ is_user: false, mes: original }];
    const { sam, messageWrites } = makeRuntime(chat);
    sam.enableIndependent();
    sam.setUpdateMode('merged');
    const mergedHtml = sam.renderUpdateHtml();
    assert.match(mergedHtml, /id="btn_regenerate_update"[^>]*disabled/);
    assert.equal(await sam.regenerateLatestVariableUpdate(), false);
    assert.equal(chat[0].mes, original);
    assert.equal(messageWrites.length, 0);
    sam.setUpdateMode('independent');
    const independentHtml = sam.renderUpdateHtml();
    assert.match(independentHtml, /id="btn_regenerate_update"/);
    assert.doesNotMatch(independentHtml, /id="btn_regenerate_update"[^>]*disabled/);
});
