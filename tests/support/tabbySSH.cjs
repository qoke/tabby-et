'use strict'

// tabby-ssh's SSHSession as the plugin meets it: what start() goes through, and
// what destroy() does about that, which depends on the Tabby. And russh's client
// under it, since what goes wrong is mostly a client that was disconnected
// twice, or never.
//
// Two things that the real ones do are left out, since the plugin can do nothing
// about either. tabby-ssh destroys a session by itself once its client has
// disconnected, which on 'pr-11649' disconnects the client a second time. And
// russh ignores disconnect() while it waits for keyboard-interactive answers:
// see ETBootstrap.cancel().

const { test } = require('node:test')

const { Subject } = require('./load.cjs')

/**
 * How an SSHSession is destroyed, by the Tabby that it is from.
 *
 * - pr-11649: the fork that has Tabby PR #11649 on an older Tabby. destroy()
 *   takes it for granted that there is a client, and throws if there is none. It
 *   disconnects every time that it is called, and nobody catches the error.
 * - master: Tabby since PR #11873. Only the first destroy() does anything. If
 *   there is no client yet, it disconnects nothing, and start() carries on as if
 *   it had not been called.
 * - master-fixed: what is proposed for Tabby. As on master, but start() looks
 *   after each wait whether the session has been destroyed. If it has, start()
 *   disconnects the client and rejects.
 */
const LIFECYCLES = ['pr-11649', 'master', 'master-fixed']

/** A connection to a server. The client before the login and the one after share it. */
class Connection {
    constructor (host) {
        this.host = host
        this.open = true
        /** How often it was told to disconnect, through either client. */
        this.disconnects = 0
        /** What the server was asked and has not answered. russh does one thing at a time. */
        this.request = null
        this.forwardedTo = null
    }
}

class SSHClient {
    constructor (connection) {
        this.connection = connection
        this.destructed = false
    }

    async disconnect () {
        this.destructed = true
        this.connection.disconnects++
        await this.connection.request?.catch(() => null)
        if (!this.connection.open) {
            throw new Error('SendError')
        }
        this.connection.open = false
    }

    /** Logging in uses this client up, and gives another for the same connection. */
    async authenticate (ask) {
        if (this.destructed) {
            throw new Error('Object has been destructed')
        }
        this.connection.request = ask()
        const accepted = await this.connection.request
        this.connection.request = null
        if (accepted === false) {
            return null
        }
        this.destructed = true
        return new AuthenticatedSSHClient(this.connection)
    }
}

class AuthenticatedSSHClient extends SSHClient {
    async openTCPForwardChannel (target) {
        this.connection.forwardedTo = target
        return { from: this.connection.host, to: target }
    }
}

/**
 * An SSHSession class with one of the lifecycles. `script` says what the session
 * meets on the way, and a test holds start() up by returning a promise from it:
 *
 * - connect(session): the server, up to and including the host key dialog. There
 *   is no client until this is over.
 * - prompt(session): the user, at a password dialog or at a prompt in the tab.
 * - authenticate(session): the server again. It refuses the login with false.
 * - prompted: the user name that is typed in when the profile has none.
 * - passwordStorage: Tabby's, which all its SSH sessions share.
 */
function createSSHSession (lifecycle, script) {
    return class SSHSession {
        constructor (_injector, profile) {
            this.profile = profile
            this.jumpChannel = null
            this.authUsername = null
            this.open = false
            this.started = false
            this.connection = null
            this.previouslyDisconnected = false
            this.passwordStorage = script.passwordStorage ?? { deletePassword: async () => {} }
            this.serviceMessage$ = new Subject()
            this.keyboardInteractivePrompt$ = new Subject()
            this.willDestroy$ = new Subject()
        }

        /** Whether there is still a connection to the server. */
        get connected () {
            return !!this.connection?.open
        }

        get disconnects () {
            return this.connection?.disconnects ?? 0
        }

        async start () {
            this.started = true
            // tabby-ssh sets up whatever forwards its profile has, once it is in.
            this.forwardsAtStart = [...this.profile.options.forwardedPorts ?? []]
            this.via = this.jumpChannel
            this.jumpChannel = null
            await script.connect?.(this)
            this.connection = new Connection(this.profile.options.host)
            this.ssh = new SSHClient(this.connection)
            this.stopIfDestroyed()

            const user = this.profile.options.user || script.prompted
            this.authUsername = (user?.startsWith('$') ? process.env[user.slice(1)] : null) ?? user ?? null
            await script.prompt?.(this)
            this.stopIfDestroyed()

            const client = await this.ssh.authenticate(async () => script.authenticate?.(this))
            if (!client) {
                // To start(), a server that hangs up has refused the login, and
                // not been left, though the session has been destroyed for it.
                if (!this.previouslyDisconnected) {
                    this.stopIfDestroyed()
                }
                // Where this is the connection going in the middle of a key, and
                // not the server refusing it, tabby-ssh does not know better.
                this.ssh.disconnect().catch(() => null)
                void this.passwordStorage.deletePassword(this.profile, this.authUsername)
                throw new Error('Authentication rejected')
            }
            this.ssh = client
            this.stopIfDestroyed()
            this.open = true
        }

        stopIfDestroyed () {
            if (lifecycle === 'master-fixed' && this.destroyed) {
                this.ssh.disconnect().catch(() => null)
                throw new Error('SSH session was destroyed while connecting')
            }
        }

        async destroy () {
            if (lifecycle === 'pr-11649') {
                this.announceDestruction()
                this.disconnecting = this.ssh.disconnect()
                return
            }
            if (this.destroyed) {
                return
            }
            this.destroyed = true
            this.open = false
            this.announceDestruction()
            if (this.ssh && !this.previouslyDisconnected) {
                await this.ssh.disconnect().catch(() => null)
            }
        }

        announceDestruction () {
            this.willDestroy$.next()
            this.willDestroy$.complete()
            this.serviceMessage$.complete()
        }

        /** The connection drops, for which tabby-ssh destroys the session, from a timer. */
        drop () {
            this.connection.open = false
            this.previouslyDisconnected = true
            setTimeout(() => {
                void this.destroy()
                // 'pr-11649' disconnects even so. That error is tabby-ssh's own.
                this.disconnecting?.catch(() => null)
            })
        }
    }
}

/** A test that has to pass whichever Tabby the plugin is in. */
function testEachLifecycle (name, run) {
    for (const lifecycle of LIFECYCLES) {
        test(`${name} (${lifecycle})`, t => run(lifecycle, t))
    }
}

module.exports = { createSSHSession, testEachLifecycle }
