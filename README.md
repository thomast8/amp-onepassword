# 1Password for Amp

An independent [Amp plugin](https://ampcode.com/docs/plugin-api) for browser sign-in, preset CLI logins and password generation in Orbs. It guides agents to reuse authorized API or CLI access before opening a browser.

With the service account connected, Amp can sign in without prompting for existing and new website Logins in the dedicated `Amp` vault. **Only put accounts in this vault that agents may use unattended.** Creating a new Login still requires human confirmation. In multiplayer, a human contributor can also confirm. The tools never ask for or return a password.

## Sign-in architecture

Use existing API or CLI access first. For browser work, check the signed-in account before asking 1Password for a login. Each row below shows a separate path.

![An authorized CLI or a signed-in browser can skip the vault. For a new login, the plugin passes one vault field to a preset CLI command or fills a matching HTTPS form in the browser.](architecture.svg)

An **Amp Profile** carries browser sign-ins between Orbs. A **1Password profile** selects a saved login or CLI command. The plugin never switches Amp Profiles. The service decides which actions the account can perform and whether you need to complete another verification step.

## Install

Review the code before connecting a vault. From a trusted project root, copy the whole directory plugin, including the credential provider:

```sh
git clone https://github.com/thomast8/amp-onepassword.git
mkdir -p .amp/plugins/onepassword
git -C amp-onepassword archive HEAD | tar -x -C .amp/plugins/onepassword
amp plugins list
```

Choose **Reload Configuration** in Amp or start a new thread. For future project Orbs, commit `.amp/plugins/onepassword` to the project. For a personal installation across projects, copy the same files into `onepassword/` in your User Plugins repository instead. Run `amp plugins repositories` to find it. Install only one copy per environment.

## Run the tests

Run `bun test` from the clone for the default suite. To exercise the plugin and credential provider in a real browser, run `bun run integration.ts` separately on Linux. Install Bun, Node.js 20+, `agent-browser` (tested with 0.38.1), Google Chrome or Chromium, OpenSSL and `certutil` (`libnss3-tools` on Debian and Ubuntu) on `PATH`.

The browser tests use a temporary home, a local HTTPS site and synthetic credentials. They need no Amp account or 1Password vault.

- **Signed out, no Profile:** the plugin submits the login once. The account page survives a reload, and a separate client still receives HTTP 401.
- **Already signed in:** a disposable Chrome instance simulates an attached Profile. The plugin opens a pinned tab, reuses the session without reading the password or resubmitting the form, and leaves the original tab unchanged.

These tests cover browser behavior locally. They do not test cloud sync between Orbs, live vault access or third-party challenges.

## Set up a trusted Orb

1. Create a dedicated vault named `Amp` with only the logins the agent may use. Create a [1Password service account](https://www.1password.dev/service-accounts/get-started) with **Read Items** on that vault only. Add **Write Items** if Orbs should create new logins.
2. Add its token as `OP_SERVICE_ACCOUNT_TOKEN` in Amp Secrets for the trusted project. Never send it in chat or put it in the profile configuration. Prefer a dedicated, low-privilege test account.
3. Save the direct HTTPS sign-in page as each Login’s primary website. No tag or configuration is required. For named shortcuts and CLI commands, optionally set `AMP_1PASSWORD_PROFILES` on the executor to JSON like the example below.
4. Start a new Orb after changing settings. Ask “Which 1Password logins are configured?” and then “Sign in to staging and check whether the dashboard loads.”

```json
{
  "staging": {
    "url": "https://staging.example.com/login",
    "vault": "Amp",
    "item": "Staging login",
    "auto": false
  },
  "github-cli": {
    "command": ["/usr/local/bin/gh", "auth", "login", "--hostname", "github.com", "--with-token"],
    "stdin": "op://Amp/GitHub CLI/token"
  }
}
```

`onepassword_login` without a profile lists saved websites and profile IDs alongside configured profiles. Every executor with the service account token can discover these logins. The browser uses the primary website (or the first website if none is marked primary). For a saved homepage, `loginUrl` may point to a direct `/login`, `/signin` or `/sign-in` page on the same HTTPS host and port. The plugin skips websites with embedded credentials, queries or fragments. Use a direct sign-in URL for other paths.

With the service account, named browser profiles using `"vault": "Amp"` and preset CLI profiles using `op://Amp/` also default to automatic sign-in. Other profiles require confirmation unless explicitly configured with `"auto": true`. Set `"auto": false` to require confirmation, as in the staging example. For a browser item, use its exact title or ID so this also applies to its discovered profile. Move an item out of the vault to remove agent access.

**The executor is a trust boundary.** Amp environment secrets are available to other processes on that executor, including shell commands. The browser daemon inherits 1Password authentication so its credential provider can run `op`. A confirmation controls this plugin only. Other processes with the token can read or change items within its permissions. Use only trusted projects and executors. Revoke the service account to stop future access; sign out separately to end existing sessions.

## Save a new login in an Orb

Ask “Generate and save a login for alice@example.com at https://staging.example.com/login” to save only. Include the registration URL if you also want Amp to submit a signup form. Review the destination and username before approving. `onepassword_create_login` asks 1Password to generate the password and save a new Login in `Amp` **before** opening the registration page. It cannot capture passwords created elsewhere, change an existing password, or delete an item.

The login and signup URLs must use the same HTTPS origin, without queries or fragments. Signup requires a single same-origin POST form with one username or email field, one password field and one submit button. If the form is unsupported or signup fails, the Login remains saved. Check the site and vault before trying again. The tool checks for existing matches but cannot prevent simultaneous requests in different Orbs from creating duplicates.

## Automatic browser sign-in

Prefer existing API or CLI access. For web tasks, check the account in Desktop Chrome before using 1Password. If a trusted Linux Orb has an [Amp Profile](https://ampcode.com/docs/orbs/profiles) attached, the plugin opens a pinned tab in that Chrome. The tab shares site data with other tabs. Amp can sync sign-ins, sign-outs and Chrome-saved passwords to other Orbs using that Profile. Keep personal Profiles out of multiplayer.

Choose the Profile in Desktop before starting. The plugin never switches Profiles or imports the vault into Chrome. Its `profile` argument selects a 1Password login. Without an attached Profile, or with a browser domain allowlist, the plugin starts a separate browser. Signup always uses a separate browser. To resume, use the full `agent-browser` command the tool returns, including `--cdp 9222 --pin-tab` when present. Append `close` when done to disconnect from Desktop Chrome without signing out.

Trust the whole origin: the page's scripts can read filled fields. On supported English-language pages, the plugin can open a Sign in dialog, choose Continue with email, and submit the saved email address once per invocation. This can send a real code or magic link. Browser approval settings or an unfamiliar browser configuration can require manual email entry.

Pages can contain several forms. Amp looks for one visible sign-in form, ignores unrelated controls such as search boxes and social login buttons, and asks you to choose if several sign-ins match. It checks email and password steps separately. Signup still requires a single form.

For discovered logins, Amp submits a password only on a conventional same-origin POST form with a current-password field or a Sign in or Log in button. The password can appear alongside the username or on the next page after email entry. The plugin checks for signup and consent language and pauses when it recognizes a mixed flow. These checks cannot predict what a site's server will do.

If the login page redirects, check the destination and account before continuing. An existing sign-in may have skipped the login form. Complete codes, email links, passkeys, SSO approvals and CAPTCHAs yourself in the browser, never in chat. Tell the agent to check the same session when you're done. Submitting a form does not prove sign-in succeeded. Avoid starting a second attempt while the first is pending.

## What works

- On x64 Linux Orbs the plugin downloads the official 1Password CLI 2.44.0 on first use and checks pinned archive and executable hashes. Other machines need [1Password CLI](https://www.1password.dev/cli/get-started) on `PATH`, signed in locally, for example with desktop integration. Set the profiles in the environment that starts Amp. Runners need their own environment or Amp environment injection.
- Browser sign-in requires Node 20+ and `agent-browser` with credential providers and `--no-navigate` (tested on 0.38.1). Use the final direct login URL without queries or fragments. The plugin checks the configured origin and path after opening and requires a saved website with the same HTTPS host and port. Interactive steps need a visible browser.
- CLI sign-in supports trusted executables that accept a token or password on standard input. Use an absolute executable path and fixed non-secret arguments specifying the destination. The plugin sends a single `op://` field without a trailing newline, drops ambient service overrides, runs from the home directory and suppresses command output. Check the CLI’s own configuration and credential storage first: login can replace an existing account or persist a token on disk. The example is for an executor where `gh` isn't already authenticated by Amp or another environment token.

This is an independent integration using the [agent-browser credential provider protocol](https://agent-browser.dev/plugins), not 1Password’s partner-only autofill. It works where the Amp plugin runs, not inside arbitrary apps or remote MCP servers.
