'use strict'

// What is checked before anything is released, and by whom. The build
// compiles file by file and checks no types, and a Tabby that starts says
// nothing of a plugin that it could not load: both have to be looked for.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')

/** The text of one job of a workflow. */
function job (workflow, name) {
    const text = read(`.github/workflows/${workflow}`)
    const start = text.search(new RegExp(`^  ${name}:$`, 'm'))
    assert.notEqual(start, -1, `${workflow} has no job called ${name}`)
    const rest = text.slice(start + name.length + 3)
    const end = rest.search(/^  [A-Za-z][\w-]*:$/m)
    return end === -1 ? rest : rest.slice(0, end)
}

test('the types of the plugin are checked, against Tabby master', () => {
    const scripts = JSON.parse(read('package.json')).scripts
    assert.equal(scripts.typecheck, 'node scripts/typecheck.mjs')
    assert.ok(fs.existsSync(path.join(root, 'scripts/typecheck.mjs')))

    const typecheck = job('build.yml', 'typecheck')
    // Tabby PR #11649, which the plugin needs, was merged into master.
    assert.match(typecheck, /repository: Eugeny\/tabby\n/)
    assert.match(typecheck, /ref: master\n/)
    // Tabby cannot be installed without the tags of its releases.
    assert.match(typecheck, /fetch-depth: 0/)
    assert.match(typecheck, /yarn run build:typings/)
    assert.match(typecheck, /run: npm run typecheck/)
    assert.match(typecheck, /TABBY_DIR: /)
    assert.match(read('.github/workflows/build.yml'), /^permissions:\n  contents: read$/m)
})

test('Tabby is started with the plugin, and asked whether the plugin is there', () => {
    assert.ok(fs.existsSync(path.join(root, 'scripts/smoke-tabby.mjs')))
    const smoke = job('tabby-preview.yml', 'linux-smoke')
    assert.match(smoke, /needs: plugin/)
    assert.match(smoke, /repository: Eugeny\/tabby\n/)
    assert.match(smoke, /fetch-depth: 0/)
    assert.match(smoke, /name: tabby-et-plugin/)
    assert.match(smoke, /yarn run build/)
    assert.match(smoke, /scripts\/smoke-tabby\.mjs --tabby tabby --plugin plugins\/tabby-eternal-terminal/)

    const plugin = job('tabby-preview.yml', 'plugin')
    assert.match(plugin, /Check the requested Tabby ref/)
    assert.match(plugin, /TABBY_REF/)

    // And where it is only launched, it is launched with the plugin.
    const launched = job('tabby-preview.yml', 'macos-smoke')
    assert.match(launched, /name: tabby-et-plugin/)
    assert.match(launched, /TABBY_PLUGINS=/)
    assert.match(launched, /Could not load eternal-terminal: /)
})

test('the plugin is compiled for what zone.js can follow, and the package is checked for it', () => {
    const target = JSON.parse(read('tsconfig.json')).compilerOptions.target
    assert.match(target, /^es(5|6|2015|2016)$/i, `compiled for ${target}`)
    assert.match(read('scripts/check-bundle.mjs'), /isAwaitExpression/)
})

test('the workflows use the Node that Tabby is built with, and nothing in them runs on Node 20', () => {
    // What an action itself runs on is its own choice, and GitHub has Node 20
    // and Node 24 for that. These are the first versions that run on Node 24.
    const first = { checkout: 5, 'setup-node': 5, 'upload-artifact': 6, 'download-artifact': 7 }
    for (const name of fs.readdirSync(path.join(root, '.github/workflows'))) {
        const workflow = read(`.github/workflows/${name}`)
        for (const [, used] of workflow.matchAll(/uses: (.*)$/gm)) {
            const [, action, major] = used.match(/^actions\/([\w-]+)@[0-9a-f]{40} # v(\d+)\.\d+\.\d+$/) ?? []
            assert.ok(action, `${name} does not pin ${used} to a commit, with its version behind it`)
            assert.ok(Number(major) >= first[action], `${name} runs ${used} on Node 20`)
        }
        const versions = [...workflow.matchAll(/node-version: (.*)$/gm)].map(x => x[1])
        assert.deepEqual([...new Set(versions)], ["'22'"], name)
    }
    // The types say what there is to call. Those of a newer Node have more.
    assert.match(JSON.parse(read('package.json')).devDependencies['@types/node'], /^\^22\./)
})

test('npm publishing is isolated from build code behind release approval', () => {
    const workflow = read('.github/workflows/publish.yml')
    const build = job('publish.yml', 'build')
    const publish = job('publish.yml', 'publish')

    assert.doesNotMatch(build, /id-token:\s*write/)
    assert.doesNotMatch(build, /npm publish/)
    assert.match(build, /npm pack --ignore-scripts/)
    assert.match(build, /actions\/upload-artifact@/)

    assert.match(publish, /needs: build/)
    assert.match(publish, /if: github.event_name == 'push'/)
    assert.match(publish, /environment: release/)
    assert.match(publish, /id-token: write/)
    assert.match(publish, /actions\/download-artifact@/)
    assert.match(publish, /git merge-base --is-ancestor/)
    assert.match(publish, /npm publish "\$package" --access public --ignore-scripts/)
    assert.doesNotMatch(publish, /npm (?:ci|test|run build|pack)\b/)
    assert.doesNotMatch(publish, /npm install --global npm@\^/)

    for (const action of ['checkout', 'setup-node', 'upload-artifact', 'download-artifact']) {
        assert.match(workflow, new RegExp(`uses: actions/${action}@[0-9a-f]{40}\\b`), `${action} is not pinned to a commit`)
    }
    assert.doesNotMatch(workflow, /uses: actions\/\w+@v\d+\b/)
})

test('regression comparisons include the revision’s files outside src', t => {
    const { execFileSync } = require('node:child_process')
    const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'et-compare-'))
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
    const git = (...args) => execFileSync('git', args, { cwd })
    for (const dir of ['scripts', 'src', 'tests', 'node_modules']) {
        fs.mkdirSync(path.join(cwd, dir))
    }
    const script = 'scripts/verify-regressions.mjs'
    fs.copyFileSync(path.join(root, script), path.join(cwd, script))
    fs.writeFileSync(path.join(cwd, 'src/index.ts'), '')
    fs.writeFileSync(path.join(cwd, 'tsconfig.json'), '{}')
    fs.writeFileSync(path.join(cwd, 'package.json'), '{}')
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'base')
    fs.writeFileSync(path.join(cwd, 'tests/package.test.cjs'), `
        require('node:test').test('can read the manifest', () => require('../package.json'))
    `)
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = execFileSync(process.execPath, [script, 'HEAD'], { cwd, env, encoding: 'utf8' })
    assert.match(result, /1 more, which hold on both/, result)
})
