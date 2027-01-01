'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { createLoader } = require('./support/load.cjs')

const load = createLoader()
const { ETProfileSettingsComponent } = load('src/components/etProfileSettings.component.ts')

async function openEditor (forwardedPorts) {
    const editor = new ETProfileSettingsComponent({}, { getProfiles: async () => [], resolveProfileGroupName: x => x })
    editor.profile = { options: { forwardedPorts } }
    await editor.ngOnInit()
    return editor
}

const forward = { type: 'Local', host: '127.0.0.1', port: 8080, targetAddress: 'localhost', targetPort: 80, description: '' }

test('the editor shows only what is a forward', async () => {
    // Its list is rendered entry by entry, and one that is not an object
    // takes the whole Ports tab down with it.
    for (const saved of [[null, forward], [7, 'x', forward, undefined], [forward, [forward]]]) {
        const editor = await openEditor(saved)
        assert.deepEqual(editor.profile.options.forwardedPorts, [forward], JSON.stringify(saved))
    }
    for (const saved of [null, undefined, 'nonsense', {}]) {
        assert.deepEqual((await openEditor(saved)).profile.options.forwardedPorts, [])
    }
})

test('a list that needs no repair is left as it is', async () => {
    const saved = [forward]
    const editor = await openEditor(saved)
    assert.equal(editor.profile.options.forwardedPorts, saved)

    editor.onForwardAdded({ ...forward, port: 8081 })
    assert.equal(editor.profile.options.forwardedPorts.length, 2)
    editor.onForwardRemoved(forward)
    assert.deepEqual(editor.profile.options.forwardedPorts.map(x => x.port), [8081])
})

test('login scripts are editable even when the saved list is malformed', async () => {
    const valid = { expect: 'login:', send: 'me' }
    for (const scripts of [null, 'invalid', [null, valid, 'bad']]) {
        const editor = new ETProfileSettingsComponent({}, { getProfiles: async () => [] })
        editor.profile = { options: { scripts } }
        await editor.ngOnInit()
        assert.deepEqual(editor.profile.options.scripts, Array.isArray(scripts) ? [valid] : [])
        editor.profile.options.scripts.push({ expect: '', send: '' })
    }
})

test('a malformed login prompt never becomes an unconditional send', () => {
    const { resolveScripts } = load('src/session/options.ts')
    for (const expect of [[], { prompt: 'login:' }]) {
        assert.throws(() => resolveScripts([{ expect, send: 'private' }]), /login script 1/i)
    }
})

test('invalid login regexes are reported before Tabby tries to process terminal output', () => {
    const { resolveScripts } = load('src/session/options.ts')
    const literal = { expect: '[', send: 'test', isRegex: false }
    assert.equal(resolveScripts([literal])[0].expect, '[')
    assert.throws(() => resolveScripts([literal, { ...literal, isRegex: true }]), /login script 2.*regular expression/i)
})

test('switching settings tabs keeps unsaved login script deletions until save', () => {
    // Tabby's editor holds its filtered list until ETProfileSettingsComponent.save()
    // calls the child. ngbNav normally destroys a pane when the user leaves it.
    const path = require('node:path')
    const html = require('pug').renderFile(path.join(__dirname, '../src/components/etProfileSettings.component.pug'), { doctype: 'html' })
    const pane = html.split('<li ').find(item => item.includes('<login-scripts-settings'))
    assert.match(pane, /\[destroyOnHide\]="false"/)
})
