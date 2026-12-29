# Settings UI

A **Settings** button in the header (`App.tsx`) opens a full-screen overlay
(`packages/web/src/views/SettingsView.tsx`) with tabs, each its own
panel under `packages/web/src/views/settings/`:

- **Connections** (`ConnectionsPanel.tsx`) — add/edit/delete a connection for
  any provider kind (`anthropic`, `openai`, `openai_compatible`, `google`,
  `ollama`, `lmstudio`, `mock`), **Test** it, and **Discover models** on it
  (`POST /connections/:id/discover-models`). The API key field is
  write-only: the server never returns a stored key, only a `secretRef`, and
  the form never pre-fills it — you either type a new one or tick "Clear."
- **Models** (`ModelsPanel.tsx`) — edit a model's capability flags
  (`supportsVision`, `supportsTools`), context window, and pricing
  (`priceInPer1m`/`priceOutPer1m`/`priceCachedPer1m`). A hand-edited row is
  marked `source: 'manual'` server-side (`routes/models.ts`) so a later
  re-discovery from the same connection doesn't silently overwrite it.
  Models are a table, one line each (name and model id, connection, Vision,
  Tools, price), with a search box over the name and id and a sort on every
  column heading (`model-table.ts`); clicking a line opens its edit form
  under it, one at a time. Discover stamps the models each run adds with one
  `firstSeenAt` (migration 048), and the ones the latest run on a connection
  added carry a **New** tag. A connection's first run tags nothing, since
  it found everything, and models from before 048 have no stamp.
- **Profiles** (`ProfilesPanel.tsx`) — system prompt, sampling params
  (temperature, top-p, max output tokens, thinking budget), and tool policy
  (fs mode, shell on/off, approval mode, and an MCP-server allowlist
  checklist).
  With no profile open, **Carry on with** (`EngineDefaultsSection.tsx`) sets
  which profile the button of that name uses for each AI (`engineDefaults` in
  `app_setting`, never synced). One that is gone or can't be used falls back
  to that AI's first profile (`carryOnTargets`, core `engine-traits.ts`). The
  button itself is `CarryOnWith.tsx`, and `server/src/carry-on.ts` behind it.
- **Skills** and **Commands** (`SkillsPanel.tsx`, `CommandsPanel.tsx`): the
  library every AI shares, on a page of its own:
  [Skills and commands](skills-and-commands.md).
- **MCP Servers** (`McpServersPanel.tsx`) — full CRUD (create/edit/delete)
  for stdio and HTTP servers, env vars and headers (write-only, same pattern
  as connection API keys), and live health read the same way as the
  Inspector's: once, then again on each `mcp-changed` app event and each
  reconnect (`useLiveData`, `packages/web/src/lib/useLiveData.ts`), and at
  once after the panel's own actions.
- **Features** (`FeaturesPanel.tsx`) — turns GitHub and Nextcloud on or off
  on this machine (`githubEnabled`/`nextcloudEnabled` in `app_setting`, never
  synced). Off hides every surface that uses it (Issues, the Overview inbox,
  the Nextcloud tab, "Deck #N" links, the app form's fields, the
  Nextcloud settings tab) and the server stops reaching it: `githubOf` and
  `nextcloudOrThrow` refuse with 409 `github-off`/`nextcloud-off`
  (`server/src/features.ts`) and the Overview's check skips it. Apps keep
  their repo, board and wiki for when it's turned back on. Under Nextcloud,
  greyed out while it is off, are switches for the Nextcloud tab's parts
  (`nextcloudDeck`, `nextcloudWiki`, `nextcloudLinks`) and for copying app
  notes to Collectives (`appNotesToCollectives`), all on by default. The part
  switches only change the panel and where a card link goes, never the
  model's tools. A change emits `settings-changed` so every window re-reads
  them (`web/src/state/features.ts`).

**Ollama discovery seeds capabilities from Ollama's own API**, not just an
OpenAI-compatible shape: `AiSdkChatEngine` hits Ollama's native `GET
/api/tags` (`packages/engine-aisdk/src/engine.ts`) and reads each model's
`capabilities` array and `details.context_length` to set
`supportsVision`/`supportsTools`/`contextWindow` — richer than a generic
`openai_compatible` endpoint can offer, since that protocol has no
equivalent metadata.

**LM Studio (`lmstudio`) works the same way.** Chat goes through LM Studio's
OpenAI-compatible `/v1` (default `http://127.0.0.1:1234`; a base URL is
accepted with or without `/v1`, `lmStudioOpenAiBase` in
`packages/engine-aisdk/src/registry.ts`). Discovery lists `/v1/models`, then
reads LM Studio's native model list for capabilities
(`seedLmStudioCapabilities` in `engine.ts`): `GET /api/v1/models` on 0.4 and
later (`capabilities.vision`, `capabilities.trained_for_tool_use`,
`max_context_length`, `display_name`), falling back to `GET /api/v0/models`
on 0.3 (`type: 'vlm'` for vision, `'tool_use'` in `capabilities` for tools).
Embedding models are left out. Any failure there, within the same 3 s budget
as Ollama's, keeps the bare listing with capabilities unknown. Like Ollama, a
new LM Studio connection with no base URL is bound to this machine
(`availability.ts`), and Generation's "can't use tools" warning covers it
(`reportsCapabilities` in `core/src/types/config.ts`). Not done: unloading an
LM Studio model before a generation on the same card, which is Ollama only.
The shapes were written from LM Studio's docs; the server wouldn't start on
2026-11-17 to check them against a live one.

**The tool runtime is now reachable end to end.** The Inspector
(`packages/web/src/panes/Inspector.tsx`) has a Workspace section: type in a
native, absolute path and it's saved via `PATCH /chats/:id` — that's the one
field `PermissionBroker.decide` requires to be non-null before it allows any
fs/shell tool call (`packages/core/src/domain/permissions.ts`). The server
now validates it too (`packages/server/src/validation.ts`, checked against
the server's own OS convention). Before this, the field existed only as a
type in the web API client and no component ever set it — every chat
created through the app had `workspaceRoot: null` and no tool could ever
run. Confirmed working via a scratch server and the mock provider's `#tool`
trigger while writing this doc.

The merge review for this branch found one Critical (opening the MCP env
editor and saving destroyed the stored secrets) plus nine further findings,
all fixed and re-verified against a real encrypted `SecretStore` and a real
Ollama instance.
