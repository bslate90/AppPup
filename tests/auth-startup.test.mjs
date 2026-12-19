import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/contexts/AuthContext.tsx', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function mount() {
    const state = [];
    const requests = [];
    const timers = new Map();
    let callback;
    let index = 0;
    let nextTimer = 0;
    let cleanup;
    let authCallbackRunning = false;
    const react = {
        createContext: () => ({}),
        useState(initial) {
            const n = index++;
            state[n] = initial;
            return [initial, value => { state[n] = value; }];
        },
        useEffect(effect) { cleanup = effect(); },
    };
    const supabase = {
        auth: {
            onAuthStateChange(listener) {
                callback = listener;
                return { data: { subscription: { unsubscribe() {} } } };
            },
        },
        from(table) {
            assert.equal(authCallbackRunning, false, 'profile query must run after the auth callback');
            assert.equal(table, 'user_profiles');
            return { select: () => ({ eq: (_, id) => ({ single: () => new Promise(resolve => requests.push({ id, resolve })) }) }) };
        },
    };
    const exports = {};
    vm.runInNewContext(js, {
        exports, console, window: {
            setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
            clearTimeout(id) { timers.delete(id); },
        }, require(name) {
            if (name === 'react') return react;
            if (name === 'react/jsx-runtime') return { jsx() {} };
            if (name === '../lib/supabase') return { supabase };
            throw Error(name);
        },
    });
    exports.AuthProvider({});
    return { state, requests, cleanup, flushTimers() {
        for (const timer of timers.values()) timer();
        timers.clear();
    }, emit(event, user) {
        authCallbackRunning = true;
        try { assert.equal(callback(event, user ? { user } : null), undefined); }
        finally { authCallbackRunning = false; }
    } };
}

const puppyOwner = { id: 'test-owner', email: 'owner@example.invalid' };
const profile = { data: { id: puppyOwner.id, display_name: 'Test owner', role: 'owner' }, error: null };

test('signed-out startup reaches sign-in without a profile query', () => {
    const app = mount();
    app.emit('INITIAL_SESSION', null);
    assert.equal(app.state[3], false);
    assert.equal(app.requests.length, 0);
});

test('returning session queries outside auth callback and avoids a duplicate on refresh', async () => {
    const app = mount();
    app.emit('INITIAL_SESSION', puppyOwner);
    assert.equal(app.state[3], true);
    assert.equal(app.requests.length, 0);
    app.emit('TOKEN_REFRESHED', puppyOwner);
    app.flushTimers();
    assert.equal(app.requests.length, 1);
    assert.equal(app.requests[0].id, puppyOwner.id);
    app.requests[0].resolve(profile);
    await new Promise(setImmediate);
    assert.equal(app.state[2].email, puppyOwner.email);
    assert.equal(app.state[3], false);
});

test('a pending profile request cannot restore signed-out state', async () => {
    const app = mount();
    app.emit('INITIAL_SESSION', puppyOwner);
    app.flushTimers();
    app.emit('SIGNED_OUT', null);
    app.requests[0].resolve(profile);
    await new Promise(setImmediate);
    assert.equal(app.state[0], null);
    assert.equal(app.state[2], null);
    assert.equal(app.state[3], false);
});

test('unmount cancels a scheduled profile lookup', () => {
    const app = mount();
    app.emit('INITIAL_SESSION', puppyOwner);
    app.cleanup();
    app.flushTimers();
    assert.equal(app.requests.length, 0);
});
