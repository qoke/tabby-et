'use strict'

// Everything an ETSession needs around it: a scripted SSH bootstrap, an
// injector, a profile, and a fake etserver for it to connect to.

const { createLoader, createLogger, Subject, ReplaySubject } = require('./load.cjs')
const { createFakeEtServer } = require('./fakeEtServer.cjs')
const { createSSHSession } = require('./tabbySSH.cjs')

const id = 'RegressionTestId'
const passkey = 'RegressionTestPasskey00000000000'

/** `lifecycle` is that of the SSH session: see tabbySSH.cjs. */
function createSessionFixture ({ lifecycle = 'master' } = {}) {
    /**
     * The bootstrap's SSH session, scripted. `behavior.start` lets a test hold
     * the login open, and `behavior.connect` the connection before it. The exec
     * channel always prints the session key. `profiles` are the SSH profiles
     * that the ET profile can link to.
     */
    const ssh = { sessions: [], behavior: {}, profiles: [], uniqueIds: false, issued: 0 }
    class SSHSession extends createSSHSession(lifecycle, {
        connect: session => ssh.behavior.connect?.(session),
        prompt: session => ssh.behavior.start?.(session),
        get prompted () { return ssh.behavior.prompted },
    }) {
        constructor (injector, profile) {
            super(injector, profile)
            this.inputs = []
            this.eofCount = 0
            ssh.sessions.push(this)
        }

        async openExecChannel (command) {
            this.command = command
            // etterminal makes up the id and the key, so no two are alike.
            this.id = ssh.uniqueIds ? `RegressionTest${String(ssh.issued++).padStart(2, '0')}` : id
            const data$ = new ReplaySubject(1)
            data$.next(Buffer.from(`motd noise\nIDPASSKEY:${this.id}/${passkey}\n`))
            return {
                data$, extendedData$: new Subject(), closed$: new Subject(), eof$: new Subject(),
                write: async data => { this.inputs.push(Buffer.from(data).toString()) },
                eof: async () => { this.eofCount++ },
            }
        }
    }

    const load = createLoader({
        'tabby-ssh': { PortForwardType: { Local: 'Local', Remote: 'Remote' }, SSHSession, KeyboardInteractivePrompt: class KeyboardInteractivePrompt {} },
    })
    const core = load.modules['tabby-core']
    const FakeEtServer = createFakeEtServer(load)

    function createInjector () {
        const services = new Map([
            [core.LogService, { create: () => createLogger() }],
            [core.ConfigService, { store: { et: { debugProtocol: false, defaultEtterminalPath: null } } }],
            [core.ProfilesService, {
                getConfigProxyForProfile: profile => profile,
                getProfiles: async () => JSON.parse(JSON.stringify(ssh.profiles)),
            }],
        ])
        return { get: token => services.get(token) }
    }

    function createProfile (port, options = {}) {
        return {
            type: 'et',
            name: 'test',
            options: {
                host: '127.0.0.1',
                port,
                user: 'tester',
                sshProfile: null,
                sshPort: 22,
                etterminalPath: null,
                serverFifo: null,
                killOtherSessions: false,
                verbose: 0,
                bootstrapCaptureLimit: null,
                keepaliveInterval: 5,
                maxReconnectAttempts: 0,
                warnOnClose: null,
                forwardedPorts: [],
                forwardAgent: false,
                environmentVariables: {},
                jumpHost: null,
                jumpPort: 2022,
                jumpSshProfile: null,
                jumpSshPort: 22,
                input: {},
                scripts: [],
                ...options,
            },
        }
    }

    async function startServer (options = {}) {
        ssh.sessions = []
        ssh.behavior = {}
        ssh.profiles = []
        ssh.uniqueIds = !!options.acceptAnyId
        ssh.issued = 0
        const server = new FakeEtServer({ id, passkey, ...options })
        await server.listen()
        return server
    }

    return { load, ssh, createInjector, createProfile, startServer, id, passkey }
}

module.exports = { createSessionFixture }
