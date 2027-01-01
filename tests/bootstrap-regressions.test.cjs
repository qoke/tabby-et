'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const shellQuote = require('shell-quote')

const { createLoader, createLogger, waitFor, Subject } = require('./support/load.cjs')
const { createSSHSession, testEachLifecycle } = require('./support/tabbySSH.cjs')

const ssh = { sessions: [], start: async () => {}, openExecChannel: null, linked: [] }
class SSHSession {
    constructor (_injector, profile) {
        this.profile = profile
        this.willDestroy$ = new Subject()
        ssh.sessions.push(this)
    }

    start () {
        return ssh.start()
    }

    async openExecChannel () {
        if (ssh.openExecChannel) {
            return ssh.openExecChannel()
        }
        return {
            data$: new Subject(), extendedData$: new Subject(), closed$: new Subject(), eof$: new Subject(),
            write: async () => {}, eof: async () => {},
        }
    }

    async destroy () {}
}

const load = createLoader({
    'tabby-ssh': { PortForwardType: { Local: 'Local', Remote: 'Remote' }, SSHSession },
})
const { ETBootstrap } = load('src/session/bootstrap.ts')
const core = load.modules['tabby-core']

function createBootstrap (options = {}, globals = {}) {
    const services = new Map([
        [core.LogService, { create: () => createLogger() }],
        [core.ConfigService, { store: { et: { defaultEtterminalPath: null, ...globals } } }],
        [core.ProfilesService, {
            getConfigProxyForProfile: profile => profile,
            getProfiles: async () => JSON.parse(JSON.stringify(ssh.linked)),
        }],
    ])
    return new ETBootstrap({ get: token => services.get(token) }, {
        options: {
            host: 'example.com',
            user: 'tester',
            sshPort: 22,
            sshProfile: null,
            reuseSshProfileCredentials: false,
            etterminalPath: null,
            serverFifo: null,
            killOtherSessions: false,
            verbose: 0,
            bootstrapCaptureLimit: null,
            ...options,
        },
    })
}

/** What the remote shell will run, as argv, without the credentials piped into it. */
function commandFor (options, globals) {
    const command = createBootstrap(options, globals).buildCommand('tester').command
    return shellQuote.parse(command).join(' ')
}

test('a cleared etterminal path falls through to the next default', () => {
    assert.equal(commandFor({ etterminalPath: '' }), 'etterminal --verbose=0')
    assert.equal(commandFor({ etterminalPath: '   ' }), 'etterminal --verbose=0')
    assert.equal(commandFor({ etterminalPath: '' }, { defaultEtterminalPath: '' }), 'etterminal --verbose=0')
    assert.equal(
        commandFor({ etterminalPath: '' }, { defaultEtterminalPath: '/opt/et/etterminal' }),
        '/opt/et/etterminal --verbose=0',
    )
    assert.equal(
        commandFor({ etterminalPath: ' /usr/local/bin/etterminal ' }, { defaultEtterminalPath: '/opt/et/etterminal' }),
        '/usr/local/bin/etterminal --verbose=0',
    )
})

test('a cleared verbosity field is sent as a number etterminal can parse', () => {
    for (const verbose of [null, undefined, '', 'loud', NaN]) {
        assert.equal(commandFor({ verbose }), 'etterminal --verbose=0')
    }
    assert.equal(commandFor({ verbose: 3 }), 'etterminal --verbose=3')
    assert.equal(commandFor({ verbose: '4' }), 'etterminal --verbose=4')
    assert.equal(commandFor({ verbose: 12 }), 'etterminal --verbose=9')
    assert.equal(commandFor({ verbose: -1 }), 'etterminal --verbose=0')
    assert.equal(commandFor({ verbose: 2.7 }), 'etterminal --verbose=2')
})

test('a blank server fifo adds no --serverfifo argument', () => {
    assert.equal(commandFor({ serverFifo: '   ' }), 'etterminal --verbose=0')
    assert.equal(commandFor({ serverFifo: ' /run/et.fifo ' }), 'etterminal --verbose=0 --serverfifo=/run/et.fifo')
})

test('SSH ports use a numeric default when cleared and reject invalid overrides', async () => {
    for (const [role, field] of [['destination', 'sshPort'], ['jump', 'jumpSshPort']]) {
        const resolve = value => createBootstrap({ [field]: value }).resolveSSHProfile(role)
        assert.equal((await resolve(null)).options.port, 22)
        assert.equal((await resolve(' 2222 ')).options.port, 2222)
        for (const value of [0, 65536, '22x', -1, 1.2]) {
            await assert.rejects(resolve(value), /SSH port/)
        }
    }
})

test('the bootstrap is given the host that the probe reached', async () => {
    ssh.linked = []
    let profile = await createBootstrap({ host: '  example.com  ', user: ' tester ' }).resolveSSHProfile('destination')
    assert.equal(profile.options.host, 'example.com')
    assert.equal(profile.options.user, 'tester')

    profile = await createBootstrap({ host: 'example.com', jumpHost: ' jump.example.com\t', jumpSshPort: 2222 })
        .resolveSSHProfile('jump')
    assert.equal(profile.options.host, 'jump.example.com')
    assert.equal(profile.options.port, 2222)

    // Blank asks every time. Unset is left for the SSH defaults to fill in.
    profile = await createBootstrap({ host: 'example.com', user: '   ' }).resolveSSHProfile('destination')
    assert.equal(profile.options.user, '')
    profile = await createBootstrap({ host: 'example.com', user: undefined }).resolveSSHProfile('destination')
    assert.equal(profile.options.user, undefined)

    // A linked SSH profile keeps its own settings, and takes the ET host.
    ssh.linked = [{ id: 'ssh:linked', type: 'ssh', name: 'linked', options: { host: 'bastion', user: 'root', port: 22 } }]
    profile = await createBootstrap({ host: ' example.com ', user: '   ', sshProfile: 'ssh:linked', reuseSshProfileCredentials: true })
        .resolveSSHProfile('destination')
    assert.equal(profile.options.host, 'example.com')
    assert.equal(profile.options.user, 'root', 'a blank user replaced the linked profile\'s user')
    ssh.linked = []
})

test('a linked SSH profile is not used for a different host without consent', async () => {
    ssh.linked = [{ id: 'ssh:linked', type: 'ssh', name: 'linked', options: { host: 'bastion', user: 'root', port: 22, password: 'secret' } }]
    try {
        await assert.rejects(
            createBootstrap({ host: 'example.com', sshProfile: 'ssh:linked', reuseSshProfileCredentials: false })
                .resolveSSHProfile('destination'),
            /linked.*bastion.*example\.com/,
        )
    } finally {
        ssh.linked = []
    }
})

test('a linked SSH profile can be used for a different host with consent', async () => {
    ssh.linked = [{ id: 'ssh:linked', type: 'ssh', name: 'linked', options: { host: 'bastion', user: 'root', port: 22, password: 'secret' } }]
    try {
        const profile = await createBootstrap({ host: 'example.com', sshProfile: 'ssh:linked', reuseSshProfileCredentials: true })
            .resolveSSHProfile('destination')
        assert.equal(profile.options.host, 'example.com')
        assert.equal(profile.options.password, 'secret')
    } finally {
        ssh.linked = []
    }
})

test('a linked SSH profile for the same host needs no consent', async () => {
    ssh.linked = [{ id: 'ssh:linked', type: 'ssh', name: 'linked', options: { host: 'example.com', user: 'root', port: 22 } }]
    try {
        const profile = await createBootstrap({ host: 'example.com', sshProfile: 'ssh:linked', reuseSshProfileCredentials: false })
            .resolveSSHProfile('destination')
        assert.equal(profile.options.host, 'example.com')
    } finally {
        ssh.linked = []
    }
})

test('a linked jump SSH profile for a different host needs consent too', async () => {
    ssh.linked = [{ id: 'ssh:jump', type: 'ssh', name: 'jump', options: { host: 'old-name', user: 'jump-admin', port: 22 } }]
    try {
        await assert.rejects(
            createBootstrap({ host: 'dest', jumpHost: 'jump.example.com', jumpSshProfile: 'ssh:jump', reuseSshProfileCredentials: false })
                .resolveSSHProfile('jump'),
            /jump.*old-name.*jump\.example\.com/,
        )
    } finally {
        ssh.linked = []
    }
})

// ---- an SSH session with Tabby's own lifecycle ------------------------------
//
// tabby-ssh creates its client part-way through start(). It resolves a
// profile's jump host in the SSH tab, not in the session: the session only
// uses the channel it is given. It learns the username during authentication.
// See tabbySSH.cjs for that, and for how it is destroyed, which depends on the
// Tabby.

const silentChannel = () => ({
    data$: new Subject(), extendedData$: new Subject(), closed$: new Subject(), eof$: new Subject(),
    write: async () => {}, eof: async () => {},
})

/** `connect`, `prompt` and `authenticate` of the world hold its SSH sessions up. */
function createTabbyLikeSSH (lifecycle = 'master') {
    const world = { sessions: [], profiles: [], prompted: null, openExecChannel: null }
    class SSHSession extends createSSHSession(lifecycle, world) {
        constructor (injector, profile) {
            super(injector, profile)
            this.commands = []
            this.inputs = []
            this.eofCount = 0
            world.sessions.push(this)
        }

        async openExecChannel (command) {
            this.commands.push(command)
            if (world.openExecChannel) {
                return world.openExecChannel()
            }
            const channel = silentChannel()
            setImmediate(() => channel.data$.next(Buffer.from('IDPASSKEY:RegressionTestId/RegressionTestPasskey00000000000\n')))
            return {
                ...channel,
                write: async data => { this.inputs.push(Buffer.from(data).toString()) },
                eof: async () => { this.eofCount++ },
            }
        }
    }

    const load = createLoader({
        'tabby-ssh': { PortForwardType: { Local: 'Local', Remote: 'Remote' }, SSHSession },
    })
    const bootstrapModule = load('src/session/bootstrap.ts')
    const tabbyCore = load.modules['tabby-core']
    world.create = (options = {}) => {
        const services = new Map([
            [tabbyCore.LogService, { create: () => createLogger() }],
            [tabbyCore.ConfigService, { store: { et: { defaultEtterminalPath: null } } }],
            [tabbyCore.ProfilesService, {
                getConfigProxyForProfile: profile => profile,
                getProfiles: async () => JSON.parse(JSON.stringify(world.profiles)),
            }],
        ])
        return new bootstrapModule.ETBootstrap({ get: token => services.get(token) }, {
            options: {
                host: 'example.com', user: 'tester', sshPort: 22, sshProfile: null, reuseSshProfileCredentials: false,
                etterminalPath: null, serverFifo: null, killOtherSessions: false, verbose: 0, bootstrapCaptureLimit: null, ...options,
            },
        })
    }
    return world
}

const settle = ms => new Promise(resolve => setTimeout(resolve, ms))
const armedTimers = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length

/** The intervals that are armed from here on, for as long as they are. */
function watchIntervals (t) {
    const armed = new Set()
    const { setInterval, clearInterval } = globalThis
    t.mock.method(globalThis, 'setInterval', (...args) => {
        const timer = setInterval(...args)
        armed.add(timer)
        return timer
    })
    t.mock.method(globalThis, 'clearInterval', timer => {
        armed.delete(timer)
        clearInterval(timer)
    })
    return armed
}

/** Start a bootstrap, and let it get to where the world holds it up. */
async function startBootstrap (world, options) {
    const bootstrap = world.create(options)
    const running = { outcome: null, cancel: () => bootstrap.cancel(), again: () => bootstrap.run() }
    bootstrap.run().then(() => { running.outcome = 'completed' }, err => { running.outcome = err.message })
    running.settled = async () => {
        await waitFor(() => running.outcome, 'run() to settle')
        return running.outcome
    }
    await settle(20)
    assert.equal(running.outcome, null, 'the scenario needs a bootstrap that is still going')
    return running
}

/** How to reach et.internal through a jump host. */
const throughBastion = { host: 'et.internal', sshProfile: 'ssh:office', reuseSshProfileCredentials: true }
const bastionProfiles = [
    { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', jumpHost: 'ssh:bastion' } },
    { id: 'ssh:bastion', type: 'ssh', name: 'bastion', options: { host: 'bastion', user: 'gate', port: 22 } },
]

testEachLifecycle('cancelling a bootstrap settles run() and disconnects its SSH session', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.prompt = () => new Promise(() => {}) // parked on a prompt, forever
    const running = await startBootstrap(world)
    const [session] = world.sessions
    assert.equal(session.connected, true, 'the scenario needs an SSH connection')

    running.cancel()

    assert.match(await running.settled(), /cancelled/)
    await settle(200) // long enough for a second attempt to show
    assert.equal(session.connected, false, 'the SSH connection was left open')
    assert.equal(session.disconnects, 1)
    // A cancelled bootstrap stays cancelled: the jump-host leg must not start.
    await assert.rejects(running.again(), /cancelled/)
    assert.equal(world.sessions.length, 1)
})

testEachLifecycle('cancelling a bootstrap leaves no timer behind', async lifecycle => {
    for (const channel of ['never opens', 'opens and stays silent']) {
        const world = createTabbyLikeSSH(lifecycle)
        world.openExecChannel = channel === 'never opens' ? () => new Promise(() => {}) : silentChannel
        const before = armedTimers()
        const bootstrap = world.create()
        const running = bootstrap.run()
        running.catch(() => {})
        await settle(20)
        assert.equal(armedTimers(), before + 1, 'the capture timeout was never armed')

        bootstrap.cancel()

        await assert.rejects(running, /cancelled/)
        assert.equal(armedTimers(), before, `a timer outlived a bootstrap whose channel ${channel}`)
        assert.equal(world.sessions[0].disconnects, 1)
    }
})

testEachLifecycle('an SSH connection that completes after a cancelled bootstrap is disconnected', async (lifecycle, t) => {
    const world = createTabbyLikeSSH(lifecycle)
    const intervals = watchIntervals(t)
    let connected = null
    world.connect = () => new Promise(resolve => { connected = resolve })
    const running = await startBootstrap(world)

    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    const [session] = world.sessions
    assert.equal(session.ssh, undefined, 'the scenario needs a client that does not exist yet')
    assert.deepEqual([...intervals].map(x => x.hasRef()), [false], 'a process that is done is kept waiting for the late connection')

    connected() // the transport comes up after all
    await settle(300)
    assert.equal(session.connected, false, 'the late SSH connection was left open')
    assert.equal(session.disconnects, 1)
    assert.equal(intervals.size, 0, 'watching for the late connection left a timer behind')
})

testEachLifecycle('an SSH session that never settles is disconnected as soon as it connects', async (lifecycle, t) => {
    const world = createTabbyLikeSSH(lifecycle)
    const intervals = watchIntervals(t)
    // The transport comes up late, and authentication then waits on a prompt
    // that nobody is left to answer: start() never settles at all.
    let connected = null
    let answer = null
    world.connect = () => new Promise(resolve => { connected = resolve })
    world.prompt = () => new Promise(resolve => { answer = resolve })
    const running = await startBootstrap(world)
    running.cancel()
    assert.match(await running.settled(), /cancelled/)

    connected()
    await settle(400)
    const [session] = world.sessions
    assert.equal(session.connected, false, 'the late SSH connection was left open')
    assert.equal(session.disconnects, 1)
    assert.equal(intervals.size, 0, 'watching for the late connection left a timer behind')

    // tabby-ssh's password dialog is still there to be answered.
    answer?.()
    await settle(20)
    assert.equal(session.disconnects, 1, 'an SSH connection that was gone was disconnected again')
})

testEachLifecycle('an SSH connection that takes longer than anyone looks for it is disconnected all the same', async (lifecycle, t) => {
    const world = createTabbyLikeSSH(lifecycle)
    const intervals = watchIntervals(t)
    const { now } = Date
    let passed = 0
    t.mock.method(Date, 'now', () => now() + passed)
    let connected = null
    world.connect = () => new Promise(resolve => { connected = resolve })
    const running = await startBootstrap(world)
    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    assert.equal(intervals.size, 1, 'the late connection is not looked for at all')

    // An unknown host key can wait on the user for as long as it likes.
    passed = 10 * 60 * 1000
    await settle(300)
    assert.equal(intervals.size, 0, 'a connection that does not come is looked for without end')

    connected()
    await settle(20)
    const [session] = world.sessions
    assert.equal(session.connected, false, 'the SSH connection came too late to be disconnected')
    assert.equal(session.disconnects, 1)
})

testEachLifecycle('a login that completes while its SSH connection is being disconnected is not disconnected again', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    let connected = null
    let accept = null
    world.connect = () => new Promise(resolve => { connected = resolve })
    world.authenticate = () => new Promise(resolve => { accept = resolve })
    const running = await startBootstrap(world)
    running.cancel()
    assert.match(await running.settled(), /cancelled/)

    connected()
    await settle(300)
    // By now it has been told to disconnect, and the server answers the login
    // first, so that start() ends up with a client that nobody has told.
    accept?.()
    await settle(20)
    const [session] = world.sessions
    assert.equal(session.connected, false, 'the late SSH connection was left open')
    assert.equal(session.disconnects, 1)
})

testEachLifecycle('what goes wrong with disconnecting a late SSH connection goes no further', async lifecycle => {
    for (const disconnect of [() => { throw new Error('SendError') }, async () => { throw new Error('SendError') }]) {
        const world = createTabbyLikeSSH(lifecycle)
        let connected = null
        let tried = 0
        world.connect = () => new Promise(resolve => { connected = resolve })
        world.prompt = session => new Promise(() => {
            session.ssh.disconnect = () => {
                tried++
                return disconnect()
            }
        })
        const running = await startBootstrap(world)
        running.cancel()
        assert.match(await running.settled(), /cancelled/)

        connected()
        await settle(300)
        // Where start() has seen to it, there is nothing left to try. An error
        // that is let through fails the test by itself.
        assert.equal(tried, lifecycle === 'master-fixed' ? 0 : 1)
    }
})

testEachLifecycle('an SSH session whose login was refused is not disconnected again', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.authenticate = async () => false
    await assert.rejects(world.create().run(), /Authentication rejected/)
    await settle(20)
    assert.equal(world.sessions[0].connected, false)
    assert.equal(world.sessions[0].disconnects, 1)
})

testEachLifecycle('a saved password survives a login that the user ends, and not one that the server refuses', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    const passwords = new Set(['tester@example.com'])
    const stored = {
        passwords,
        async deletePassword (profile, user) {
            this.passwords.delete(`${user}@${profile.options.host}`)
        },
    }
    world.passwordStorage = stored
    let fail = null
    world.authenticate = () => new Promise(resolve => { fail = () => resolve(false) })
    const running = await startBootstrap(world)
    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    fail()
    await settle(20)
    assert.deepEqual([...passwords], ['tester@example.com'], 'closing the tab cost the user a saved password')

    // Other SSH tabs have the same storage, and it has to go on working for them.
    assert.equal(world.passwordStorage, stored)
    world.authenticate = async () => false
    await assert.rejects(world.create().run(), /Authentication rejected/)
    assert.deepEqual([...passwords], [], 'a password that the server refused was kept')
})

testEachLifecycle('a saved password that makes the server hang up is deleted, however that is noticed', async lifecycle => {
    // Kept, it would be tried every time, and the user never asked for another.
    const world = createTabbyLikeSSH(lifecycle)
    const deleted = []
    world.passwordStorage = { deletePassword: async (profile, user) => { deleted.push(`${user}@${profile.options.host}`) } }
    world.authenticate = async session => {
        session.drop()
        await settle(50) // and it is the lost connection that run() hears of first
        return false
    }
    await assert.rejects(world.create().run(), /was lost/)
    await settle(100)
    assert.deepEqual(deleted, ['tester@example.com'])
})

testEachLifecycle('cancelling while the destination is still connecting disconnects every hop', async (lifecycle, t) => {
    const world = createTabbyLikeSSH(lifecycle)
    const intervals = watchIntervals(t)
    world.profiles = bastionProfiles
    let connected = null
    world.connect = async session => {
        if (session.via) {
            await new Promise(resolve => { connected = resolve })
        }
    }
    const running = await startBootstrap(world, throughBastion)
    const [bastion, destination] = world.sessions
    assert.equal(bastion.connected, true, 'the scenario needs a jump host that is connected')
    assert.equal(destination.ssh, undefined, 'the scenario needs a destination that is not')

    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    await settle(20)
    assert.equal(bastion.connected, false, 'the jump host was left connected')

    connected()
    await settle(300)
    assert.equal(destination.connected, false, 'the late connection to the destination was left open')
    assert.deepEqual([bastion.disconnects, destination.disconnects], [1, 1])
    assert.equal(intervals.size, 0)
})

testEachLifecycle('cancelling while the jump host is still connecting goes no further than the jump host', async (lifecycle, t) => {
    const world = createTabbyLikeSSH(lifecycle)
    const intervals = watchIntervals(t)
    world.profiles = bastionProfiles
    let connected = null
    world.connect = () => new Promise(resolve => { connected = resolve })
    const running = await startBootstrap(world, throughBastion)

    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    connected()
    await settle(300)
    assert.deepEqual(world.sessions.map(x => x.profile.options.host), ['bastion'])
    assert.equal(world.sessions[0].connected, false, 'the late connection to the jump host was left open')
    assert.equal(world.sessions[0].disconnects, 1)
    assert.equal(intervals.size, 0)
})

testEachLifecycle('a destination that does not answer does not hold up run() or the jump host for long', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = bastionProfiles
    let answer = null
    world.authenticate = async session => {
        if (session.via) {
            await new Promise(resolve => { answer = resolve })
        }
    }
    const running = await startBootstrap(world, throughBastion)
    const [bastion, destination] = world.sessions
    const before = armedTimers()

    running.cancel()
    assert.match(await running.settled(), /cancelled/)
    await settle(20)
    assert.equal(bastion.connected, false, 'the jump host was left connected')
    assert.deepEqual([bastion.disconnects, destination.disconnects], [1, 1])
    assert.equal(armedTimers(), before, 'a timer was left behind')

    // russh disconnects once it has the answer that it was waiting for.
    answer()
    await settle(20)
    assert.equal(destination.connected, false, 'the destination was left connected')
})

testEachLifecycle('a destination that is about to answer still has its jump host to do it through', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = bastionProfiles
    let answer = null
    world.authenticate = async session => {
        if (session.via) {
            await new Promise(resolve => { answer = resolve })
        }
    }
    const running = await startBootstrap(world, throughBastion)
    const [bastion, destination] = world.sessions
    const before = armedTimers()

    running.cancel()
    await settle(100)
    // destroy() does not say when it is done on 'pr-11649', so there is nothing to wait for.
    assert.equal(bastion.connected, lifecycle !== 'pr-11649', 'the jump host did not wait for the destination')
    // Counted here, since start() on 'master-fixed' disconnects once more itself.
    assert.equal(destination.disconnects, 1)

    answer()
    await settle(20)
    assert.match(await running.settled(), /cancelled/)
    assert.deepEqual(world.sessions.map(x => x.connected), [false, false])
    assert.equal(bastion.disconnects, 1)
    assert.equal(armedTimers(), before, 'a timer was left behind')
})

test('losing a jump host while its forwarding channel opens ends the bootstrap', async () => {
    const world = createTabbyLikeSSH()
    world.profiles = bastionProfiles
    const bootstrap = world.create(throughBastion)
    bootstrap.sshSessionCreated$.subscribe(session => {
        const start = session.start.bind(session)
        session.start = async () => {
            await start()
            session.ssh.openTCPForwardChannel = () => {
                session.drop()
                return new Promise(() => {})
            }
        }
    })
    let error = null
    bootstrap.run().catch(err => { error = err })
    try {
        await waitFor(() => error, 'the broken SSH channel to stop the bootstrap', 1000)
        assert.match(error.message, /connection to bastion was lost/)
        assert.equal(world.sessions.length, 1)
    } finally {
        bootstrap.cancel()
    }
})

testEachLifecycle('a jump host that is lost while the destination waits on the user ends the bootstrap', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = bastionProfiles
    world.prompt = async session => {
        if (session.via) {
            await new Promise(() => {})
        }
    }
    const running = await startBootstrap(world, throughBastion)
    const [bastion, destination] = world.sessions

    bastion.drop()

    assert.match(await running.settled(), /connection to bastion was lost/)
    await settle(20)
    assert.equal(destination.connected, false, 'the destination was left connected')
    assert.equal(destination.disconnects, 1)
    // Nothing is left to disconnect there, which 'pr-11649' tries even so.
    assert.equal(bastion.disconnects, lifecycle === 'pr-11649' ? 1 : 0)
})

testEachLifecycle('a jump host that is gone before the destination is started ends the bootstrap too', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = bastionProfiles
    world.connect = async session => {
        if (session.via) {
            // Destroyed by now, so willDestroy$ has nothing more to say.
            world.sessions[0].willDestroy$.complete()
            await new Promise(() => {})
        }
    }
    let outcome = null
    world.create(throughBastion).run().catch(err => { outcome = err.message })
    await waitFor(() => outcome, 'run() to settle')
    assert.match(outcome, /connection to bastion was lost/)
})

testEachLifecycle('a connection that is lost while etterminal starts ends the bootstrap', async lifecycle => {
    // russh completes what a channel reports, and does not say that it closed.
    const lost = channel => Object.values(channel).forEach(x => x.complete?.())
    for (const hop of ['bastion', 'et.internal']) {
        const world = createTabbyLikeSSH(lifecycle)
        world.profiles = bastionProfiles
        const channel = silentChannel()
        world.openExecChannel = () => channel
        const before = armedTimers()
        const running = await startBootstrap(world, throughBastion)

        lost(channel)
        world.sessions.find(x => x.profile.options.host === hop).drop()

        assert.match(await running.settled(), new RegExp(`connection to ${hop} was lost`))
        await settle(20)
        assert.deepEqual(world.sessions.map(x => x.connected), [false, false])
        assert.equal(armedTimers(), before, 'the capture timeout outlived the bootstrap')
    }
})

test('a lost connection to a server with no host goes by the name of its profile', async () => {
    // Tabby asks for no host where a profile has a proxy command.
    const world = createTabbyLikeSSH()
    world.profiles = bastionProfiles.map(x => x.name === 'bastion' ? { ...x, options: { ...x.options, host: '' } } : x)
    world.prompt = session => session.via ? new Promise(() => {}) : null
    const running = await startBootstrap(world, throughBastion)
    world.sessions[0].drop()
    assert.match(await running.settled(), /connection to bastion was lost/)
})

testEachLifecycle('a server that hangs up on a login that it refuses is said to have refused it', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.authenticate = async session => {
        session.drop()
        return false
    }
    await assert.rejects(world.create().run(), /Authentication rejected/)
})

test('other sessions are terminated for the user who logged in', async () => {
    const world = createTabbyLikeSSH()
    world.prompted = 'typed-at-the-prompt'
    await world.create({ user: '', killOtherSessions: true }).run()
    assert.match(world.sessions[0].commands[0], /^pkill etterminal -u typed-at-the-prompt; sleep 0\.5; etterminal /)

    process.env.ET_TEST_LOGIN = 'from-the-environment'
    try {
        await world.create({ user: '$ET_TEST_LOGIN', killOtherSessions: true }).run()
        assert.match(world.sessions[1].commands[0], /^pkill etterminal -u from-the-environment; /)
    } finally {
        delete process.env.ET_TEST_LOGIN
    }

    await world.create({ user: 'tester', killOtherSessions: true }).run()
    assert.match(world.sessions[2].commands[0], /^pkill etterminal -u tester; /)
    await world.create({ user: 'tester', killOtherSessions: false }).run()
    assert.doesNotMatch(world.sessions[3].commands[0], /pkill/)
})

testEachLifecycle('a linked SSH profile is reached through its jump host', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = [
        { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', port: 2200, jumpHost: 'ssh:bastion' } },
        { id: 'ssh:bastion', type: 'ssh', name: 'bastion', options: { host: 'bastion.example.com', user: 'gate', port: 22 } },
    ]
    const credentials = await world.create({ host: 'et.internal', user: '', sshProfile: 'ssh:office', reuseSshProfileCredentials: true }).run()
    assert.equal(credentials.id, 'RegressionTestId')

    const [bastion, destination] = world.sessions
    assert.equal(world.sessions.length, 2)
    assert.equal(bastion.profile.options.host, 'bastion.example.com')
    assert.equal(bastion.via, null)
    const { forwardedTo } = bastion.connection
    assert.deepEqual(
        { host: forwardedTo.addressToConnectTo, port: forwardedTo.portToConnectTo },
        { host: 'et.internal', port: 2200 },
    )
    assert.equal(destination.profile.options.host, 'et.internal')
    assert.deepEqual(destination.via, { from: 'bastion.example.com', to: forwardedTo }, 'the destination was dialled directly')
    assert.equal(destination.commands.length, 1)
    assert.equal(bastion.commands.length, 0)
    // Neither connection is needed once the session key is known.
    await settle(20)
    assert.deepEqual([bastion.connected, destination.connected], [false, false])
    assert.deepEqual([bastion.disconnects, destination.disconnects], [1, 1])
})

testEachLifecycle('jump hosts are followed along the whole chain', async lifecycle => {
    const world = createTabbyLikeSSH(lifecycle)
    world.profiles = [
        { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', jumpHost: 'ssh:inner' } },
        { id: 'ssh:inner', type: 'ssh', name: 'inner', options: { host: 'inner', user: 'me', port: 22, jumpHost: 'ssh:outer' } },
        { id: 'ssh:outer', type: 'ssh', name: 'outer', options: { host: 'outer', user: 'me', port: 22 } },
    ]
    await world.create({ host: 'et.internal', sshProfile: 'ssh:office', reuseSshProfileCredentials: true }).run()
    assert.deepEqual(world.sessions.map(x => x.profile.options.host), ['outer', 'inner', 'et.internal'])
    const [outer, inner] = world.sessions.map(x => x.connection)
    assert.equal(outer.forwardedTo.addressToConnectTo, 'inner')
    assert.equal(inner.forwardedTo.addressToConnectTo, 'et.internal')
    assert.equal(inner.forwardedTo.portToConnectTo, 22)
    await settle(20)
    assert.deepEqual(world.sessions.map(x => x.connected), [false, false, false])
    assert.deepEqual(world.sessions.map(x => x.disconnects), [1, 1, 1])
})

test('a jump host that is missing, or that leads back to itself, is an error', async () => {
    const world = createTabbyLikeSSH()
    world.profiles = [
        { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', jumpHost: 'ssh:gone' } },
    ]
    await assert.rejects(world.create({ sshProfile: 'ssh:office', reuseSshProfileCredentials: true }).run(), /jump host .*ssh:gone.* (not found|no longer exists)/i)
    assert.equal(world.sessions.length, 0)

    world.profiles = [
        { id: 'ssh:a', type: 'ssh', name: 'a', options: { host: 'a', user: 'me', jumpHost: 'ssh:b' } },
        { id: 'ssh:b', type: 'ssh', name: 'b', options: { host: 'b', user: 'me', jumpHost: 'ssh:a' } },
    ]
    await assert.rejects(world.create({ sshProfile: 'ssh:a', reuseSshProfileCredentials: true }).run(), /loop/i)
    assert.equal(world.sessions.length, 0)
})

testEachLifecycle('a destination that fails leaves no jump host connected', async lifecycle => {
    for (const failure of ['connect', 'authenticate']) {
        const world = createTabbyLikeSSH(lifecycle)
        world.profiles = bastionProfiles
        world[failure] = async session => {
            if (session.via) {
                throw new Error(`Could not ${failure}`)
            }
        }
        await assert.rejects(world.create(throughBastion).run(), new RegExp(`Could not ${failure}`))
        await settle(20)
        assert.deepEqual(world.sessions.map(x => x.connected), [false, false])
        assert.equal(world.sessions[0].disconnects, 1, 'the jump host was left connected')
    }
})

test('a linked jump host profile keeps its own user', async () => {
    const world = createTabbyLikeSSH()
    world.profiles = [
        { id: 'ssh:jump', type: 'ssh', name: 'jump', options: { host: 'old-name', user: 'jump-admin', port: 22 } },
        { id: 'ssh:dest', type: 'ssh', name: 'dest', options: { host: 'dest', user: 'someone', port: 22 } },
    ]
    const bootstrap = world.create({
        host: 'dest.example.com', user: 'app-user', jumpHost: 'jump.example.com', jumpSshProfile: 'ssh:jump', sshProfile: 'ssh:dest',
        reuseSshProfileCredentials: true,
    })
    const jump = await bootstrap.resolveSSHProfile('jump')
    assert.equal(jump.options.user, 'jump-admin', 'the jump host would be logged into as the destination user')
    assert.equal(jump.options.host, 'jump.example.com')

    // For the destination the ET profile's user still wins, so that one SSH
    // profile can serve several ET hosts.
    const destination = await bootstrap.resolveSSHProfile('destination')
    assert.equal(destination.options.user, 'app-user')
    assert.equal(destination.options.host, 'dest.example.com')

    // With no linked profile there is nothing to keep: the one user it is.
    const synthetic = await world.create({ host: 'dest', user: 'app-user', jumpHost: 'jump', jumpSshPort: 2222 }).resolveSSHProfile('jump')
    assert.equal(synthetic.options.user, 'app-user')
})

/** Run the capture against a channel that the test feeds by hand. */
function capture (limit) {
    const data$ = new Subject()
    const extendedData$ = new Subject()
    const channel = {
        data$, extendedData$, closed$: new Subject(), eof$: new Subject(),
        write: async () => {}, eof: async () => {},
    }
    const session = { openExecChannel: async () => channel }
    const bootstrap = createBootstrap({ bootstrapCaptureLimit: limit })
    return { channel, result: bootstrap.execAndCapture(session, 'test', limit, 'test-input\n'), ready: settle(5) }
}

test('bootstrap diagnostics decode UTF-8 across stdout and stderr chunk boundaries', async () => {
    const { channel, result, ready } = capture(1024)
    await ready
    for (const byte of Buffer.from('café')) {
        channel.data$.next(Buffer.of(byte))
    }
    for (const byte of Buffer.from('失敗')) {
        channel.extendedData$.next([1, Buffer.of(byte)])
    }
    channel.eof$.next()
    const output = await result
    assert.equal(output.stdout, 'café')
    assert.equal(output.stderr, '失敗')
})

test('the session key is found however much was printed before it', async () => {
    const marker = 'IDPASSKEY:RegressionTestId/RegressionTestPasskey00000000000'
    for (const pieces of [
        [Buffer.alloc(1024, 0x2e), `${marker}\n`], // the cap is full when it arrives
        [Buffer.alloc(1000, 0x2e), `${marker}\n`], // it straddles the cap
        [Buffer.alloc(5000, 0x2e), marker.slice(0, 20), marker.slice(20, 41), `${marker.slice(41)}\n`], // in pieces, past the cap
        [Buffer.alloc(3000, 0x2e), 'IDPASSKEY:tooShort/x\n', Buffer.alloc(3000, 0x2e), `${marker}\n`], // after a false start
    ]) {
        const { channel, result, ready } = capture(1024)
        await ready
        for (const piece of pieces) {
            channel.data$.next(Buffer.from(piece))
        }
        channel.eof$.next()
        const output = await result
        assert.deepEqual(output.credentials, { id: 'RegressionTestId', passkey: 'RegressionTestPasskey00000000000' })
        assert.ok(Buffer.byteLength(output.stdout) <= 1024, 'more output was kept than the cap allows')
    }
})

test('a bootstrap whose output fills the cap still connects', async () => {
    ssh.sessions = []
    ssh.start = async () => {}
    ssh.openExecChannel = () => {
        const data$ = new Subject()
        setImmediate(() => {
            data$.next(Buffer.alloc(2048, 0x2e))
            data$.next(Buffer.from('IDPASSKEY:RegressionTestId/RegressionTestPasskey00000000000\n'))
        })
        return {
            data$, extendedData$: new Subject(), closed$: new Subject(), eof$: new Subject(),
            write: async () => {}, eof: async () => {},
        }
    }
    try {
        const credentials = await createBootstrap({ bootstrapCaptureLimit: 1024 }).run()
        assert.deepEqual(credentials, { id: 'RegressionTestId', passkey: 'RegressionTestPasskey00000000000' })
    } finally {
        ssh.openExecChannel = null
    }
})

test('other sessions are terminated when the profile says so, and not when it says no', () => {
    for (const killOtherSessions of [true, 'true', 'yes', 'on']) {
        assert.match(createBootstrap({ killOtherSessions }).buildCommand('tester').command, /^pkill etterminal -u tester; /)
    }
    for (const killOtherSessions of [false, 'false', 'no', 'off', '0', null, undefined, 0]) {
        assert.doesNotMatch(
            createBootstrap({ killOtherSessions }).buildCommand('tester').command, /pkill/, JSON.stringify(killOtherSessions),
        )
    }
})

test('a user that the file holds as a number is that user, and not root', async () => {
    const world = createTabbyLikeSSH()
    const asked = async user => {
        world.sessions.length = 0
        await world.create({ user, killOtherSessions: true }).run()
        return { user: world.sessions[0].profile.options.user, command: world.sessions[0].commands[0] }
    }
    assert.equal((await asked(1234)).user, '1234')
    assert.match((await asked(1234)).command, /^pkill etterminal -u 1234; /)
    assert.equal((await asked(7)).user, '7')
    // Nothing at all is a user to be asked for, as an empty one is.
    world.prompted = 'typed-at-the-prompt'
    assert.equal((await asked(null)).user, '')
    assert.match((await asked(null)).command, /^pkill etterminal -u typed-at-the-prompt; /)
    assert.equal((await asked(' alice ')).user, 'alice')
})

test("the port forwards of a linked profile are its own, and not the bootstrap's", async () => {
    const world = createTabbyLikeSSH()
    const forward = { type: 'Local', host: '127.0.0.1', port: 8080, targetAddress: 'web.internal', targetPort: 80 }
    world.profiles = [
        { id: 'ssh:office', type: 'ssh', name: 'office', options: { host: 'office', user: 'me', port: 22, jumpHost: 'ssh:bastion', forwardedPorts: [forward] } },
        { id: 'ssh:bastion', type: 'ssh', name: 'bastion', options: { host: 'bastion', user: 'gate', port: 22, forwardedPorts: [forward] } },
    ]
    await world.create({ host: 'et.internal', user: '', sshProfile: 'ssh:office', reuseSshProfileCredentials: true }).run()
    assert.equal(world.sessions.length, 2)
    for (const session of world.sessions) {
        assert.deepEqual(session.forwardsAtStart, [], `${session.profile.name} set up its port forwards for the bootstrap`)
    }
    // What is saved is what it was.
    assert.deepEqual(world.profiles.map(x => x.options.forwardedPorts), [[forward], [forward]])
})

test("the jump host's etterminal is told of its own fifo, and not of the destination's", () => {
    const jump = { credentials: { id: 'RegressionTestId', passkey: 'RegressionTestPasskey00000000000' }, jumpTo: { host: 'dest.internal', port: 2022 } }
    const argv = (options, to) => shellQuote.parse(
        createBootstrap(options).buildCommand('tester', to).command,
    ).join(' ')

    assert.equal(argv({ serverFifo: '/run/dest.fifo' }), 'etterminal --verbose=0 --serverfifo=/run/dest.fifo')
    assert.equal(
        argv({ serverFifo: '/run/dest.fifo' }, jump),
        'etterminal --verbose=0 --jump --dsthost=dest.internal --dstport=2022',
    )
    assert.equal(
        argv({ serverFifo: '/run/dest.fifo', jumpServerFifo: ' /run/jump.fifo ' }, jump),
        'etterminal --verbose=0 --serverfifo=/run/jump.fifo --jump --dsthost=dest.internal --dstport=2022',
    )
})

test('late SSH teardown of the destination cannot abort the jump bootstrap', async () => {
    const world = createTabbyLikeSSH()
    const bootstrap = world.create({ jumpHost: 'jump.internal' })
    let closeDestination
    bootstrap.sshSessionCreated$.subscribe(session => {
        if (session.profile.options.host === 'example.com') {
            const destroy = session.destroy.bind(session)
            session.destroy = () => new Promise(resolve => {
                closeDestination = () => resolve(destroy())
            })
        }
    })
    const credentials = await bootstrap.run()
    world.openExecChannel = () => {
        const channel = silentChannel()
        channel.write = async () => {
            await closeDestination()
            channel.data$.next(Buffer.from(`IDPASSKEY:${credentials.id}/${credentials.passkey}`))
        }
        return channel
    }
    const result = await bootstrap.run({ credentials, jumpTo: { host: 'dest.internal', port: 2022 } })
    assert.deepEqual(result, credentials)
})

test('a failed jump bootstrap hides individual credentials in the remote output', async () => {
    const world = createTabbyLikeSSH()
    const credentials = { id: 'RegressionTestId', passkey: 'RegressionTestPasskey00000000000' }
    const bootstrap = world.create({ jumpHost: 'jump.internal' })
    world.openExecChannel = () => {
        const channel = silentChannel()
        channel.write = async () => {
            channel.extendedData$.next([1, Buffer.from(`denied ${credentials.id} with ${credentials.passkey}`)])
            channel.eof$.next()
        }
        return channel
    }
    await assert.rejects(bootstrap.run({ credentials, jumpTo: { host: 'dest.internal', port: 2022 } }),
        /denied \[redacted\] with \[redacted\]/)
})

test('jump credentials travel over channel stdin, never remote argv', async () => {
    const world = createTabbyLikeSSH()
    const credentials = { id: 'RegressionTestId', passkey: 'RegressionTestPasskey00000000000' }
    const bootstrap = world.create({ jumpHost: 'jump.internal' })
    await bootstrap.run({ credentials, jumpTo: { host: 'dest.internal', port: 2022 } })

    const session = world.sessions[0]
    assert.deepEqual(session.inputs, [`${credentials.id}/${credentials.passkey}_xterm-256color\n`])
    assert.equal(session.eofCount, 1)
    assert.equal(session.commands.length, 1)
    assert.doesNotMatch(session.commands[0], /RegressionTestId|RegressionTestPasskey/)
    assert.match(session.commands[0], /^etterminal /)
})
