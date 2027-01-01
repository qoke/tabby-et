import { Injector } from '@angular/core'
import colors from 'ansi-colors'
import { Socket } from 'net'
import { Observable, ReplaySubject, Subject } from 'rxjs'
import stripAnsi from 'strip-ansi'
import { ConfigService, LogService } from 'tabby-core'
import { BaseSession, InputProcessor, UTF8SplitterMiddleware } from 'tabby-terminal'
import { KeyboardInteractivePrompt, SSHSession } from 'tabby-ssh'

import { ETProfile } from '../api/interfaces'
import { ETClientConnection, ETConnectionState, ETOutbound } from '../protocol/connection'
import {
    CATCHUP_ANSWER_TIMEOUT, DEFAULT_ET_PORT, ETPacketType, INITIAL_RESPONSE_TIMEOUT, JUMP_REGISTRATION_GRACE,
    MAX_CATCHUP_ANSWER_TIMEOUT, PING_TIMEOUT, TERMINAL_CHUNK_SIZE,
} from '../protocol/constants'
import {
    decodeInitialResponse, decodeTerminalBuffer, encodeInitialPayload,
    encodeTerminalBuffer, encodeTerminalInfo,
} from '../protocol/messages'
import { ETBootstrap, ETCredentials } from './bootstrap'
import { redactCredentials, sanitizeLogText } from '../redact'
import { resolveEnvironment, resolveFlag, resolvePort, resolveScripts, resolveText } from './options'
import { ETPortForwardHandler } from './portForwarding'

/**
 * What start() fails with when the session was destroyed while it was starting.
 *
 * It is not a connection failure: the tab was closed, the user asked for a new
 * session, or the connection ended and already said why. Callers can tell it
 * apart so that they do not report a teardown as an error.
 */
export class ETSessionDestroyedError extends Error {
    constructor () {
        super('The session was closed before it finished connecting')
    }
}

export class ETSession extends BaseSession {
    get serviceMessage$ (): Observable<string> { return this.serviceMessage }
    get keyboardInteractivePrompt$ (): Observable<KeyboardInteractivePrompt> { return this.kiPrompt }
    get connectionState$ (): Observable<ETConnectionState> { return this.connectionStateSubject }
    /** The bootstrap SSH session, needed by the keyboard-interactive panel. */
    get bootstrapSession$ (): Observable<SSHSession> { return this.bootstrapSession }

    connectionState: ETConnectionState = 'connecting'
    forwards: ETPortForwardHandler

    private serviceMessage = new Subject<string>()
    private kiPrompt = new Subject<KeyboardInteractivePrompt>()
    private connectionStateSubject = new Subject<ETConnectionState>()
    private bootstrapSession = new ReplaySubject<SSHSession>(1)

    private connection: ETClientConnection|null = null
    private bootstrap: ETBootstrap|null = null
    private credentials: ETCredentials|null = null
    /** The reachability probe, while it is in flight. */
    private probe: Socket|null = null
    private keepaliveTimer: any = null
    private awaitingKeepalive = false
    /** How our data was leaving when the keepalive last looked. */
    private lastOutbound: ETOutbound|null = null
    /** When the session last resumed. */
    private resumedAt = 0
    /** How many links in a row were given up before the server had answered a catch-up. */
    private unanswered = 0
    /** When we last saw INBOUND traffic. Outbound writes deliberately do not count. */
    private lastInboundAt = 0
    private lastSize = { columns: 0, rows: 0 }
    private initialResponse: { resolve: () => void, reject: (e: Error) => void }|null = null
    private droppedInputSinceReconnect = false
    /** Input is being refused while connected, and the user has been told. */
    private refusingInput = false
    /** Each session owns one bootstrap and one ET connection. */
    private started = false
    /** Set by destroy(). start() stops at the next step once it is. */
    private disposed = false
    /** INITIAL_PAYLOAD has been written, so terminal input may follow it. */
    private inputEnabled = false

    constructor (
        private injector: Injector,
        public profile: ETProfile,
    ) {
        super(injector.get(LogService).create(`et-${profile.options.host}`))
        // Not the options as they are. A session whose scripts are not what
        // Tabby expects could not even be created, and a tab whose session
        // cannot be created stays blank and says nothing.
        this.setLoginScriptsOptions({ scripts: resolveScripts(profile.options.scripts) })
        this.middleware.push(new UTF8SplitterMiddleware())
        this.middleware.push(new InputProcessor(profile.options.input))

        this.forwards = new ETPortForwardHandler(
            this.logger,
            // The boolean matters here: a dropped PORT_FORWARD_DATA packet would
            // silently corrupt a tunnelled byte stream, so the handler needs to
            // know. No connection at all counts as a drop.
            (header, payload, urgent) => this.connection?.writePacket(header, payload, urgent) ?? false,
            (msg, options) => this.emitServiceMessage(msg, options),
            () => this.connection?.congested ?? false,
        )
    }

    // ---- lifecycle --------------------------------------------------------

    /**
     * Connect. Rejects with ETSessionDestroyedError if destroy() is called before
     * the session is live, whichever step happened to be in flight.
     */
    async start (): Promise<void> {
        this.throwIfDestroyed()
        if (this.started) {
            throw new Error('This ET session has already started')
        }
        this.started = true
        try {
            await this.connect()
        } catch (err) {
            this.throwIfDestroyed()
            // A refused or timed-out session can already own a live socket.
            await this.destroy()
            throw err
        }
    }

    /**
     * Every await in here is a point where the tab can be closed, or a new
     * session asked for. Tabby only destroys a session that is already open, and
     * a destroyed session that carried on would go live with nobody to own it:
     * a connection, a keepalive timer and bound local ports, until Tabby exits.
     */
    private throwIfDestroyed (): void {
        if (this.disposed) {
            throw new ETSessionDestroyedError()
        }
    }

    private async connect (): Promise<void> {
        const o = this.profile.options

        const host = resolveText(o.host)
        if (!host) {
            throw new Error('This profile has no host to connect to')
        }
        const port = resolvePort(o.port, DEFAULT_ET_PORT, 'etserver port')
        const jumpHost = resolveText(o.jumpHost)

        // 3 (computed early). With an ET-native jump host the destination may not
        // accept direct TCP at all, so we probe whatever we will actually connect to.
        const target = jumpHost
            ? { host: jumpHost, port: resolvePort(o.jumpPort, DEFAULT_ET_PORT, 'jump host port') }
            : { host, port }

        // 1. Fail fast if etserver is unreachable, exactly as `et` does.
        await this.ping(target.host, target.port)
        this.throwIfDestroyed()

        // 2. Bootstrap over SSH.
        this.emitServiceMessage(colors.bgBlue.black(' SSH ') + ' Starting the remote session')
        this.bootstrap = new ETBootstrap(this.injector, this.profile)
        this.bootstrap.sshSessionCreated$.subscribe(s => {
            this.bootstrapSession.next(s)
            s.serviceMessage$.subscribe(m => this.emitServiceMessage(m))
            s.keyboardInteractivePrompt$.subscribe(p => this.kiPrompt.next(p))
        })

        // The jump bootstrap may report messages containing the destination
        // credentials. Keep them available for redaction from here on.
        this.credentials = await this.bootstrap.run()
        this.throwIfDestroyed()

        // 2b. ET-native jump host: bootstrap the jump host with the same credentials.
        if (jumpHost) {
            this.emitServiceMessage(colors.bgBlue.black(' JUMP ') + ` Preparing ${jumpHost}`)
            this.credentials = await this.bootstrap.run({
                credentials: this.credentials,
                jumpTo: { host, port },
            })
            this.throwIfDestroyed()
        }

        this.connection = new ETClientConnection({
            host: target.host,
            port: target.port,
            id: this.credentials.id,
            passkey: this.credentials.passkey,
            maxReconnectAttempts: o.maxReconnectAttempts,
            // A jump host is told the key after etterminal has said that it
            // is ready, which is what we were waiting for to connect. For a
            // moment, to the jump host, the key is one it has never heard of.
            registrationGrace: jumpHost ? JUMP_REGISTRATION_GRACE : 0,
            // debugProtocol logs metadata only (header/length/sequence number);
            // payload bytes contain keystrokes and must never reach the log.
            debug: resolveFlag(this.injector.get(ConfigService).store.et.debugProtocol)
                ? line => this.logger.info(`[et-proto] ${line}`)
                : undefined,
        }, this.logger)

        this.connection.packet$.subscribe(p => this.handlePacket(p.header, p.payload))
        this.connection.state$.subscribe(s => this.onConnectionState(s))
        this.connection.drained$.subscribe(() => this.forwards.resume())
        this.connection.ended$.subscribe(reason => {
            this.emitServiceMessage(colors.bgRed.black(' X ') + ` ${reason}`)
            this.destroy()
        })

        await this.connection.connect()
        this.throwIfDestroyed()

        // 4. INITIAL_PAYLOAD / INITIAL_RESPONSE.
        await this.sendInitialPayload()
        this.throwIfDestroyed()

        // 5. Local listeners for forward tunnels.
        await this.forwards.startLocalForwards(o.forwardedPorts)
        this.throwIfDestroyed()

        // 6. Go live.
        // A reconnect may already be in progress. The connection owns its state.
        this.open = true
        this.sendTerminalInfo()
        this.startKeepalive()
        this.loginScriptProcessor?.executeUnconditionalScripts()
    }

    private ping (host: string, port: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = new Socket()
            this.probe = socket
            let settled = false
            const finish = (reachable: boolean) => {
                if (settled) {
                    return
                }
                settled = true
                if (this.probe === socket) {
                    this.probe = null
                }
                socket.destroy()
                if (reachable) {
                    resolve()
                } else {
                    reject(new Error(
                        `Could not reach the ET server at ${host}:${port}. `
                        + 'Check that etserver is running and the port is open.',
                    ))
                }
            }
            socket.setTimeout(PING_TIMEOUT)
            socket.once('timeout', () => finish(false))
            socket.once('error', () => finish(false))
            // destroy() closes the probe without an 'error'.
            socket.once('close', () => finish(false))
            socket.connect(port, host, () => finish(true))
        })
    }

    private sendInitialPayload (): Promise<void> {
        const o = this.profile.options
        const jumphost = !!resolveText(o.jumpHost)
        const payload = encodeInitialPayload({
            jumphost,
            reverseTunnels: this.forwards.buildReverseTunnelRequests(o, {
                // The server that binds the tunnels is the one we are talking
                // to, unless there is a jump host in between.
                ipv6: !jumphost && this.connection!.remoteFamily === 'IPv6',
            }),
            environmentVariables: resolveEnvironment(o.environmentVariables),
        })

        const promise = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.initialResponse = null
                reject(new Error('The ET server did not acknowledge the session'))
            }, INITIAL_RESPONSE_TIMEOUT)
            // The settle callbacks own the timer: a late INITIAL_RESPONSE after
            // timeout must not reject an already-failed start(), and the timer
            // must not outlive the wait.
            this.initialResponse = {
                resolve: () => {
                    clearTimeout(timer)
                    this.initialResponse = null
                    resolve()
                },
                reject: err => {
                    clearTimeout(timer)
                    this.initialResponse = null
                    reject(err)
                },
            }
        })
        if (!this.connection!.writePacket(ETPacketType.INITIAL_PAYLOAD, payload)) {
            // Turned away for its size. Nothing may be sent in its place: the
            // first packet that the server reads has to be this one, or
            // etserver aborts. So input stays off, and the session fails.
            this.initialResponse?.reject(new Error(
                'This profile is too large to announce to the ET server: its environment variables and tunnels '
                + `come to ${Math.ceil(payload.length / (1024 * 1024))} MiB`,
            ))
            return promise
        }
        this.inputEnabled = true
        return promise
    }

    // ---- packet routing ---------------------------------------------------

    private handlePacket (header: number, payload: Buffer): void {
        // Whatever it is, the server has said it: it has what it was sent.
        this.unanswered = 0
        if (header === ETPacketType.KEEP_ALIVE) {
            // The answer to a probe. It says that the link was alive when it
            // was asked, and not that anything is going on: if nothing is, the
            // next probe is due when it is due. Counted as traffic, an answer
            // would put off the probe after it, and only every other interval
            // would be probed at all.
            this.awaitingKeepalive = false
            return
        }
        // ET resets its keepalive timer on any other inbound traffic.
        this.noteInboundTraffic()
        try {
            switch (header) {
                case ETPacketType.TERMINAL_BUFFER:
                    this.emitOutput(decodeTerminalBuffer(payload))
                    break

                case ETPacketType.INITIAL_RESPONSE: {
                    const response = decodeInitialResponse(payload)
                    const pending = this.initialResponse
                    if (response.hasError) {
                        const reason = redactCredentials(stripAnsi(response.error ?? ''), this.credentials ?? undefined)
                        pending?.reject(new Error(`The ET server refused the session: ${reason}`))
                    } else {
                        pending?.resolve()
                    }
                    break
                }

                case ETPacketType.PORT_FORWARD_DESTINATION_REQUEST:
                case ETPacketType.PORT_FORWARD_DESTINATION_RESPONSE:
                case ETPacketType.PORT_FORWARD_DATA:
                    this.forwards.handlePacket(header, payload)
                    break

                default:
                    // Do NOT throw: an unknown header must not kill the session.
                    this.logger.warn(`Ignoring unknown ET packet type ${header}`)
            }
        } catch (err) {
            // A malformed packet (or a decoding bug) must not tear the session
            // down: it would be read as a socket failure and put us into the
            // reconnect loop, and a hostile peer could keep us there forever.
            // Drop the packet and carry on; a real desync still fails at the
            // Poly1305 check inside BackedReader.read, which DOES reconnect.
            this.logger.warn(`Dropping malformed ET packet (header ${header}): ${err}`)
        }
    }

    private onConnectionState (state: ETConnectionState): void {
        this.connectionState = state
        this.connectionStateSubject.next(state)
        if (state === 'reconnecting') {
            // Logged only: the tab shows a sticky toast from connectionState$
            // so this must not also land in the terminal or as a second toast.
            this.emitServiceMessage(
                colors.bgYellow.black(' ~ ') + ' Connection lost, attempting to resume the session...',
                { notify: false },
            )
        }
        if (state === 'connected' && this.open) {
            if (this.droppedInputSinceReconnect) {
                this.droppedInputSinceReconnect = false
                this.emitServiceMessage(
                    colors.bgYellow.black(' ~ ') + ' Some input was dropped while the connection was down',
                )
            }
            this.emitServiceMessage(colors.bgGreen.black(' OK ') + ' Session resumed', { notify: false })
            // A completed handshake is inbound proof of life, so the probe clock
            // starts fresh rather than firing immediately after every resume.
            this.noteInboundTraffic()
            this.lastOutbound = null
            this.resumedAt = Date.now()
            // The remote PTY size may have been changed by another client.
            this.sendTerminalInfo(true)
            // Whatever we sent to catch the server up is only known to have
            // arrived when the server answers, and a server with nothing to
            // say answers nothing. This gives it something to answer. It is
            // not waited for: the keepalive does its own asking.
            this.connection?.writePacket(ETPacketType.KEEP_ALIVE, Buffer.alloc(0), true)
        }
    }

    // ---- BaseSession contract ---------------------------------------------

    write (data: Buffer): void {
        // INITIAL_PAYLOAD has to be the first packet the server decrypts, and
        // etserver aborts - taking every user's session with it - if it is not.
        // Tabby forwards keystrokes to a session before it is open, so whatever
        // is typed while we are still connecting is dropped here. It could not
        // be sent early even in principle: encrypting it would take the nonce
        // that INITIAL_PAYLOAD needs.
        if (!this.connection || !this.inputEnabled) {
            return
        }
        // Chunk to match ET's own 16 KiB reads.
        for (let offset = 0; offset < data.length; offset += TERMINAL_CHUNK_SIZE) {
            const chunk = data.subarray(offset, offset + TERMINAL_CHUNK_SIZE)
            if (this.connection.writePacket(ETPacketType.TERMINAL_BUFFER, encodeTerminalBuffer(chunk))) {
                this.refusingInput = false
            } else if (this.connection.state !== 'connected') {
                // Reported once the session resumes.
                this.droppedInputSinceReconnect = true
            } else if (!this.refusingInput) {
                // Nothing will resume, so this has to be said now - and once,
                // however many chunks of the same paste are turned away.
                this.refusingInput = true
                this.emitServiceMessage(
                    colors.bgYellow.black(' ~ ')
                    + ' Input was dropped: the connection is not keeping up with what is waiting to be sent',
                )
            }
        }
        // NOTE: deliberately does NOT touch the keepalive. Sending bytes is no
        // evidence the link is alive; see noteInboundTraffic().
    }

    resize (columns: number, rows: number): void {
        if (!columns || !rows) {
            return
        }
        this.lastSize = { columns, rows }
        this.sendTerminalInfo()
    }

    private sendTerminalInfo (force = false): void {
        if (!this.connection || !this.lastSize.columns) {
            return
        }
        if (!force && !this.open) {
            return
        }
        this.connection.writePacket(ETPacketType.TERMINAL_INFO, encodeTerminalInfo({
            row: this.lastSize.rows,
            column: this.lastSize.columns,
            width: 0,
            height: 0,
        }))
    }

    kill (_signal?: string): void {
        // ET has no "kill the remote shell" packet. Closing the socket only detaches;
        // the remote session survives until its shell exits. See ETERNAL_TERMINAL.md D9.
        // BaseSession.destroy() remains the lifecycle owner (it emits closed$/destroyed$);
        // kill() only tears the transport down and must be safe to call from anywhere.
        this.stopKeepalive()
        this.connection?.shutdown()
    }

    async destroy (): Promise<void> {
        // Several owners can end a session - the tab, the connection's ended$,
        // a failed start() - and more than one of them usually does.
        if (this.disposed) {
            return
        }
        this.disposed = true
        this.stopKeepalive()
        this.probe?.destroy()
        // An SSH bootstrap may be parked on a prompt that nobody is going to
        // answer now; without this it, and start(), would wait forever. It is
        // also what disconnects SSH, however far that has got: super.destroy()
        // knows nothing of it.
        this.bootstrap?.cancel()
        this.forwards.dispose()
        this.connection?.shutdown()
        this.connection = null
        // Reject a pending INITIAL_RESPONSE wait so a start() that is still in
        // flight cannot outlive the session.
        this.initialResponse?.reject(new Error('Session destroyed'))
        this.initialResponse = null
        // shutdown() reports 'ended' for us, but only a session that got as far
        // as having a connection has one to shut down.
        if (this.connectionState !== 'ended') {
            this.connectionState = 'ended'
            this.connectionStateSubject.next('ended')
        }
        this.serviceMessage.complete()
        this.kiPrompt.complete()
        this.connectionStateSubject.complete()
        this.bootstrapSession.complete()
        await super.destroy()
    }

    async gracefullyKillProcess (): Promise<void> {
        this.kill()
    }

    supportsWorkingDirectory (): boolean {
        return !!this.reportedCWD
    }

    async getWorkingDirectory (): Promise<string|null> {
        return this.reportedCWD ?? null
    }

    async getChildProcesses (): Promise<any[]> {
        return []
    }

    emitServiceMessage (msg: string, options?: { notify?: boolean, log?: boolean }): void {
        const text = stripAnsi(msg)
        if (options?.notify !== false) {
            this.serviceMessage.next(redactCredentials(text, this.credentials ?? undefined))
        }
        if (options?.log !== false) {
            this.logger.info(sanitizeLogText(text, this.credentials ?? undefined))
        }
    }

    // ---- keepalive --------------------------------------------------------

    /** Effective probe interval in ms. ET clamps this to 1-5 seconds. */
    private get keepaliveIntervalMs (): number {
        const configured = this.profile.options.keepaliveInterval
        // A hand-edited config file can hold a string or null here. Math.max(NaN, 1)
        // is NaN, and setInterval(fn, NaN) fires every millisecond - which would
        // turn the probe below into a reconnect storm.
        const seconds = typeof configured === 'number' && Number.isFinite(configured) ? configured : 5
        return Math.min(Math.max(seconds, 1), 5) * 1000
    }

    private startKeepalive (): void {
        const interval = this.keepaliveIntervalMs
        this.stopKeepalive()
        this.noteInboundTraffic()
        this.keepaliveTimer = setInterval(() => {
            if (!this.connection || this.connection.state !== 'connected') {
                this.awaitingKeepalive = false
                this.lastOutbound = null
                return
            }
            const before = this.lastOutbound
            const now = this.connection.outbound
            this.lastOutbound = now
            if (Date.now() - this.lastInboundAt < interval) {
                // Traffic is arriving, so the link is demonstrably alive. ET resets
                // its keepalive timer on inbound traffic; there is nothing to probe.
                this.awaitingKeepalive = false
                return
            }
            if (before && now && before.connection === now.connection && before.held > 0 && now.taken > before.taken) {
                // More was waiting than the kernel would take, and it has
                // taken more since. It only does when the other end has
                // acknowledged what it was sent before, so the link is alive.
                // It is also slower than what it is asked to carry, and a
                // probe is waiting its turn behind all of that. The answer
                // may be a long time coming, and its absence says nothing.
                return
            }
            const unanswered = this.connection.awaitsConfirmation
            const patience = Math.min(CATCHUP_ANSWER_TIMEOUT * 2 ** this.unanswered, MAX_CATCHUP_ANSWER_TIMEOUT)
            if (unanswered && Date.now() - this.resumedAt < patience) {
                // The server has a catch-up to take in before it can answer
                // anything, and what has left us has not arrived for that.
                // Given up now, the link would be made again, the catch-up
                // sent again from its start, and given up again as early.
                return
            }
            if (this.awaitingKeepalive) {
                // A probe went out a full interval ago and NOTHING has come back.
                this.logger.info('Missed a keepalive; forcing a reconnect')
                if (unanswered) {
                    this.unanswered++
                }
                this.awaitingKeepalive = false
                this.lastOutbound = null
                this.connection.forceReconnect()
                return
            }
            // Urgent, and counted as sent even if it was turned away: with so
            // much waiting that there is no room for a probe, a link that was
            // alive would have been seen to carry some of it.
            this.connection.writePacket(ETPacketType.KEEP_ALIVE, Buffer.alloc(0), true)
            this.awaitingKeepalive = true
        }, interval)
    }

    /**
     * Record proof that the link is alive. INBOUND traffic only.
     *
     * Outbound writes must never clear `awaitingKeepalive`: they say nothing about
     * whether the peer is still there. Resetting on every keystroke meant a user
     * typing into a black-holed connection cleared the outstanding probe before
     * the next tick could notice it had gone unanswered, so the dead link was
     * never detected and the session never resumed - the exact failure ET exists
     * to prevent.
     *
     * What does say so is data that LEAVES while more of it is waiting than
     * the kernel will take: see the keepalive itself. Writing is not leaving.
     */
    private noteInboundTraffic (): void {
        this.awaitingKeepalive = false
        this.lastInboundAt = Date.now()
    }

    private stopKeepalive (): void {
        if (this.keepaliveTimer) {
            clearInterval(this.keepaliveTimer)
            this.keepaliveTimer = null
        }
    }

    /** Exposed for the "Force reconnect" hotkey and for tests. */
    forceReconnect (): void {
        this.connection?.forceReconnect()
    }
}
