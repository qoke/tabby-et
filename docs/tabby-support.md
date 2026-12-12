# Getting a Tabby that can run Eternal Terminal

The Eternal Terminal plugin installs on any Tabby, but it can only open connections on a Tabby that has four small additions to Tabby's SSH plugin. Those additions are [Tabby pull request #11649](https://github.com/Eugeny/tabby/pull/11649), which was merged into Tabby's `master` branch on 24 November 2026 as commit [`751163f`](https://github.com/Eugeny/tabby/commit/751163fe9ed0f209ce0bd29833725fcbe4826794). The latest Tabby release, 1.0.238, came out before that, on 6 October 2026, so Tabby 1.0.238 and earlier from [tabby.sh](https://tabby.sh/), GitHub releases, Homebrew, winget or a Linux package do not have them. The first Tabby release after 1.0.238 will.

You are on a Tabby without them if you see any of these:

- a yellow box at the top of **Settings → Eternal Terminal** that says "This Tabby cannot open Eternal Terminal connections yet"
- the same warning in a pop-up when Tabby starts
- an Eternal Terminal tab that prints that message instead of connecting

If a Tabby release newer than 1.0.238 is out, you don't need any of this: update Tabby the normal way and the warning goes away by itself, because the plugin checks what Tabby has every time it starts.

Until then, the fix is to run Tabby built from its official source, from the `master` branch. This guide takes you through that one step at a time, and shows you how to check that the change is in what you build. Plan on 30 minutes to an hour, most of it waiting for downloads and the build.

## Contents

1. [What the change is, and why the plugin needs it](#what-the-change-is-and-why-the-plugin-needs-it)
2. [Before you start](#before-you-start)
3. [Step 1: get the source](#step-1-get-the-source)
4. [Step 2: check the change yourself](#step-2-check-the-change-yourself)
5. [Step 3: install Tabby's dependencies](#step-3-install-tabbys-dependencies)
6. [Step 4: build Tabby](#step-4-build-tabby)
7. [Step 5: start the Tabby you built](#step-5-start-the-tabby-you-built)
8. [Step 6: install the plugin and check it works](#step-6-install-the-plugin-and-check-it-works)
9. [Updating, and going back to a released Tabby](#updating-and-going-back-to-a-released-tabby)
10. [Troubleshooting](#troubleshooting)

## What the change is, and why the plugin needs it

An Eternal Terminal connection starts over SSH. The plugin logs in to the server with Tabby's own SSH code, runs `etterminal` once to get a session key, closes that command, and then talks to `etserver` (port 2022 by default) with the key. That way it uses the same SSH logins, keys, agent, known hosts and jump hosts as your Tabby SSH profiles, instead of shipping a second SSH client.

Tabby 1.0.238 and earlier keep the pieces needed for this inside their SSH plugin, where other plugins can't reach them. The change makes four of them reachable:

| Addition | What the plugin uses it for |
| --- | --- |
| Export `SSHSession` | To open an SSH connection the same way Tabby's SSH tabs do. |
| Export `KeyboardInteractivePrompt` | To show password and one-time-code prompts during that login. |
| Export the `<keyboard-interactive-auth-panel>` component | To show those prompts in the same panel Tabby's SSH tabs use. |
| Add `SSHSession.openExecChannel(command)` | To run `etterminal` as one command with no shell and no terminal attached. |

Here is the whole change, as it was merged into Tabby `master` in commit [`751163f`](https://github.com/Eugeny/tabby/commit/751163fe9ed0f209ce0bd29833725fcbe4826794): two files, 17 added lines and nothing removed.

```diff
--- a/tabby-ssh/src/index.ts
+++ b/tabby-ssh/src/index.ts
@@ -60,6 +60,9 @@ import { SFTPCreateDirectoryModalComponent } from './components/sftpCreateDirect
         KeyboardInteractiveAuthComponent,
         HostKeyPromptModalComponent,
     ],
+    exports: [
+        KeyboardInteractiveAuthComponent,
+    ],
 })
 // eslint-disable-next-line @typescript-eslint/no-extraneous-class
 export default class SSHModule { }
@@ -68,3 +71,4 @@ export * from './api'
 export { SFTPFile, SFTPSession } from './session/sftp'
 export { SFTPPanelComponent, SSHTabComponent }
 export { PasswordStorageService } from './services/passwordStorage.service'
+export { SSHSession, KeyboardInteractivePrompt } from './session/ssh'
--- a/tabby-ssh/src/session/ssh.ts
+++ b/tabby-ssh/src/session/ssh.ts
@@ -900,6 +900,19 @@ export class SSHSession {
         return ch
     }
 
+    /**
+     * Open a session channel and run a single command, without a PTY.
+     * Useful for clients that need to run a command without starting a shell.
+     */
+    async openExecChannel (command: string): Promise<russh.Channel> {
+        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
+            throw new Error('Cannot open an exec channel before auth')
+        }
+        const ch = await this.ssh.activateChannel(await this.ssh.openSessionChannel())
+        await ch.requestExec(command)
+        return ch
+    }
+
     private setupSocketChannelEvents (channel: russh.Channel, socket: Socket, logPrefix: string): void {
         // Channel → Socket data flow with error handling
         channel.data$.subscribe({
```

It was reviewed and merged by Tabby's maintainers, so a Tabby built from the official `master` branch has it, and you don't need a fork. If you review code for a living, these are the points to check:

- Three of the four additions are exports of code that already exists and already runs in every Tabby. They change what other plugins can import, not what Tabby does.
- `openExecChannel()` uses the same calls (`openSessionChannel()` and `activateChannel()`) that Tabby already uses to open the channel for its own SSH shells. The only difference is that it asks the server to run one command (`requestExec`) instead of starting a shell, which is what `ssh user@host some-command` does. It refuses to run before the user has logged in.
- Nothing changes for Tabby's own SSH tabs. No dependency is added or updated, and Tabby makes no new connections because of it. The only command it runs is the one a plugin passes to `openExecChannel()`, on a server the user has already logged in to. There is no telemetry.
- It is in Tabby's own repository, so you can see it there, and step 2 shows how to check with Git that the source you build has it.
- Any plugin you install already runs with the same access to your computer as Tabby itself. The change does not give plugins any access they did not have: a plugin could always load its own SSH library. It lets the Eternal Terminal plugin use Tabby's instead.

The plugin itself is open source under the MIT licence at [qoke/tabby-et](https://github.com/qoke/tabby-et). Its npm releases are published from GitHub Actions with [npm provenance](https://docs.npmjs.com/generating-provenance-statements), so npmjs.com shows the exact commit and workflow each release was built from.

## Before you start

You need a computer running Linux, macOS or Windows, about 5 GB of free disk space, and an internet connection. You will type commands into a terminal: Terminal on macOS, PowerShell on Windows, or any terminal on Linux. Type or paste each command on its own and wait for it to finish before you run the next one.

Install these first. Each has a command after it that checks it worked.

1. **Git**, from [git-scm.com](https://git-scm.com/downloads). Check: `git --version` prints a version number.
2. **Node.js 22**, the LTS version, from [nodejs.org](https://nodejs.org/en/download). Tabby's own builds use version 22, and other versions can fail in confusing ways. Check: `node --version` prints `v22.` and then more numbers.
3. **Yarn 1**, which Tabby uses instead of npm. Install it with `npm install --global yarn`. Check: `yarn --version` prints a number that starts with `1.`. On Linux and macOS, if npm says it has no permission, run `sudo npm install --global yarn` instead.
4. **The tools to compile native code.** Some of Tabby's parts are written in C++, and are compiled for your computer while its dependencies install.
   - **Linux (Debian or Ubuntu):** run
     ```sh
     sudo apt install build-essential python3 libfontconfig-dev libsecret-1-dev libarchive-tools libnss3 libatk1.0-0 libatk-bridge2.0-0 libgdk-pixbuf2.0-0 libgtk-3-0 libgbm1 cmake
     ```
     These are the packages Tabby's own [build instructions](https://github.com/Eugeny/tabby/blob/master/HACKING.md) list, plus a C++ compiler and Python. Other distributions have packages with similar names.
   - **macOS:** run `xcode-select --install` and follow the dialog. If it says the tools are already installed, you're done.
   - **Windows:** install [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/). In the installer, tick **Desktop development with C++**, then install. Also install Python 3 from [python.org](https://www.python.org/downloads/) and tick **Add python.exe to PATH** on its first screen. Close and reopen PowerShell afterwards, so it finds the new tools.

## Step 1: get the source

Pick a folder to keep the source in, such as your home folder, and run:

```sh
git clone https://github.com/Eugeny/tabby.git
cd tabby
```

What each line does:

- `git clone` downloads Tabby's official repository into a new folder called `tabby`, on its `master` branch. It includes Tabby's release tags, which Tabby's build needs, because it names its version after the last one.
- `cd tabby` moves into it. Every command after this one runs from inside this folder.

## Step 2: check the change yourself

This step shows that the source you are about to build has the change. Run:

```sh
git merge-base --is-ancestor 751163fe9ed0f209ce0bd29833725fcbe4826794 HEAD && echo "This Tabby has the change"
```

Expect it to print `This Tabby has the change`. If it prints nothing, or an error, you are not on Tabby's `master` branch: run `git checkout master` and `git pull`, and try again.

To read the change in full, run `git show 751163fe9ed0f209ce0bd29833725fcbe4826794` (press `q` to leave it). It should match the change shown earlier on this page. You can also see it on GitHub, in the [Files changed tab of pull request #11649](https://github.com/Eugeny/tabby/pull/11649/files).

## Step 3: install Tabby's dependencies

```sh
yarn
```

This downloads the libraries Tabby is built from and compiles its native parts. It can take 10 minutes or more, and prints a lot of text, including warnings. Warnings are fine. It has worked if the last lines say `Done` and nothing after them says `error`.

If it stops with an error, see [Troubleshooting](#troubleshooting).

## Step 4: build Tabby

```sh
yarn run build
```

This compiles Tabby itself, and takes a few minutes. Again, warnings are fine and errors are not.

## Step 5: start the Tabby you built

First, quit any Tabby that is already running, including one in the system tray or menu bar. The Tabby you built uses the same settings folder as an installed one, so it sees your existing profiles and settings, but only one Tabby can run at a time. If an installed Tabby is still open, the command below brings that one to the front instead of starting yours.

Then run:

```sh
yarn start
```

Tabby opens, with a developer tools window beside it. That window is part of running Tabby from source. You can close it, or leave it open, because it shows useful messages if something goes wrong.

Keep the terminal you ran `yarn start` from open while you use Tabby. Closing it closes Tabby. Each time you want this Tabby later, open a terminal, `cd` into the `tabby` folder, and run `yarn start` again.

Running Tabby this way also turns off its automatic updates, so it won't replace itself with Tabby 1.0.238 or an earlier release, which lack the change.

Tabby can also be packaged into an installer, which is described in [Tabby's build instructions](https://github.com/Eugeny/tabby/blob/master/HACKING.md#building-an-installer). That needs more setup, such as code-signing settings on macOS and Windows, and you don't need it to use the plugin.

## Step 6: install the plugin and check it works

If the plugin is already installed, skip to the checks below. Otherwise, in the Tabby you built:

1. Open **Settings → Plugins → Available**.
2. Search for **eternal-terminal**. npm ranks new plugins low, so it may be near the end of the list.
3. Click **Get**.
4. Quit Tabby, and start it again with `yarn start`.

Then check that it works:

- No Eternal Terminal warning appears when Tabby starts.
- **Settings → Eternal Terminal** has no yellow box at the top.
- An Eternal Terminal profile connects. The server needs `etserver` and `etterminal` installed; see the [Eternal Terminal install guide](https://eternalterminal.dev/download/).

If you still see the warning, the Tabby running is not the one you built. Quit every Tabby window, including the tray or menu bar icon, and start again with `yarn start` from the `tabby` folder.

## Updating, and going back to a released Tabby

To pick up Tabby's latest changes, from the `tabby` folder run:

```sh
git pull
```

Then run `yarn` and `yarn run build` again, and start Tabby with `yarn start`.

Once a Tabby release newer than 1.0.238 is out, install it the normal way and stop using the one you built. To go back to a released Tabby, quit the one you built and start your installed Tabby as usual. Your profiles and settings stay where they were, because both use the same settings folder. On Tabby 1.0.238 or earlier, the plugin stays installed and shows its warning again, which is expected. To remove it, uninstall it in **Settings → Plugins**. To remove the Tabby you built, delete the `tabby` folder.

## Troubleshooting

**`git`, `node` or `yarn`: command not found.** The program is not installed, or the terminal was open before you installed it. Close the terminal, open a new one, and run the check command from [Before you start](#before-you-start) again.

**`yarn` fails with `gyp ERR!` or `node-gyp` in the error.** A native part failed to compile, which nearly always means the build tools from [Before you start](#before-you-start) are missing. On Windows, check that you ticked **Desktop development with C++** and that `python --version` works in a new PowerShell. Install what is missing, then run `yarn` again.

**`yarn` or `yarn run build` fails some other way.** Check that `node --version` prints `v22.`. If it doesn't, install Node.js 22 and start again from step 3. If it does, delete the `node_modules` folder inside `tabby` and run `yarn` again.

**`yarn start` does nothing, or shows your old Tabby.** Another Tabby is still running. Quit it, including its tray or menu bar icon, and run `yarn start` again.

**The warning still shows in the Tabby you built.** Open **Settings → Eternal Terminal** and expand **What this Tabby is missing**. If it lists anything, run the command from [step 2](#step-2-check-the-change-yourself) to check that your source has the change, then rebuild with `yarn run build`.

**Something else.** [Open an issue on the plugin](https://github.com/qoke/tabby-et/issues), not on Tabby. Include your operating system, what `node --version` prints, the list under **What this Tabby is missing** if there is one, and the last 30 or so lines of output from the command that failed.
