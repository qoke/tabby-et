# Releasing tabby-et

tabby-et is published on npm as `tabby-eternal-terminal`, from this repository.
Its first version went out as `tabby-et`, which is deprecated.

Tabby finds plugins by searching npm for the keyword `tabby-plugin`, keeps
the packages whose name starts with `tabby-`, and installs the version that
the search returns, which is the one tagged `latest`. The name and the keyword
are in `package.json`. Releases that are not meant for everybody must be
published under another tag.

## Checks before any release

From a clean checkout of the commit that is to be released:

```sh
npm ci
npm test
npm run build
npm run check:bundle
npm pack --dry-run
```

Two more checks need a checkout of Tabby `master` (which has had the SSH API
the plugin needs since Tabby PR #11649 was merged on 24 November 2026), with
its dependencies installed and built (`yarn run build`). The workflows
run both. The first checks the types, which the build does not. The second
starts Tabby with the unpacked package, and asks it whether the plugin is
there: a Tabby that cannot load a plugin starts without it.

```sh
TABBY_DIR=/path/to/tabby npm run typecheck
xvfb-run -a node scripts/smoke-tabby.mjs --tabby /path/to/tabby --plugin /path/to/unpacked/tabby-eternal-terminal
```

`npm pack` and a local `npm publish` build the bundle themselves, through `prepack`.
The workflow instead builds and tests in an unprivileged job, then publishes the resulting tarball with lifecycle scripts disabled. The package has to hold these four files and nothing else:

```
LICENSE
README.md
dist/index.js
package.json
```

The build is reproducible: the same commit gives the same tarball, with the
same checksum, wherever it is built. That is why the package has no source
map, which would name the directory of the build.

It has no dependencies. Everything the plugin needs that Tabby does not
provide is inside `dist/index.js`, so libraries that are bundled belong in
`devDependencies`.

To try the package the way Tabby installs it, pack it and install the tarball
into an empty directory:

```sh
npm pack
npm install --prefix "$(mktemp -d)" ./tabby-eternal-terminal-<version>.tgz
```

## The first release

npm can only be told to trust a workflow for a package that exists, so the
first version is published by hand, by the account that is to own the package.
That account needs two-factor authentication.

```sh
npm whoami
npm publish --access public
```

`npm publish` asks for the one-time password. It publishes under `latest`.

Then tag the commit that was published, and push:

```sh
git tag -a v1.0.0 -m "tabby-eternal-terminal 1.0.0"
git push origin main
git push origin v1.0.0
```

The tag starts the publish workflow. It finds the version on npm already, and
publishes nothing.

## Trusting the publish workflow

Once the package exists, npm can be told to trust the workflow. First create a
`release` environment in the GitHub repository settings. Require approval from
the release owners and restrict deployments to protected release tags. Protect
`v*` tags with a repository ruleset so only those owners can create or update them.
The publish job also refuses a tag whose commit is not already on `main`.

Then configure the same environment on npm. From the command line, with npm
11.15 or later, logged in as an owner of the package:

```sh
npm trust github tabby-eternal-terminal --file publish.yml --repository qoke/tabby-et --environment release --allow-publish
npm trust list tabby-eternal-terminal
```

Or on npmjs.com: open the package `tabby-eternal-terminal`, then Settings, then Trusted
Publisher, and choose GitHub Actions:

| Field | Value |
| --- | --- |
| Organization or user | `qoke` |
| Repository | `tabby-et` |
| Workflow filename | `publish.yml` |
| Environment name | `release` |

The filename is that of `.github/workflows/publish.yml`, without its
directory. If the file is renamed, npm has to be told the new name. A package
has one trusted publisher at a time: to change it, revoke the one it has with
`npm trust revoke tabby-eternal-terminal --id <id>`, and create another.

After the first release through the workflow has worked, publishing access of
the package can be set to require two-factor authentication and disallow
tokens. The workflow needs no token.

## Later releases

```sh
npm version patch --no-git-tag-version   # or minor, or major
git commit -am "Release $(node -p "require('./package.json').version")"
git push origin main
git tag -a "v$(node -p "require('./package.json').version")" -m "tabby-eternal-terminal $(node -p "require('./package.json').version")"
git push origin --tags
```

The workflow checks that the tag is the version in `package.json` and that its
commit is on `main`. Tests and packaging run without an OIDC token. After approval
of the `release` environment, a separate job publishes the verified tarball with
provenance and without running lifecycle scripts. Started by hand from the Actions
tab, it produces only the package artifact and has no publishing credential.

Only tags of the form `v1.2.3` start it. A pre-release is published by hand,
under a tag of its own, so that `latest` stays what Tabby should install:

```sh
npm publish --access public --tag next
```

## Checks after a release

```sh
npm view tabby-eternal-terminal version keywords dist-tags
npm install --prefix "$(mktemp -d)" tabby-eternal-terminal
```

Tabby's search has to return the package. This is the request Tabby makes
when `et` is typed into the search field:

```
https://registry.npmjs.com/-/v1/search?text=keywords%3Atabby-plugin%20et&size=250
```

The search index can take some minutes to catch up with a new package.

Then, in a Tabby build that has the SSH API changes: Settings, Plugins,
Available, find **et**, click Get, restart Tabby, and connect with an
Eternal Terminal profile.

## If a release is bad

A version cannot be published twice. Publish a fixed version with a higher
number. `npm deprecate tabby-eternal-terminal@<version> "<reason>"` warns whoever installs
the bad one. `npm unpublish` is only possible for a short time after
publishing, and the version number stays used.
