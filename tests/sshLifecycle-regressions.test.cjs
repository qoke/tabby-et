'use strict'

// A tab, or a session, that is closed while SSH is still logging in. Whichever
// Tabby it is in, the SSH connection has to go too, it has to be told so only
// once, and nothing may come of it later. And the other way round: the SSH
// connection that goes while the tab waits for an answer.

const assert = require('node:assert/strict')

const { waitFor } = require('./support/load.cjs')
const { createSessionFixture } = require('./support/sessionFixture.cjs')
const { testEachLifecycle } = require('./support/tabbySSH.cjs')

const settle = ms => new Promise(resolve => setTimeout(resolve, ms))

/** tabby-ssh asks for a password in a dialog of its own, of which the plugin sees nothing. */
const DIALOG = 'the password dialog'
/**
 * Or it hands the tab a prompt to show. The real russh ignores disconnect()
 * here: see tabbySSH.cjs. What is tested is that it is asked, and only once.
 */
const PROMPT = 'a keyboard-interactive prompt'

/** An ET host, and a Tabby with this lifecycle whose SSH logins wait for a password. */
async function createWorld (lifecycle, askedBy) {
    const fixture = createSessionFixture({ lifecycle })
    const world = { ...fixture, server: await fixture.startServer(), prompts: [], answers: [] }
    fixture.ssh.behavior.start = session => new Promise(resolve => {
        world.answers.push(resolve)
        if (askedBy === PROMPT) {
            const prompt = { name: 'Password', instruction: '', prompts: [{ prompt: 'Password:' }] }
            world.prompts.push(prompt)
            session.keyboardInteractivePrompt$.next(prompt)
        }
    })
    world.asked = count => waitFor(() => world.answers.length === count, 'the password to be asked for')
    world.createTab = () => {
        const { ETTabComponent } = fixture.load('src/components/etTab.component.ts')
        const toastr = { warning: () => ({ toastId: 1 }), success () {}, clear () {} }
        const tab = new ETTabComponent(fixture.createInjector(), { open () {} }, toastr)
        tab.profile = fixture.createProfile(world.server.port)
        return tab
    }
    return world
}

/** What has to be true of an SSH connection that nobody needs any more. */
function assertDisconnectedOnce (session) {
    assert.equal(session.connected, false, 'the SSH connection was left open')
    assert.equal(session.disconnects, 1)
}

for (const askedBy of [DIALOG, PROMPT]) {
    testEachLifecycle(`a tab that is closed at ${askedBy} leaves no SSH connection`, async lifecycle => {
        const { server, ssh, prompts, answers, asked, createTab } = await createWorld(lifecycle, askedBy)
        const tab = createTab()
        try {
            let settled = false
            void tab.initializeSession().then(() => { settled = true })
            await asked(1)
            assert.equal(ssh.sessions[0].connected, true, 'the scenario needs an SSH connection')
            assert.equal(tab.activeKIPrompt, prompts[0] ?? null)

            await tab.destroy()
            await waitFor(() => settled, 'initializeSession() to settle')
            await settle(200)
            assertDisconnectedOnce(ssh.sessions[0])
            assert.equal(tab.activeKIPrompt, null, 'the prompt outlived the tab')

            // The dialog is Tabby's, so it is still there to be answered.
            answers[0]()
            await settle(50)
            assert.equal(ssh.sessions[0].connected, false)
            assert.equal(server.handshakes, 0, 'a tab that was closed went on to connect')
            assert.deepEqual(tab.errors, [], 'closing a tab was reported as an error')
        } finally {
            await tab.destroy()
            await server.close()
        }
    })

    testEachLifecycle(`a session that is destroyed at ${askedBy} leaves no SSH connection`, async lifecycle => {
        const { server, ssh, asked, load, createInjector, createProfile } = await createWorld(lifecycle, askedBy)
        const { ETSession, ETSessionDestroyedError } = load('src/session/etSession.ts')
        const session = new ETSession(createInjector(), createProfile(server.port))
        try {
            let outcome = null
            session.start().then(() => { outcome = 'started' }, err => { outcome = err })
            await asked(1)
            assert.equal(ssh.sessions[0].connected, true, 'the scenario needs an SSH connection')

            await session.destroy()
            await waitFor(() => outcome, 'start() to settle')
            assert.ok(outcome instanceof ETSessionDestroyedError, String(outcome))
            await settle(200)
            assertDisconnectedOnce(ssh.sessions[0])
        } finally {
            await session.destroy()
            await server.close()
        }
    })

    testEachLifecycle(`a new session that is asked for at ${askedBy} takes the place of the old one`, async lifecycle => {
        // reconnect() ends the old session before it starts a new one. The tab
        // does not count on that, so the second is tried by itself too.
        for (const replace of ['reconnect', 'initializeSession']) {
            const { server, ssh, prompts, asked, createTab } = await createWorld(lifecycle, askedBy)
            const tab = createTab()
            try {
                void tab.initializeSession()
                await asked(1)
                void tab[replace]()
                await asked(2)
                await settle(200)

                assertDisconnectedOnce(ssh.sessions[0])
                assert.equal(ssh.sessions[1].connected, true, 'the new session was ended with the old one')
                assert.equal(tab.activeKIPrompt, prompts[1] ?? null, 'the prompt of the new session went with the old one')
                assert.equal(tab.spinnerActive, true)
                assert.deepEqual(tab.errors, [])

                await tab.destroy()
                await settle(200)
                assertDisconnectedOnce(ssh.sessions[1])
            } finally {
                await tab.destroy()
                await server.close()
            }
        }
    })
}

testEachLifecycle('a tab that is closed before SSH has connected leaves no SSH connection', async lifecycle => {
    const { server, ssh, createTab } = await createWorld(lifecycle, PROMPT)
    let connected = null
    ssh.behavior.connect = () => new Promise(resolve => { connected = resolve })
    const tab = createTab()
    try {
        void tab.initializeSession()
        await waitFor(() => connected, 'SSH to start connecting')

        await tab.destroy()
        connected()
        await settle(300)
        assertDisconnectedOnce(ssh.sessions[0])
        assert.equal(tab.activeKIPrompt, null, 'a tab that was closed was handed a prompt')
        assert.deepEqual(tab.errors, [])
    } finally {
        await tab.destroy()
        await server.close()
    }
})

testEachLifecycle('a prompt that goes with the jump host behind it is explained, and nothing waits for it', async lifecycle => {
    const { server, ssh, answers, asked, createTab } = await createWorld(lifecycle, PROMPT)
    ssh.profiles = [
        { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', jumpHost: 'ssh:bastion' } },
        { id: 'ssh:bastion', type: 'ssh', name: 'bastion', options: { host: 'bastion', user: 'gate', port: 22 } },
    ]
    const tab = createTab()
    Object.assign(tab.profile.options, { sshProfile: 'ssh:office', reuseSshProfileCredentials: true })
    try {
        let settled = false
        void tab.initializeSession().then(() => { settled = true })
        await asked(1)
        answers[0]() // the password of the jump host
        await asked(2)
        const [bastion, destination] = ssh.sessions

        bastion.drop()
        await waitFor(() => !tab.activeKIPrompt, 'the prompt to go')
        await waitFor(() => settled, 'the tab to give up on an answer that cannot come')
        assert.equal(tab.spinnerActive, false)
        assert.equal(tab.errors.length, 1)
        assert.match(tab.errors[0][0], /connection to bastion was lost/)
        await settle(20)
        assertDisconnectedOnce(destination)
    } finally {
        await tab.destroy()
        await server.close()
    }
})
