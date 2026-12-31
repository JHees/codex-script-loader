# Script-Loader Plugin Specification

This document defines the renderer plugin contract for Codex Script Loader. Schema v1 packages remain supported. Schema v2 adds an optional bundled agent skill managed by the native Windows host; older hosts must reject v2 instead of silently installing an incomplete package.

## Package layout

A current package contains:

```text
plugin-id/
├── manifest.json
├── index.js
├── README.md
├── LICENSE
└── NOTICE.md        # when attribution or third-party notices are required
```

`README.md` explains what the plugin changes, how to use and configure it, its permissions, known compatibility limits, and how its data is stored or removed. Legacy v1 packages without a documentation declaration remain loadable, but Script Loader marks them as using the legacy contract.

## Manifest

```json
{
  "schemaVersion": 1,
  "id": "local.example",
  "name": "Example",
  "version": "1.0.0",
  "description": "A concise user-facing description.",
  "author": "Example author",
  "main": "index.js",
  "scope": "renderer",
  "runAt": "document-start",
  "lifecycleGlobal": "__localExampleLifecycle",
  "documentation": "README.md",
  "settings": {
    "mode": "page",
    "pageId": "main",
    "title": "Example settings"
  },
  "update": {
    "provider": "github-releases",
    "repository": "owner/repository",
    "asset": "example-{version}.zip"
  },
  "permissions": ["dom", "local-storage", "settings"],
  "hostCommands": {
    "operations": ["inspect", "finish"]
  }
}
```

- `schemaVersion` is `1` for renderer-only packages, or `2` for packages declaring `agentSkill`.
- `id`, `name`, `version`, `main`, `scope`, and `runAt` retain their existing meaning.
- `lifecycleGlobal` is an optional JavaScript global property name for self-executing plugins. When used, the named object exposes an idempotent `stop()` method. Module-style plugins should prefer exported `start` and `stop` hooks.
- `documentation` is a safe package-relative Markdown file. Current packages use `README.md`.
- `settings.mode` is `page` or `none`. A `page` declaration requires the `settings` permission. `pageId` defaults to `main`.
- Omitting `settings` or `documentation` is accepted only as legacy compatibility behavior.
- `update` is optional host metadata for public `github.com` Releases through `provider: "github-releases"`. Plugin versions may include alpha/beta prerelease suffixes. Automatic discovery selects stable Releases; explicitly pinned installation also accepts published prereleases. `repository` is exactly `owner/repository`, `asset` is a ZIP filename with one `{version}` placeholder, the tag is `v{version}`, and the checksum asset is `<ZIP filename>.sha256`.
- Update-aware packages use a three-part numeric version with an optional prerelease suffix. A candidate must preserve the installed package ID, repository, asset template, and declared update provider. Changing the update source requires a manual installation.
- The Loader never includes `update` in renderer `api.manifest`. It is a native package-management interface, not plugin runtime authority.
- `permissions` are capabilities, not a security sandbox. Renderer plugins execute trusted local JavaScript in Codex and must be reviewed before enabling.
- The opt-in `loopback-websocket` permission adds `api.localTransport.openWebSocket(endpoint)`. A plugin that does not declare this permission has no `localTransport` property; the rest of its `api` shape is unchanged.
- The opt-in `browser-page-companion` permission requires a fixed `pageCompanion` manifest declaration and adds only `api.pageCompanion.probe|bind|invoke|unbind`. It does not expose CDP, arbitrary targets, selectors, scripts, cookies, or profiles.
- `hostCommands` is optional and independent of renderer permissions. It declares 1–16 unique safe operation names for the native Windows command client. A module-style plugin that declares it must export `invokeHostCommand(operation, payload)`.
- The Windows-only `trusted-input` permission allows one still narrower host action during an allowlisted host command: the plugin may request exactly one Enter key press after focusing its own composer. It does not expose arbitrary keys, coordinates, selectors, JavaScript, CDP methods, or input outside the existing verified renderer session.

## Optional bundled agent skill (schema v2, native Windows)

A package can declare **one** skill alongside its renderer. Add these fields to its manifest:

```json
{
  "schemaVersion": 2,
  "agentSkill": "example-workflow",
  "permissions": ["dom", "agent-skills"]
}
```

The source must be `skills/example-workflow/SKILL.md` within the same package. References, scripts, and assets used by that skill must also be inside this skill folder. Its frontmatter must have the matching unquoted `name: example-workflow` and a nonempty `description:`. Skill names are lowercase alphanumeric/hyphen strings of 1–64 characters, must begin and end with alphanumeric characters, and cannot be Windows device names. The skill tree may contain at most 128 files and 1 MiB; `SKILL.md` is limited to 64 KiB. Links and reparse points in the source are rejected. General package limits still apply.

The install preview discloses the skill and permission. **Install and enable** installs the package and creates a managed directory junction in the current user's `.agents/skills/<name>` pointing to the installed package's skill folder. No second source copy, administrator rights, Developer Mode, shell installer, or arbitrary renderer filesystem API is needed. The source and discovery entry must be on local filesystems supporting directory junctions. A filesystem failure aborts the operation with an error.

The renderer and skill share one lifecycle:

- Install only / disable: retain the package, remove its owned skill entry.
- Enable / restore: expose its bundled skill, unless a conflicting entry already exists.
- Update: swap the package using the existing update transaction; its skill content changes through the same entry. Activation failure restores the previous package and skill.
- Remove: move the package to quarantine and remove only its owned discovery entry. Restore reverses this.
- Startup / explicit reload: reconcile managed entries with installed packages and effective enabled state, including global disable and safe mode.

Loader records ownership in its own state directory and never replaces an unrelated skill, a manually changed link, or a same-named skill owned by another plugin. Conflicts appear in plugin status. Users must resolve them explicitly. Removing the Loader application itself still preserves plugins and configuration; disable/remove bundled-skill plugins first if their discovery entries should also be removed.

Folder and ZIP previews with an already-installed ID are local replacement previews. They disclose the old version and preserve the existing enable state. Confirmation replaces the entire package, including local modifications; fingerprint changes between preview and confirmation abort the update. Local replacement reuses update verification and rollback, rather than deleting the installed package first.

The Node development installer rejects packages declaring `agentSkill`; it does not claim to manage native Windows skill entries. `agentSkill` is host-only metadata, not a new renderer API. These capabilities are present in this source tree and require a host built from it; a matching product version alone does not establish support.

Codex discovers user skills from `.agents/skills` and supports linked skill folders. Discovery refresh is owned by Codex, not Loader: an already-running turn may need a new task, or a Codex restart if the change is not detected. See the official [skill discovery documentation](https://learn.chatgpt.com/docs/build-skills).

## Optional host commands

The native Windows distribution includes `CodexScriptLoader.Command.exe`. It gives local automation one fixed route to a reviewed renderer plugin without exposing the managed CDP endpoint:

```powershell
'{"value":42}' | & .\CodexScriptLoader.Command.exe plugin invoke --id local.example --operation inspect
```

stdin is one UTF-8 JSON object. stdout is one JSON envelope containing `version`, `requestId`, `ok`, and either `result` or a stable `error`. Requests and results are limited to 64 KiB. The client connects only to the existing current-user Loader pipe; the Loader resolves a validated local Codex chat target through its owned CDP session and rejects plugins or operations absent from the current enabled manifest.

The caller cannot supply a CDP port, target, method, selector, or JavaScript source. Managed targets are the main window, detached chats, local Codex chats, and ChatGPT project chats verified under the [Windows renderer policy](ARCHITECTURE.md#windows-chat-renderers).

A payload with `task.hostId` and `task.taskId` is matched against the composer context. A focused visible match is preferred, and ambiguous matches fail. A command without task context uses the sole managed target if only one exists. With multiple targets, Loader selects the unique main window with no query or a root `initialRoute`. If no such window exists or several match, the command returns `RENDERER_UNAVAILABLE`.

Ordinary CDP calls keep their short timeout. A plugin invocation may wait up to 120 seconds. The legacy `ShowStatus` and `ReloadScripts` single-instance commands remain compatible.

Only one plugin invocation can be active; overlapping requests fail with `COMMAND_BUSY`. A pending plugin Promise does not hold the supervisor's reload lock. Reload invalidates the old invocation with `SESSION_LOST`; it does not retry a send. Invalid UTF-8, oversized input, missing IDs, or malformed fields return bounded `INVALID_REQUEST` errors without stopping the pipe listeners. Oversized plugin output returns `RESULT_TOO_LARGE`. Per-connection read/write timeouts and a bounded listener pool prevent an idle client from monopolizing legacy commands.

### Optional trusted Enter handoff

A plugin that declares both an allowlisted host operation and the `trusted-input` permission may temporarily return this exact result from `invokeHostCommand`:

```json
{
  "$loaderHostAction": {
    "version": 1,
    "type": "press-enter"
  }
}
```

The plugin must first focus the intended composer and place the complete message in it. Loader then sends one CDP `Input.dispatchKeyEvent` Enter key-down/key-up pair through the already verified chat renderer session and evaluates the same plugin operation again with the same payload. A second host-action request in the same command fails with `HOST_ACTION_LIMIT`; a missing permission fails with `HOST_ACTION_DENIED`; any extra or malformed directive field fails with `INVALID_PLUGIN_RESULT`.

This is a fixed continuation handshake, not a general input API. It cannot select another key or target and is unavailable through the command client's request schema.

## GitHub Release updates

### Installation from a GitHub link

Native Windows Settings accepts public HTTPS GitHub repository, latest Release, pinned tagged Release, and Release ZIP links. Explicit tag or ZIP links also accept published alpha/beta prereleases, such as `v1.2.3-alpha`, `v1.2.3-beta`, or `v1.2.3-beta.2`. Repository/latest links continue to select stable releases; drafts are rejected. The host fetches metadata from a fixed unauthenticated GitHub REST endpoint (no arbitrary API or download URL is exposed to renderer plugins). Eligible assets are safe ZIP filenames up to 8 MiB with an exact same-name `.sha256` asset up to 4 KiB. Multiple candidates require an explicit selection pinned to the displayed Release.

The complete archive is SHA-256 verified before entering the existing pending-package preview. Its manifest version, `update.repository`, and expanded `update.asset` must match the selected Release. The preview discloses the pinned source URL, verified hash, permissions, optional bundled Skill, and any existing same-ID version. User confirmation invokes the ordinary transactional installer; cancellation discards the pending package. Existing packages are not uninstalled before downloading or validating a candidate. Automatic updates remain a separate, default-off per-plugin preference.

The settings bridge exposes `preview_plugin_github` with `{ "url": "https://github.com/owner/repository", "asset": "optional-versioned.zip" }`. It returns `{ releaseUrl, assets, preview }`; a null preview means the user must choose an asset. A verified preview uses the ordinary `install_plugin` / `cancel_plugin_install` token contract. Fetch/verification expires after 120 seconds, with a 150-second renderer response timeout. Network failures return an error without retries. The Node development host does not implement downloads.

### Updating installed packages

The native Windows host scans update-aware third-party plugins once after its first `Healthy` state and on explicit user request. Scanning is independent of automatic replacement. Automatic update is stored per plugin and defaults to off; old packages without `update` continue to load but are not scanned. Bundled packages are released with the Loader and never enter this flow.

Automatic update discovery continues to select stable `vMAJOR.MINOR.PATCH` releases. Installed plugin manifests may use a prerelease suffix, including alpha/beta with numeric identifiers. Versions compare by numeric core, then prerelease identifiers: `1.2.3-alpha < 1.2.3-alpha.1 < 1.2.3-beta < 1.2.3-beta.2 < 1.2.3`; numeric identifiers compare numerically. A prerelease plugin can therefore update to a newer stable release without losing its update declaration. Every Release must publish the versioned ZIP plus a same-name `.sha256` file containing exactly one matching SHA-256 record. The Loader follows only official GitHub HTTPS redirects, verifies the repository and tag, bounds downloads and extraction, rejects unsafe ZIP entries, and validates the complete candidate manifest before replacement.

Replacement is transactional under the registry mutation lock. The installed version and full package fingerprint are rechecked and a verified rollback copy is saved before replacing package files in place. Keeping the root directory allows updates while a consumer holds that directory open. Individual files are replaced atomically, but the package as a whole relies on its recovery journal. Only that plugin is reloaded; every managed renderer must report the new lifecycle as running. Failure restores and reloads the previous package, and startup recovers interrupted replacements before injection.

New permissions or local changes always require an expiring confirmation bound to the candidate version, ZIP hash, installed fingerprint, and permission difference. Disabled plugins and enabled plugins without a renderer only report the available version. Downloads may be cancelled, but directory replacement must finish by commit or rollback.

## Lifecycle

```js
function cleanup(context) {
  // Remove every resource created by start(). Calling cleanup repeatedly is safe.
}

module.exports = {
  start(api, context) {
    // Create UI, observers, listeners, timers, and settings registrations.
    return () => cleanup({ reason: "cleanup" });
  },
  stop: cleanup,
};
```

The Loader owns enable, disable, and reload semantics:

- Enable evaluates fresh source and calls `start(api, { reason: "enable" })`.
- Disable calls `stop({ reason: "disable" })` and removes the runtime record.
- Reload calls `stop({ reason: "reload" })`, evaluates the latest package source, and calls `start(api, { reason: "reload" })`.
- Shutdown calls `stop({ reason: "shutdown" })` before closing the managed renderer when possible.

A separate plugin-defined reload function is intentionally not required. One Loader-owned `stop → fresh source → start` path makes reload deterministic and prevents custom reload logic from drifting away from enable/disable cleanup.

The Loader supports two adapters at this same lifecycle seam:

- A module-style entry exports `start(api, context)` and optionally `stop(context)` as shown above.
- A self-executing entry uses the injected `api` parameter directly and publishes a lifecycle object at the manifest's `lifecycleGlobal`. The object must provide `stop()`; the Loader captures and removes it during cleanup.

Plugins must not read `globalThis.__codexScriptLoader.activeApi` or other Loader runtime internals. Those properties are implementation details, while the injected `api` parameter is the supported interface.

`start` must be repeatable after `stop`. `stop` must clear timers, observers, event listeners, registered settings, inserted DOM, styles, pending asynchronous work, and exported lifecycle globals. A partial start failure must still expose enough cleanup for the Loader to remove what was created.

## Renderer API

- `api.id`, `api.version`, `api.manifest`, `api.process`, and `api.permissions`
- `api.log.info|warn|error`
- `api.storage.get|set|delete` with the `local-storage` permission
- `api.dom.ready()` and `api.dom.observe(...)` with the `dom` permission
- `api.events.on(...)`, which is automatically disposed with the plugin lifecycle
- `api.settings.registerPage(...)` and `api.settings.register(...)` with the `settings` permission

The handle returned by `api.settings.registerPage(...)` also supports `open(): Promise<void>` on compatible hosts. Call it from an explicit user action to navigate to this plugin's registered page inside the native system settings shell. It accepts no page ID, route, selector or script. It resolves after the page mounts; an unavailable/ambiguous native entry, timeout, concurrent navigation or revoked registration rejects with a stable `SETTINGS_*` error code. Repeated opens of the same page share the pending operation. Unregistering or stopping the host revokes pending and retained handles. Older hosts may omit `open`; feature-detect it and do not claim navigation succeeded or create an undisclosed separate settings UI.

### Shared interface language

Loader follows the Codex interface language unless the user chooses an override in **Script-Loader → Settings → Language**. The preference is shared by windows using the same local storage. It does not change Codex’s language or the language of conversation content.

Pages and sections can provide optional `titles` and `descriptions` maps. The supported keys are `zh` (Simplified Chinese), `en`, `ja`, `ko`, `es`, `fr`, `de`, and `pt` (Brazilian Portuguese). Loader looks for the current language, then English, then the original string. Keep a plain `title` for older hosts. A registration handle exposes a read-only `locale` on compatible hosts.

```js
const page = api.settings.registerPage({
  id: "main",
  title: "Preferences",
  titles: { en: "Preferences", zh: "偏好设置" },
  onLanguageChange(locale) {
    // Called at registration and when the effective language changes.
    // Refresh plugin controls outside the settings page here.
  },
  render(root, { locale = "en" } = {}) {
    root.textContent = locale === "zh" ? "偏好设置" : "Preferences";
    return () => root.replaceChildren();
  },
});
```

An open page is rendered again when the language changes. The cleanup function returned by `render` receives `{ languageChange: true }` before that remount so the plugin can retain a draft. Ordinary cleanup still runs without arguments. Call `unregister()` to stop receiving updates. Loader leaves user content and plugin-owned text untouched.

## Composer accessory, visible context and native receipts

The optional `composer` permission exposes `api.composer.registerAccessory`.
This is a generic renderer interface, not a Chat client or a message-sending API.
The base interface ships in 0.5.11. Collapsed presentation, restored-draft clearing
and managed user-change notifications ship in 0.5.12. Use the capability fields
below to distinguish these extensions, including when testing local candidates.

```js
const handle = api.composer.registerAccessory({
  id: "workflow-control",
  render(root, identity) {
    // Render the plugin's own controls. Return a cleanup callback if needed.
    return () => root.replaceChildren();
  }
});
const state = handle.getStatus();
if (state.available) {
  // Call only in response to the user's choice to add visible context.
  const owner = state.draftId
    ? { draftId: state.draftId }
    : { taskId: state.taskId, hostId: state.hostId };
  const prepared = handle.prepareSubmission({
    ...owner,
    revision: "selection-1",
    text: "Explain your assumptions before executing this task."
  });
  // Keep bindingId in this plugin instance. Only "accepted" confirms task ownership.
  const receipt = handle.getSubmission(prepared.bindingId);
}
// handle.clearContext();
// handle.unregister(); // Also called by Loader when the plugin stops.
```

The host locates the unique visible native task editor and its original composer
controller. It skips tooltip wrappers and mounts immediately before the native
model control in its verified flex row (after the context indicator when present).
This uses semantic attributes and computed layout, not compressed class names or
coordinates.
An ambiguous editor, an inconsistent existing task, or
an unsupported App shape returns `COMPOSER_UNAVAILABLE`. A native Codex editor
without an existing task gets an instance-local `draftId`, not a guessed task ID.
Only an accepted native request may resolve that draft to a host and task.

`getStatus().contextDisplay === "collapsed-v1"` advertises
optional `summary` support on `prepareContext` and `prepareSubmission`. A nonempty
summary (up to 256 characters) renders the exact owned paragraph as a compact
Show more/Remove disclosure through the editor's node-view interface. It is
presentation metadata, not extra model input; the original native serialization
and submission receipt remain unchanged. The original text is still sent.
Disclosure starts collapsed. Cursor restoration, selection changes and editor
refreshes do not expand it; users open it with Show more. A caret restored inside
the collapsed paragraph is redirected to the preceding editable text before
typing or composition. If there is no preceding text, a blank paragraph is
inserted before the instructions. Expanded instructions remain editable; hiding
them must not route ordinary typing into the instruction block.
`getStatus().context.display` reports `collapsed` or `unsupported`; unsupported
editors retain visible text, not a falsely hidden context. User editing, removal,
navigation and teardown retain the existing context-ownership rules. A conflicting
paragraph renderer is not overwritten. This is not a hidden-context submission
hook and does not fold historical sent messages.

On mounting or restoring a draft, the host can also fold a single complete
context paragraph belonging to the registered plugin, labeled "Saved plugin
instructions". This restores presentation only: it does not adopt the text,
create a preparation, restore a receipt, or send anything. The context remains
`idle`; an attempted new preparation still returns `CONTEXT_EXISTS`. The
fold's Remove action or an explicit plugin `clearContext()` call deletes that exact paragraph after checking the
current editor identity. Unregistering removes the presentation but preserves
unowned draft text. Incomplete, duplicate, mixed-content and other-plugin
paragraphs are not folded. This also handles draft text arriving after mounting.

### Changes to Loader-managed controls

`getStatus().notifications === "managed-v1"` advertises the optional
`registerAccessory({ id, render, onChange(event) {} })` callback. It reports user
changes to content and controls that Loader manages for that accessory. Currently
this covers composer context disclosure (`expanded`, `collapsed`), native context
editing (`edited`), and successful use of its Remove control (`removed`). Events
have `{ target: "context", action, revision, identity }`; `identity` is the bound
`{ taskId, hostId }` or `{ draftId }`. They contain no draft text or message data.

The callback runs after the change, only for its owning accessory. Exceptions and
rejected callback promises are isolated. Ordinary user-text edits do not notify;
context edits are deduplicated by content and observed after native input, including
composition. `edited` does not assert why an unmatched context disappeared (for
example, editing its marker); only the explicit Remove control yields `removed`.
Accepted/dispatched native submissions, restoration, navigation, and teardown do
not generate user-change events. Plugin-initiated prepare/clear calls also remain
silent: the caller already knows about its own operation. There are no duplicate
events for plugin-rendered settings pages, accessory switches, or other controls
whose handlers the plugin owns. Future Loader-managed controls should follow this
same ownership and no-echo contract rather than observe arbitrary plugin DOM.

An explicit `clearContext()` also clears a single complete, unchanged restored
context of that plugin, with the same mounted-editor identity and exact-text checks
as Remove. It does not adopt that text, create a receipt, or touch another plugin.
Lifecycle cleanup still preserves unowned restored drafts. Older hosts may ignore
`onChange`; feature-detect the capability instead of relying on the release version.

`prepareContext` adds a visible paragraph through an editor transaction; it does
not replace the user's document, focus the editor, simulate a key, click Send,
register a submit handler, or replace App message preparation. Selection is mapped
through the transaction. Context is limited to 8 KiB UTF-8, with a 1–128 character
opaque revision. Repeating an unchanged active revision is idempotent; changing
its text returns `CONTEXT_CONFLICT`. Updating to another revision replaces only
the exact owned paragraph. Input-method composition returns `COMPOSER_COMPOSING`.
A new registration normally receives `CONTEXT_EXISTS` if the draft contains its
plugin marker. With Loader 0.6.4, `prepareContext(input, { reuseMatching: true })`
can reuse one paragraph in the same mounted task when the plugin ID, revision and
full text match. Reuse leaves the draft text in place. An edited or duplicate
block returns `CONTEXT_EDITED`. This option applies only to plain context preparation.

The status `prepared` means the paragraph is in the draft, **not** that a message
was submitted or accepted. When it disappears, status becomes `missing-or-edited`;
the host never guesses whether the user cleared, undid, edited, queued, or sent
it. A plugin must not describe preparation as an active workflow.

`prepareSubmission` additionally creates an opaque, Markdown-safe binding ID and
captures the App serializer's representation of the exact owned context. It does
not duplicate the App's Markdown escaping rules. `getSubmission(bindingId)` is
read-only and scoped to the accessory; it returns no prompt, reply, project data
or credentials. The receiver passively observes the native outgoing request and
matching incoming response without replacing preparation functions or resubmitting.
One existing-task submission path has been checked against a real accepted turn;
new-task, queued/steered, chunked-response and full UI acceptance remain pending.

Receipt states distinguish `prepared`, `dispatched`, `accepted`, `rejected`,
`context-mismatch`, `ambiguous`, `unrecognized-response`, `unknown` and `stopped`.
Only `accepted` can be used as a confirmed binding; `dispatched` identifiers are
unconfirmed candidates. Acceptance includes host/task, native request/turn IDs,
and the native client user-message ID when supplied. Edited/duplicate context,
another known task, a mismatched host response or an unrecognized result cannot
produce acceptance. A definitely rejected request may be retried by the user;
reusing an accepted context for another request is ambiguous. These receipts do
not prove that tools ran or that a task completed, and confer no execution rights.

The host never decodes or acknowledges App chunked messages a second time. An
unobserved or unsupported response remains unconfirmed rather than falling back
to editor clearing or a timer. Consumers must stop their dependent workflow when
acceptance is unavailable. A maximum of 128 in-memory contexts is retained per
accessory; there is no history recovery or durable receipt store.

Navigation changes invalidate the mounted editor binding, not an already
correlated native receipt. Cleanup removes only an
unchanged, uniquely matching paragraph from the same editor/task; user-edited,
duplicate, unmounted or actively composing input is left untouched. Such visible
leftover text can be removed by the user. The interface exposes no draft-reading,
raw editor, message-sending, model-changing or permission-changing functions.

Only defaults should be persisted by consumers. Accessory handles and task
binding are disposable, and cleanup is owned by Loader. See the disabled-by-default
composer example in the bundled example plugin. Native model-call and full submit
behavior still require explicit runtime acceptance before claiming readiness.

Current native layouts may supply the conversation ID and execution host on
separate ancestors. The host accepts only consistent native execution identity;
permission-host metadata is not used as a routing identity. A draft may expose
an additional `executionHostId` hint, and changing that host creates a new
`draftId`. Pass only `draftId` to draft context/submission methods. An unavailable
or ambiguous identity remains unavailable instead of guessing a local task.

## Loopback WebSocket transport

`loopback-websocket` is a narrowly scoped local-transport capability for plugins
that need to exchange text messages with a separately running local service. It
is not a general network permission and does not expose the Loader's management
bridge or its CDP endpoint.

```js
if (api.localTransport) {
  const socket = await api.localTransport.openWebSocket("ws://127.0.0.1:43127/renderer");
  socket.addEventListener("message", event => handleMessage(event.data));
  socket.send("hello");
}
```

The endpoint is supplied by the plugin, but the host accepts only an exact
`ws://127.0.0.1:<port>/<safe-path>` URL. `localhost`, IPv6, other LAN
addresses, `wss:`, credentials, query strings, fragments, unsafe path
segments, the managed CDP port, and CDP paths such as `/devtools` and `/json`
are rejected. The transport is text-only: requests and frames are bounded to
64 KiB, inbound queues to 32 messages/256 KiB, connections to 8 per target and
32 in total, renderer binding dispatch work to 32 in-flight requests,
long-poll waits to 1 second, and binding requests to 5 seconds.
Closed connections retain their queued terminal events only briefly (up to 30
seconds) and are swept before a new connection consumes a connection slot.

Every binding request carries the plugin ID. Before opening or using a
connection, the host re-checks the current enabled descriptor and the
`loopback-websocket` permission. The transport uses a separate binding and
protocol from the management command allowlist; adding this permission does
not add management commands. Renderer content, endpoint contents, and secrets
are not written to Loader logs.

Connections and the renderer-side transport object are cleaned up on plugin
stop/reload/disable, target loss or replacement, Loader shutdown, and transport
reconnect. The native Windows host and the Node.js parity runtime implement the
same public seam and limits.

The settings host owns the Script-Loader navigation group, page shell, active state, cleanup, and unavailable/error placeholders. A plugin owns only the content it renders inside the provided root. A plugin that declares `settings.mode: "none"` must not register settings UI.

## Browser page companion

`browser-page-companion` lets a reviewed plugin ship one fixed companion bundle
for a Loader-allowlisted browser origin. The host retains target enumeration,
CDP ownership, bundle injection, and lifecycle cleanup; the renderer plugin sees
only four bounded calls.

```json
{
  "permissions": ["browser-page-companion"],
  "pageCompanion": {
    "id": "companion",
    "origin": "https://chatgpt.com",
    "main": "page-companion.js",
    "operations": ["probe", "bind", "send", "await", "unbind"]
  }
}
```

The manifest fixes the origin, package-relative bundle, and 1–16 operation
names. The current host allowlist contains only `https://chatgpt.com`. The
bundle must be a regular non-link file no larger than 512 KiB. `probe()` reports
only whether target selection is unique; `bind()` fails when zero or multiple
allowlisted targets exist; `invoke(operation, payload)` accepts only a declared
operation with a bounded serializable payload; and `unbind()` disposes the
session. Any main-frame navigation or reload, target loss/replacement, plugin
reload/disable, authorization change, or Loader shutdown ends the binding. A
fresh bind is required before another invocation.

The interface is business-neutral: plugins define their own fixed operation
names and bundle behavior, while Loader does not know their selectors, state
machines, messages, or response formats. Callers cannot provide a URL, selector,
JavaScript source, CDP method, target ID, cookie, or browser-profile path.

## Package management behavior

- Folder and ZIP installation are validated before the package enters the live registry.
- ZIP traversal paths, symbolic links, reparse points, oversized packages, unsafe entry paths, and duplicate manifests are rejected.
- New packages can be installed disabled for review or installed and enabled immediately.
- Third-party removal moves the package to quarantine so it can be restored.
- Bundled plugins can be disabled and reloaded but cannot be removed.
- A failed plugin remains visible with an error state and can be disabled, reloaded, or removed when it is not bundled.

## Acceptance checklist for plugin authors

- The manifest and documentation match the package behavior.
- `start` succeeds from a clean renderer and after a reload.
- `stop` is idempotent and leaves no duplicate DOM, styles, observers, listeners, timers, or settings entries.
- Enable, disable, targeted reload, full reload, and Loader shutdown preserve unrelated plugins.
- Settings use Codex theme tokens and remain usable with keyboard navigation, focus, light/dark themes, and Chinese/English UI where the plugin claims localization.
- Errors are logged without exposing secrets, credentials, user content, or private filesystem paths.
