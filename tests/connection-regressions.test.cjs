'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { createLoader, createLogger, waitFor } = require('./support/load.cjs')
const { createFakeEtServer } = require('./support/fakeEtServer.cjs')

const load = createLoader()
const { ETClientConnection } = load('src/protocol/connection.ts')
const { BackedWriter } = load('src/protocol/backedWriter.ts')
const { ETCrypto } = load('src/protocol/crypto.ts')
const { ProtoWriter } = load('src/protocol/protobuf.ts')
const { decodeCatchupBuffer } = load('src/protocol/messages.ts')
const FakeEtServer = createFakeEtServer(load)

const id = 'RegressionTestId'
const passkey = 'RegressionTestPasskey00000000000'
const TERMINAL_BUFFER = 1

async function startServer () {
    const server = new FakeEtServer({ id, passkey, strictSession: false })
    await server.listen()
    return server
}

function connectTo (server, options = {}) {
    return new ETClientConnection({
        host: '127.0.0.1', port: server.port, id, passkey, maxReconnectAttempts: 0, ...options,
    }, createLogger())
}

/** Hold openSocket() open after the TCP connect, until the test lets it go. */
function gateOpenSocket (connection) {
    const open = connection.openSocket.bind(connection)
    const gate = { socket: null, entered: false, release: null }
    const released = new Promise(resolve => { gate.release = resolve })
    connection.openSocket = async () => {
        gate.socket = await open()
        gate.entered = true
        await released
        return gate.socket
    }
    return gate
}

/** Run `then` each time the connection has worked out what to replay. */
function afterSizingCatchup (connection, then) {
    const recover = connection.writer.recover.bind(connection.writer)
    connection.writer.recover = (...args) => {
        const catchup = recover(...args)
        then()
        return catchup
    }
}

test('packets written during the recovery exchange reach the server in order', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        await connection.connect()
        connection.writePacket(TERMINAL_BUFFER, Buffer.from('one'))
        await waitFor(() => server.received.length === 1, 'the first packet')

        // Our catch-up has been sized and the exchange is not over: the
        // reference client holds its writer mutex here, so a write issued now
        // goes out on the new socket as soon as the exchange finishes.
        afterSizingCatchup(connection, () => {
            connection.writePacket(TERMINAL_BUFFER, Buffer.from('two'))
        })
        const states = []
        connection.state$.subscribe(state => states.push(state))
        server.dropConnection()
        await waitFor(() => states.includes('connected'), 'the session to resume')

        connection.writePacket(TERMINAL_BUFFER, Buffer.from('three'))
        await waitFor(() => server.received.length === 3 || server.failures.length > 0, 'all three packets')

        assert.deepEqual(server.failures, [])
        assert.deepEqual(server.payloads(TERMINAL_BUFFER), ['one', 'two', 'three'])
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('a failed recovery attempt still replays what was written during it', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        await connection.connect()
        connection.writePacket(TERMINAL_BUFFER, Buffer.from('one'))
        await waitFor(() => server.received.length === 1, 'the first packet')

        // First attempt: take a write mid-exchange, then lose the socket before
        // the exchange completes. Second attempt: run to completion.
        let attempts = 0
        afterSizingCatchup(connection, () => {
            attempts++
            if (attempts === 1) {
                connection.writePacket(TERMINAL_BUFFER, Buffer.from('two'))
                for (const socket of server.sockets) {
                    socket.destroy()
                }
            }
        })
        const states = []
        connection.state$.subscribe(state => states.push(state))
        server.dropConnection()
        await waitFor(() => states.includes('connected'), 'the session to resume', 8000)

        connection.writePacket(TERMINAL_BUFFER, Buffer.from('three'))
        await waitFor(() => server.received.length === 3 || server.failures.length > 0, 'all three packets')

        assert.deepEqual(server.failures, [])
        assert.deepEqual(server.payloads(TERMINAL_BUFFER), ['one', 'two', 'three'])
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('the writer hands a new socket only the packets no recovery covered', () => {
    const frames = []
    const socket = { write: frame => frames.push(frame) }
    const writer = new BackedWriter(new ETCrypto(passkey, 0))

    writer.attach(socket)
    writer.write(TERMINAL_BUFFER, Buffer.from('a'))
    assert.equal(frames.length, 1)

    writer.detach()
    writer.write(TERMINAL_BUFFER, Buffer.from('b')) // disconnected: goes out in the catch-up
    assert.equal(writer.recover(1).packets, 1)
    writer.write(TERMINAL_BUFFER, Buffer.from('c')) // mid-recovery: the catch-up missed it

    const replacement = []
    writer.attach({ write: frame => replacement.push(frame) })
    assert.equal(replacement.length, 1, 'exactly the packet the catch-up did not carry')
    assert.equal(replacement[0].readInt32BE(0), replacement[0].length - 4)

    // A fresh socket must not get another copy of the pending packets.
    writer.attach({ write: frame => replacement.push(frame) })
    assert.equal(replacement.length, 1, 'attaching again must not resend')
    assert.equal(writer.sequenceNumber, 3)
})

/**
 * Have `target[method]` fail the next time it is called, the way an allocation
 * fails in a process that has run out of memory. Returns what puts it back.
 */
function failOnce (target, method) {
    const real = target[method]
    const restore = () => { target[method] = real }
    target[method] = () => {
        restore()
        throw new RangeError('Array buffer allocation failed')
    }
    return restore
}

test('a packet that could not be made takes no nonce and no sequence number', () => {
    // Whichever of the two it is that there is no memory for: the packet
    // itself, or the room that it is kept in. The second packet is too large
    // to share a chunk, so that room has to be made for it.
    for (const [target, method] of [[require('tweetnacl'), 'secretbox'], [Buffer, 'allocUnsafeSlow']]) {
        const writer = new BackedWriter(new ETCrypto(passkey, 0))
        writer.attach({ write () {} })
        assert.equal(writer.write(TERMINAL_BUFFER, Buffer.from('one')), true)
        const restore = failOnce(target, method)
        try {
            assert.throws(() => writer.write(TERMINAL_BUFFER, Buffer.alloc(300 * 1024)), RangeError)
        } finally {
            restore()
        }
        assert.equal(writer.sequenceNumber, 1, `${method}: a packet that was never made was counted`)
        assert.equal(writer.write(TERMINAL_BUFFER, Buffer.from('three')), true)

        // The server takes each packet under the nonce that follows the last
        // one it took. A nonce that was spent on nothing leaves it unable to
        // take this packet, or any after it, and etserver aborts over that.
        writer.detach()
        const server = new ETCrypto(passkey, 0)
        const replay = decodeCatchupBuffer(writer.recover(0).message)
        assert.equal(replay.length, 2, `${method}: something was kept of a packet that was never made`)
        assert.deepEqual(replay.map(packet => server.decrypt(packet.subarray(2)).toString()), ['one', 'three'])
    }
})

test('a packet that could not be made is a packet that was dropped', () => {
    const logger = createLogger()
    const connection = new ETClientConnection({ host: '127.0.0.1', port: 1, id, passkey, maxReconnectAttempts: 0 }, logger)
    const restore = failOnce(require('tweetnacl'), 'secretbox')
    try {
        // Not thrown at whoever is writing: a tunnel that is told of a drop
        // closes its connection, and one that is thrown at just loses the data.
        assert.equal(connection.writePacket(TERMINAL_BUFFER, Buffer.from('lost')), false)
    } finally {
        restore()
    }
    assert.ok(logger.lines.some(line => /Could not make an ET packet/.test(line)), logger.lines.join('\n'))
    assert.equal(connection.writePacket(TERMINAL_BUFFER, Buffer.from('kept')), true)
})

test('shutting down during the TCP connect closes the socket that arrives late', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    const gate = gateOpenSocket(connection)
    try {
        const connecting = connection.connect()
        connecting.catch(() => {})
        await waitFor(() => gate.entered, 'the TCP connection')

        connection.shutdown()
        gate.release()

        await assert.rejects(connecting)
        await waitFor(() => gate.socket.destroyed, 'the late socket to be destroyed', 1000)
        await waitFor(() => server.connections === 0, 'the server to see the disconnect', 1000)
        assert.equal(connection.state, 'ended')
    } finally {
        connection.shutdown()
        gate.socket?.destroy()
        await server.close()
    }
})

test('shutting down during a reconnect attempt never resumes the session', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        await connection.connect()
        const gate = gateOpenSocket(connection)
        server.dropConnection()
        await waitFor(() => gate.entered, 'the reconnect attempt to open its socket')

        connection.shutdown()
        gate.release()

        await waitFor(() => gate.socket.destroyed, 'the late socket to be destroyed', 1000)
        await waitFor(() => server.connections === 0, 'the server to see the disconnect', 1000)
        assert.equal(connection.state, 'ended')
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('shutting down abandons a TCP connect that is still in flight', async () => {
    // 192.0.2.0/24 is reserved for documentation (RFC 5737): a connect to it
    // either hangs or fails at once, and both must end promptly on shutdown.
    const connection = new ETClientConnection({
        host: '192.0.2.1', port: 2022, id, passkey, maxReconnectAttempts: 0,
    }, createLogger())
    const connecting = connection.connect()
    connecting.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 50))

    const started = Date.now()
    connection.shutdown()
    await assert.rejects(connecting)
    assert.ok(Date.now() - started < 1000, 'connect() outlived shutdown()')
    assert.equal(connection.state, 'ended')
})

test('a catch-up of empty entries is refused before anything is made of it', async () => {
    const server = await startServer()
    const connection = connectTo(server, { maxReconnectAttempts: 2 })
    const reasons = []
    connection.ended$.subscribe(reason => reasons.push(reason))
    try {
        await connection.connect()
        const hostile = Buffer.alloc(1024 * 1024)
        for (let i = 0; i < hostile.length; i += 2) {
            hostile[i] = 0x0a
        }
        server.hooks.serverCatchup = () => hostile
        const revive = connection.reader.revive.bind(connection.reader)
        let revived = 0
        connection.reader.revive = (...args) => {
            revived++
            return revive(...args)
        }
        server.dropConnection()
        await waitFor(() => reasons.length > 0, 'the attempts to run out', 10000)

        assert.equal(revived, 0, 'a catch-up that holds no packet was accepted')
        assert.match(reasons[0], /after 2 attempts/)
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('cleartext handshake errors are not copied into persistent logs', async () => {
    const logger = createLogger()
    const connection = new ETClientConnection({ host: 'example.com', port: 2022, id, passkey, maxReconnectAttempts: 0 }, logger)
    connection.writeProto = async () => {}
    const hostile = `refused\n${id}/${passkey}\n\u001b[31msecret`
    const payload = new ProtoWriter().int32(1, 3).string(2, hostile).finish()
    const header = Buffer.alloc(8)
    header.writeBigInt64LE(BigInt(payload.length))
    const reader = { read: async size => size === 8 ? header : payload }

    assert.equal(await connection.sendConnectRequest({}, reader), 3)
    assert.equal(logger.lines.length, 1)
    assert.match(logger.lines[0], /connection handshake/)
    assert.doesNotMatch(logger.lines[0], /refused|RegressionTest|secret|\u001b/)
    connection.shutdown()
})

test('a blocking peer can finish a large catch-up before reading ours', async t => {
    const { EventEmitter } = require('node:events')
    const { ByteReader } = load('src/protocol/byteReader.ts')
    const { HANDSHAKE_TIMEOUT } = load('src/protocol/constants.ts')
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })

    // The peer writes its entire catch-up before reading ours. Our socket
    // will only drain when the peer can send the last byte of its message.
    const connection = connectTo({ port: 1 })
    const socket = new EventEmitter()
    socket.bytesRead = 0
    socket.pause = () => { socket.paused = true }
    socket.resume = () => { socket.paused = false }
    socket.write = () => false
    const reader = new ByteReader(socket)
    const incoming = bytes => {
        socket.bytesRead += bytes.length
        socket.emit('data', bytes)
    }
    // A default SequenceHeader, then a catch-up with a large unknown field.
    const body = new ProtoWriter().bytes(2, Buffer.alloc(8 * 1024 * 1024)).finish()
    const headers = Buffer.alloc(16)
    headers.writeBigInt64LE(BigInt(body.length), 8)
    incoming(headers)
    const recovery = connection.recover(socket, reader)
    recovery.catch(() => {})
    try {
        await new Promise(resolve => setImmediate(resolve))
        incoming(body.subarray(0, -1))
        t.mock.timers.tick(HANDSHAKE_TIMEOUT / 2)
        assert.ok(!socket.paused, 'the client stopped reading while waiting for its own socket to drain')
        incoming(body.subarray(-1))
        t.mock.timers.tick(HANDSHAKE_TIMEOUT / 2)
        socket.emit('drain')
        await recovery
    } finally {
        socket.emit('close')
        reader.dispose()
        connection.shutdown()
    }
})

test('a session lost with an unconfirmed catch-up observes the reconnect limit', async () => {
    const server = await startServer()
    const connection = connectTo(server, { maxReconnectAttempts: 1 })
    const reasons = []
    connection.ended$.subscribe(reason => reasons.push(reason))
    try {
        await connection.connect()
        connection.forceReconnect()
        connection.writePacket(TERMINAL_BUFFER, Buffer.from('during the outage'))
        await waitFor(() => connection.state === 'connected', 'first reconnect')
        assert.equal(connection.awaitsConfirmation, true)

        server.dropConnection()
        await waitFor(() => reasons.length || server.handshakes > 2, 'the retry limit to be enforced')
        assert.equal(server.handshakes, 2, 'attempted another reconnect without confirmation')
        assert.match(reasons[0], /after 1 attempts/)
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('a second connect cannot replace a live socket or compete with a reconnect', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        await connection.connect()
        await assert.rejects(connection.connect(), /already/)
        assert.equal(connection.state, 'connected')
        connection.forceReconnect()
        await assert.rejects(connection.connect(), /already/)
        assert.equal(connection.state, 'reconnecting')
        assert.equal(server.handshakes, 1)
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('shutdown from a drain callback leaves the connection ended', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        connection.drained$.subscribe(() => connection.shutdown())
        await connection.connect()
        assert.equal(connection.state, 'ended')
    } finally {
        connection.shutdown()
        await server.close()
    }
})

test('a bad frame buffered alongside the handshake starts recovery', async () => {
    const server = await startServer()
    const connection = connectTo(server)
    try {
        const request = connection.sendConnectRequest.bind(connection)
        connection.sendConnectRequest = async (socket, reader) => {
            const status = await request(socket, reader)
            socket.emit('data', Buffer.from([0, 0, 0, 2, 1, TERMINAL_BUFFER]))
            return status
        }
        await connection.connect()
        assert.equal(connection.state, 'reconnecting')
    } finally {
        connection.shutdown()
        await server.close()
    }
})
