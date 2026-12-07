/**
 * Where `kit accept` keeps its secrets. They are read once, then removed from `process.env`, so no
 * child process inherits them: `gh` gets GH_TOKEN explicitly, `git` gets only the variable its
 * credential helper reads (and only for the fetch or push that needs it), and the App key stays in
 * memory for the mint.
 */

let ghToken = ''

/** Take the secrets out of the environment. Call once, before any child is spawned. */
export function isolateEnv(token: string): void {
  ghToken = token
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'CI_APP_ID', 'CI_APP_PRIVATE_KEY_BASE64']) {
    delete process.env[name]
  }
}

/** The environment of a `gh` child. */
export const ghEnv = (): Record<string, string> => ({ GH_TOKEN: ghToken })

/** The read token for the credential helper of a git fetch or ls-remote. */
export const READ_TOKEN_VAR = 'KIT_ACCEPT_READ_TOKEN'
export const readCredential = (): { env: string; value: string } => ({ env: READ_TOKEN_VAR, value: ghToken })
