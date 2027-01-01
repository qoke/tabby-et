import { parse } from 'shell-quote'
import { DEFAULT_ET_PORT } from './protocol/constants'

export interface ETQuickConnectTarget {
    host: string
    user?: string
    port: number
}

/** Options of the `et` command that are followed by a value. */
const OPTIONS_WITH_A_VALUE = new Set([
    '-u', '--username', '--host', '-p', '--port', '-c', '--command', '--terminal-path', '-t', '--tunnel',
    '-r', '--reversetunnel', '--jumphost', '--jport', '--jserverfifo', '-v', '--verbose', '-k', '--keepalive',
    '-l', '--logdir', '--ssh-socket', '--telemetry', '--serverfifo', '--ssh-option',
])

/**
 * Parse a port, falling back to the ET default for anything that is not a real
 * TCP port. `parseInt` alone is not enough: it happily yields 0, negatives and
 * values past 65535, which then fail deep inside net.connect instead of here.
 */
function parsePortOrDefault (text: string): number {
    const parsed = /^\d+$/.test(text) ? Number(text) : NaN
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : DEFAULT_ET_PORT
}

/**
 * Keep quoted arguments together and stop at the first shell operator.
 * A pasted command is never executed and has no access to our environment.
 */
function commandWords (raw: string): string[] {
    const words: string[] = []
    try {
        for (const token of parse(raw, key => '$' + key)) {
            if (typeof token === 'string') {
                words.push(token)
            } else if ('pattern' in token) {
                // A URL with a query string looks like a shell glob.
                words.push(token.pattern)
            } else {
                break
            }
        }
    } catch {
        // An incomplete shell expression while typing is not a destination.
        return []
    }
    return words.slice(1)
}

/**
 * What an `et` command line says of where to connect to: the destination,
 * which is the first word that is neither an option nor the value of one, and
 * the options that say the same things.
 */
function readCommandLine (words: string[]): { destination: string, port?: string, user?: string, host?: string } {
    const said: { destination: string, port?: string, user?: string, host?: string } = { destination: '' }
    for (let i = 0; i < words.length; i++) {
        const word = words[i]
        if (word === '--') {
            said.destination ||= words[i + 1] ?? ''
            break
        }
        if (!word.startsWith('-')) {
            said.destination ||= word
            continue
        }
        // Long options take =value. Short ones also accept -p2223.
        const name = word.startsWith('--') ? word.split('=', 1)[0] : word.slice(0, 2)
        if (!OPTIONS_WITH_A_VALUE.has(name)) {
            continue
        }
        const value = word.length > name.length
            ? word.slice(name.length).replace(/^=/, '')
            : words[++i] ?? ''
        if (name === '-p' || name === '--port') {
            said.port = value
        } else if (name === '-u' || name === '--username') {
            said.user = value
        } else if (name === '--host') {
            said.host = value
        }
    }
    return said
}

/**
 * A password in `user:password@host` userinfo is not part of a username. Drop
 * it rather than passing it to the SSH server or keeping it in a profile name.
 */
function stripPassword (user: string): string {
    const colon = user.indexOf(':')
    return colon >= 0 ? user.slice(0, colon) : user
}

/**
 * Pure parser behind ETProfilesService.quickConnect.
 *
 * Accepts "user@host", "user@host:2022" and "user@[::1]:2022", an address
 * that starts with "et://", and an `et` command line, so that one can be
 * pasted. Never throws and always produces a port in 1-65535: a port that
 * cannot be read, or that is out of range, is the default, and unbalanced
 * brackets degrade to a best-effort host. A password in userinfo is discarded;
 * only the username is kept.
 */
export function parseQuickConnectQuery (query: string): ETQuickConnectTarget {
    const raw = query.trim()
    if (!/^et\s/i.test(raw)) {
        return parseAddress(raw)
    }

    const line = readCommandLine(commandWords(raw))
    const destination = parseAddress(line.destination)
    const target = line.host ? parseAddress(line.host, destination) : destination
    if (line.port !== undefined) {
        target.port = parsePortOrDefault(line.port)
    }
    if (line.user) {
        target.user = stripPassword(line.user)
    }
    return target
}

function parseAddress (raw: string, defaults?: ETQuickConnectTarget): ETQuickConnectTarget {
    if (/^et:\/\//i.test(raw)) {
        raw = raw.slice(5).split(/[/?#]/, 1)[0]
    }
    let user = defaults?.user
    let port = defaults?.port ?? DEFAULT_ET_PORT

    if (raw.includes('@')) {
        const parts = raw.split(/@/g)
        raw = parts[parts.length - 1]
        user = stripPassword(parts.slice(0, parts.length - 1).join('@'))
    }
    if (raw.includes('[')) {
        // Bracketed IPv6, optionally ":port" after the ']'. The ']' may be
        // missing in malformed input - treat the whole remainder as the host
        // instead of crashing on undefined. What follows the ']' is a port
        // only behind a ':'.
        const after = raw.split(']')
        const rest = after.length > 1 ? after[1] : ''
        if (rest.startsWith(':')) {
            port = parsePortOrDefault(rest.substring(1))
        }
        raw = after[0].substring(1)
    } else if ((raw.match(/:/g) ?? []).length === 1) {
        // Exactly one ':' means host:port. Bare IPv6 hosts (::1) contain
        // multiple colons and never carry a port in this shorthand.
        port = parsePortOrDefault(raw.split(':')[1])
        raw = raw.split(':')[0]
    }

    return { host: raw, user, port }
}
