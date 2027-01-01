'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { createLoader } = require('./support/load.cjs')

const { ByteReader } = createLoader()('src/protocol/byteReader.ts')

test('a second read cannot take the prefix of an unfinished read', async () => {
    const socket = new PassThrough()
    const reader = new ByteReader(socket)
    const first = reader.read(4)
    first.catch(() => {})
    try {
        socket.write('ab')
        await assert.rejects(reader.read(2), /concurrent reads/)
        socket.write('cd')
        assert.equal((await first).toString(), 'abcd')
    } finally {
        reader.dispose()
        socket.destroy()
    }
})

for (const method of ['peek', 'takeNow']) {
    test(`${method}(0) returns an empty buffer even when nothing has arrived`, () => {
        const socket = new PassThrough()
        const reader = new ByteReader(socket)
        try {
            assert.deepEqual(reader[method](0), Buffer.alloc(0))
            socket.write('ab')
            assert.deepEqual(reader[method](0), Buffer.alloc(0))
            assert.equal(reader.takeNow(2).toString(), 'ab')
            reader.dispose()
            assert.equal(reader[method](0), null)
        } finally {
            reader.dispose()
            socket.destroy()
        }
    })
}
