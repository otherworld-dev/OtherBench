import { useEffect, useState, type JSX, type Ref } from 'react';
import { DEFAULT_SANDBOX_HOSTS, type FsMode, type MediaPolicy, type ModelParams, type Profile, type ShellRuns } from '@otherbench/core/types/config.js';
import type { McpServerHealth } from '@otherbench/tools/mcp/manager.js';
import { ApiError, api, type CreateProfileBody, type ToolPolicyBody } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { machineName } from '../../state/machines.js';
import { useChanged } from '../../lib/useChanged.js';
import { useComputerUseAvailable } from '../../lib/computerUse.js';
import { isGenerationKind } from '@otherbench/core/domain/media.js';
import { EngineDefaultsSection } from './EngineDefaultsSection.js';
import { GenerationSection, generationProblem, type GenerationState } from './GenerationSection.js';
import { usePhoneForm, useBackToRow } from './phoneForm.js';
import { ProfileSkills } from './SkillSwitch.js';
import { schedulesDeletedLine, useProfileScheduleCount } from '../schedules/useScheduleCount.js';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';

const HEX_COLOUR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const SUBAGENTS_HELP =
  "Lets this profile hand jobs to sub-agents that work on their own, several at once. They get at most this profile's tools, and their tool calls ask you the same way. Each one's tokens are counted.";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/** Sentinel distinguishing "left blank, omit this param" from "typed something that isn't a number" -- `ModelParams`' fields are plain optional numbers (no `null` variant, unlike `ModelInfo`'s price fields), so blank must become "key absent", not "key: null". */
const INVALID = Symbol('invalid-param');

function parseParamField(raw: string): number | undefined | typeof INVALID {
  if (raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : INVALID;
}

function paramsToDraft(params: ModelParams): { temperature: string; topP: string; maxOutputTokens: string; thinkingBudgetTokens: string } {
  return {
    temperature: params.temperature?.toString() ?? '',
    topP: params.topP?.toString() ?? '',
    maxOutputTokens: params.maxOutputTokens?.toString() ?? '',
    thinkingBudgetTokens: params.thinkingBudgetTokens?.toString() ?? '',
  };
}

/** How the settings below hold for Codex, which has limits of its own, and what of OtherBench it has no part in yet. */
function CodexLimits(): JSX.Element {
  return (
    <div role="note" aria-label="What these limits mean for Codex" className="mb-3 space-y-1 rounded border border-[var(--border)] p-2 text-xs text-[var(--text-muted)]">
      <p>All the limits below apply to Codex. With files off, Codex gets no folder and runs no commands. With &ldquo;Shell runs&rdquo; set to &ldquo;in the sandbox&rdquo; it runs no commands either, even with Shell access on.</p>
      <p>Its commands can change only the chat&rsquo;s folders and can&rsquo;t use the internet. When one needs more than that, you are asked each time.</p>
      <p>With Auto on, work in the chat&rsquo;s folders isn&rsquo;t asked about. You are still asked when a command wants out of those limits or names a place outside the folders, when Codex changes a file that sets up an AI or git, and when it uses the web, the browser, the computer or an MCP tool that needs your approval. A script can still read files elsewhere without your being asked.</p>
      <p>Sub-agents, schedules, jobs and guided chats don&rsquo;t work with Codex yet. Use another profile for those.</p>
    </div>
  );
}

/** Said unless Codex is known to run on an API key: on a ChatGPT plan it has no web tool, whatever the switch says. */
function CodexWebNote({ connectionId }: { connectionId: string }): JSX.Element | null {
  const [onKey, setOnKey] = useState(true);
  useEffect(() => {
    let gone = false;
    const say = (key: boolean): void => {
      if (!gone) setOnKey(key);
    };
    api.codex.signIn(connectionId).then(({ account }) => say(account.via === 'api_key'), () => say(false));
    return () => {
      gone = true;
    };
  }, [connectionId]);
  if (onKey) return null;
  return <p className="mt-1 text-xs text-[var(--text-muted)]">Searching the web needs an API key from OpenAI. Signed in with a ChatGPT plan, Codex can&rsquo;t search it.</p>;
}

interface ProfileFormProps {
  /** `null` means "creating a new profile". */
  profile: Profile | null;
  /** Every configured MCP server (enabled or not -- see the allowlist checklist below for why disabled ones stay visible), for the `toolPolicy.mcpServerIds` checklist. */
  mcpServers: McpServerHealth[];
  /** True when `GET /mcp-servers` failed -- distinguishes "genuinely no servers configured" from "couldn't find out" so this access-control checklist never claims the latter is the former. See `ProfilesPanel`'s `mcpServersFailed` doc. */
  mcpServersFailed: boolean;
  onSaved: (profile: Profile) => void;
  onDeleted: (id: string) => void;
  onCancel: () => void;
}

/**
 * Add/edit form for one profile -- name, description, colour, the
 * connection + model it runs against, system prompt, sampling params, tool
 * policy, MCP server allowlist, and default status. Keyed by `profile?.id`
 * from the parent (see `ProfilesPanel`) so switching the selected profile
 * remounts with fresh local state instead of resyncing a pile of `useState`
 * via an effect.
 *
 * The model select stores `ModelInfo.modelId` (the provider's own model
 * string, e.g. "llama3.2"), NOT `ModelInfo.id` (OtherBench's row id) --
 * `Profile.modelId` is matched against `ModelInfo.modelId` at request time
 * (see `resolveProfile`, packages/server/src/profile-resolution.ts), so
 * storing the row id here would silently fail to resolve a model at all.
 */
function ProfileForm({ profile, mcpServers, mcpServersFailed, onSaved, onDeleted, onCancel }: ProfileFormProps): JSX.Element {
  const allConnections = useOtherBenchStore((s) => s.connections);
  // Generation connections make images and video; they are never a profile's chat model.
  const connections = allConnections.filter((c) => !isGenerationKind(c.kind));
  const models = useOtherBenchStore((s) => s.models);
  const chats = useOtherBenchStore((s) => s.chats);
  const machines = useOtherBenchStore((s) => s.machines);
  // Read when the form opens, for the delete confirmation: its schedules and its chats' go with it.
  const profileChatIds = new Set(profile ? chats.filter((c) => c.profileId === profile.id).map((c) => c.id) : []);
  const scheduleCount = useProfileScheduleCount(profile?.id ?? null, profileChatIds);

  const [name, setName] = useState(profile?.name ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [colour, setColour] = useState(profile?.colour ?? '');
  const [connectionId, setConnectionId] = useState(profile?.connectionId ?? connections[0]?.id ?? '');
  const [modelId, setModelId] = useState(profile?.modelId ?? '');
  const [systemPrompt, setSystemPrompt] = useState(profile?.systemPrompt ?? '');
  const [paramsDraft, setParamsDraft] = useState(() => paramsToDraft(profile?.params ?? {}));
  const [fs, setFs] = useState<FsMode>(profile?.toolPolicy.fs ?? 'off');
  const [shell, setShell] = useState(profile?.toolPolicy.shell ?? false);
  // Artifacts (Deck #896): on unless the profile turned them off.
  const [artifacts, setArtifacts] = useState(profile?.toolPolicy.artifacts ?? true);
  // Recall (spec 2026-10-09-recall-design): on unless the profile turned it off.
  const [recall, setRecall] = useState(profile?.toolPolicy.recall ?? true);
  // Messaging other chats (spec 2026-11-06-chat-to-chat-design): on unless the profile turned it off.
  const [chatMessages, setChatMessages] = useState(profile?.toolPolicy.chatMessages ?? true);
  // Written only once it is off or the profile already says, so a profile that never touched it reads as it did.
  const chatMessagesField = !chatMessages || profile?.toolPolicy.chatMessages !== undefined ? { chatMessages } : {};
  // Where run_command runs (spec 2026-10-12-sandbox-design): this machine, or the sandbox.
  const [shellRuns, setShellRuns] = useState<ShellRuns>(profile?.toolPolicy.shellRuns ?? 'host');
  const [hostsText, setHostsText] = useState((profile?.toolPolicy.sandboxHosts ?? DEFAULT_SANDBOX_HOSTS).join('\n'));
  // Whether this machine's sandbox is set up; asked only once "in the sandbox" is chosen.
  const [sandboxReady, setSandboxReady] = useState<boolean | null>(null);
  // Asked afresh each time it's chosen: unknown until the answer comes, so an old "not set up" doesn't show meanwhile.
  if (useChanged([shell, shellRuns]) && shell && shellRuns === 'sandbox') setSandboxReady(null);
  useEffect(() => {
    if (!shell || shellRuns !== 'sandbox') return;
    let cancelled = false;
    api.sandbox
      .status()
      .then((st) => {
        if (!cancelled) setSandboxReady(st.state === 'ready');
      })
      .catch(() => {
        if (!cancelled) setSandboxReady(null);
      });
    return () => {
      cancelled = true;
    };
  }, [shell, shellRuns]);
  // Sub-agents (spec 2026-10-12-api-subagents-design): off unless turned on; API profiles only.
  const [subagents, setSubagents] = useState(profile?.toolPolicy.subagents ?? false);
  // The model's browser (spec 2026-10-12-model-browser-design): off unless the profile turns it on.
  const [browser, setBrowser] = useState(profile?.toolPolicy.browser ?? false);
  // Computer use (spec 2026-10-12-computer-use-design section 7): off unless the profile turns it on. Shown only where
  // this server can offer it (GET /api/computer/status); the stored value is sent either way, so editing a profile
  // on a machine with no driver never turns it off.
  const [computer, setComputer] = useState(profile?.toolPolicy.computer ?? false);
  const computerUse = useComputerUseAvailable();
  const [blockedSites, setBlockedSites] = useState((profile?.toolPolicy.browserBlockedHosts ?? []).join('\n'));
  // The browser's site list (Profile.browserAllowedSites): sites used without a card, scheduled runs included.
  const [allowedSites, setAllowedSites] = useState((profile?.browserAllowedSites ?? []).join('\n'));
  const [approvalMode, setApprovalMode] = useState<'always_ask' | 'ask_on_mutate'>(profile?.toolPolicy.approvalMode ?? 'always_ask');
  const [mcpServerIds, setMcpServerIds] = useState<string[]>(profile?.toolPolicy.mcpServerIds ?? []);
  const [agentWeb, setAgentWeb] = useState(profile?.toolPolicy.agentWeb ?? true);
  const [agentMcp, setAgentMcp] = useState(profile?.toolPolicy.agentMcp ?? true);
  const [agentUserSettings, setAgentUserSettings] = useState(profile?.toolPolicy.agentUserSettings ?? false);
  // Image and video generation (spec 2026-10-22-media-generation-design): off until a connection is chosen.
  const [generation, setGeneration] = useState<GenerationState>(() => ({
    imageConnectionId: profile?.toolPolicy.media?.image?.connectionId ?? '',
    imageModel: profile?.toolPolicy.media?.image?.model ?? '',
    imageCheckpoint: profile?.toolPolicy.media?.image?.checkpoint ?? '',
    videoConnectionId: profile?.toolPolicy.media?.video?.connectionId ?? '',
    videoModel: profile?.toolPolicy.media?.video?.model ?? '',
    videoCheckpoint: profile?.toolPolicy.media?.video?.checkpoint ?? '',
    confirmPrompts: profile?.toolPolicy.media?.confirmPrompts !== false,
    unloadChatModel: profile?.toolPolicy.media?.unloadChatModel !== false,
  }));
  const [isDefault, setIsDefault] = useState(profile?.isDefault ?? false);
  const [useGlobalMemory, setUseGlobalMemory] = useState(profile?.useGlobalMemory !== false);

  function toggleMcpServer(id: string): void {
    setMcpServerIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  }

  const fields = {
    name, description, colour, connectionId, modelId, systemPrompt, paramsDraft, fs, shell, artifacts, recall, chatMessages, shellRuns, hostsText, subagents, browser, computer,
    blockedSites, allowedSites, approvalMode, mcpServerIds: [...mcpServerIds].sort(), agentWeb, agentMcp, agentUserSettings, generation, isDefault, useGlobalMemory,
  };
  const { heading, question, leave, leaveLabel, markSaved } = usePhoneForm({ title: profile?.name ?? 'New profile', fields, onClose: onCancel });

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const connection = connections.find((c) => c.id === connectionId);
  const isClaudeCode = !!connection && engineTraits(connection).engine === 'claude_code';
  const isCodex = connection?.kind === 'codex';
  const modelsForConnection = models.filter((m) => m.connectionId === connectionId);

  function handleConnectionChange(newConnectionId: string): void {
    setConnectionId(newConnectionId);
    // It means something else on the other side of Claude Code, and may go to another provider, so it is asked for afresh.
    const next = connections.find((c) => c.id === newConnectionId);
    if ((!!next && engineTraits(next).engine === 'claude_code') !== isClaudeCode) setAgentUserSettings(false);
    const stillValid = models.some((m) => m.connectionId === newConnectionId && m.modelId === modelId);
    if (!stillValid) {
      const first = models.find((m) => m.connectionId === newConnectionId);
      setModelId(first?.modelId ?? '');
    }
  }

  async function handleSave(): Promise<void> {
    if (name.trim().length === 0) {
      setError('"Name" is required.');
      return;
    }
    if (!connectionId) {
      setError('Choose a connection.');
      return;
    }
    if (!modelId) {
      setError('Choose a model.');
      return;
    }

    const temperature = parseParamField(paramsDraft.temperature);
    const topP = parseParamField(paramsDraft.topP);
    const maxOutputTokens = parseParamField(paramsDraft.maxOutputTokens);
    const thinkingBudgetTokens = parseParamField(paramsDraft.thinkingBudgetTokens);
    if ([temperature, topP, maxOutputTokens, thinkingBudgetTokens].includes(INVALID)) {
      setError('Params must be numbers, or left blank.');
      return;
    }

    const params: ModelParams = {};
    if (temperature !== undefined) params.temperature = temperature as number;
    if (topP !== undefined) params.topP = topP as number;
    if (maxOutputTokens !== undefined) params.maxOutputTokens = maxOutputTokens as number;
    if (thinkingBudgetTokens !== undefined) params.thinkingBudgetTokens = thinkingBudgetTokens as number;

    const stale = generationProblem(allConnections, generation);
    if (stale) {
      setError(stale);
      return;
    }
    if (generation.imageConnectionId && !generation.imageModel) {
      setError('Choose an image model, or set the image connection to None.');
      return;
    }
    if (generation.videoConnectionId && !generation.videoModel) {
      setError('Choose a video workflow, or set the video connection to None.');
      return;
    }
    // Only when generation is, or was, set up, so a profile that never used it keeps its policy exactly as it was.
    // A choice that was cleared is left out; sending `media` at all replaces the saved one.
    // An empty checkpoint is the workflow's own, so it is left out.
    const choice = (connectionId: string, model: string, checkpoint: string) => ({ connectionId, model, ...(checkpoint ? { checkpoint } : {}) });
    const media: MediaPolicy = {
      ...(generation.imageConnectionId ? { image: choice(generation.imageConnectionId, generation.imageModel, generation.imageCheckpoint) } : {}),
      ...(generation.videoConnectionId ? { video: choice(generation.videoConnectionId, generation.videoModel, generation.videoCheckpoint) } : {}),
    };
    const mediaFields: Pick<ToolPolicyBody, 'media'> =
      media.image || media.video || profile?.toolPolicy.media !== undefined ? { media: { ...media, confirmPrompts: generation.confirmPrompts, ...(generation.unloadChatModel ? {} : { unloadChatModel: false }) } } : {};

    const hosts = hostsText
      .split(/\r?\n/)
      .map((h) => h.trim())
      .filter((h) => h.length > 0);
    const defaultHosts = hosts.length === DEFAULT_SANDBOX_HOSTS.length && hosts.every((h, i) => h === DEFAULT_SANDBOX_HOSTS[i]);
    // Only what matters, so a profile that never used the sandbox keeps its policy exactly as it was.
    const sandboxFields: Pick<ToolPolicyBody, 'shellRuns' | 'sandboxHosts'> =
      shellRuns === 'sandbox'
        ? { shellRuns, ...(defaultHosts ? (profile?.toolPolicy.sandboxHosts ? { sandboxHosts: null } : {}) : { sandboxHosts: hosts }) }
        : profile?.toolPolicy.shellRuns !== undefined
          ? { shellRuns }
          : {};
    // Sent only while Browser is on: with it off the box is hidden, and whatever it holds (a typo the server would
    // refuse, unseen) stays out of the request. The server then keeps the profile's saved list as it is.
    const blocked = browser
      ? {
          browserBlockedHosts: blockedSites
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
        }
      : {};
    // Likewise only while Browser is on; left out, the server keeps the saved list.
    const allowed: Pick<CreateProfileBody, 'browserAllowedSites'> = browser
      ? {
          browserAllowedSites: allowedSites
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
        }
      : {};

    const body: CreateProfileBody = {
      name: name.trim(),
      description: description.trim().length > 0 ? description.trim() : null,
      colour: colour.trim().length > 0 ? colour.trim() : null,
      connectionId,
      modelId,
      systemPrompt: systemPrompt.trim().length > 0 ? systemPrompt.trim() : null,
      params,
      toolPolicy: isClaudeCode
        ? { fs, shell, approvalMode, mcpServerIds, agentWeb, agentMcp, agentUserSettings, artifacts, recall, ...chatMessagesField, browser, computer, ...blocked, ...sandboxFields, ...mediaFields }
        : {
            fs,
            shell,
            approvalMode,
            mcpServerIds,
            artifacts,
            recall,
            ...chatMessagesField,
            browser,
            computer,
            ...blocked,
            ...sandboxFields,
            ...mediaFields,
            ...(isCodex ? { agentWeb } : {}),
            ...(subagents || profile?.toolPolicy.subagents !== undefined ? { subagents } : {}),
            ...(agentUserSettings || profile?.toolPolicy.agentUserSettings !== undefined ? { agentUserSettings } : {}),
          },
      isDefault,
      useGlobalMemory,
      ...allowed,
    };

    setSaving(true);
    setError(null);
    try {
      const saved = profile ? await api.profiles.patch(profile.id, body) : await api.profiles.create(body);
      markSaved(fields);
      onSaved(saved);
    } catch (err) {
      console.error('[otherbench-web] failed to save profile:', err);
      setError(errorMessage(err, 'Save failed -- please try again.'));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!profile) return;
    // Same reasoning as ConnectionsPanel's handleDelete: the store already
    // holds the exact dependent-chat count (removeProfile, state/store.ts),
    // so put the real number in this one confirmation rather than adding a
    // second step.
    const dependentChatCount = chats.filter((c) => c.profileId === profile.id).length;
    const consequence =
      dependentChatCount > 0
        ? ` This deletes ${dependentChatCount} chat${dependentChatCount === 1 ? '' : 's'} built on it (including ${dependentChatCount === 1 ? 'its' : 'their'} message history).`
        : '';
    // With paired machines the deletion syncs, and their copies of those chats go too (v2 spec §4).
    const everywhere =
      dependentChatCount > 0 && (useOtherBenchStore.getState().machines?.peers.length ?? 0) > 0
        ? ' Paired machines delete them too when they next sync. Archive the profile instead to keep them.'
        : '';
    // Schedules are local, so this line says nothing about paired machines. Left out while the count is unknown.
    const schedulesLine = schedulesDeletedLine(scheduleCount);
    const schedules = schedulesLine === null ? '' : ` ${schedulesLine}`;
    const ok = window.confirm(`Delete profile "${profile.name}"?${consequence}${everywhere}${schedules} This cannot be undone.`);
    if (!ok) return;
    setDeleting(true);
    setError(null);
    try {
      await api.profiles.delete(profile.id);
      onDeleted(profile.id);
    } catch (err) {
      console.error(`[otherbench-web] failed to delete profile ${profile.id}:`, err);
      setError(errorMessage(err, 'Delete failed -- please try again.'));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div data-testid="profile-form" className="max-w-xl space-y-4">
      {heading}
      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-name">
          Name
        </label>
        <input
          id="profile-name"
          aria-label="Profile name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
        />
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-description">
          Description
        </label>
        <textarea
          id="profile-description"
          aria-label="Description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
        />
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-colour">
          Colour
        </label>
        <div className="flex items-center gap-2">
          <input
            id="profile-colour"
            aria-label="Colour"
            value={colour}
            onChange={(e) => setColour(e.target.value)}
            placeholder="#2f6fed (optional)"
            className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
          />
          {HEX_COLOUR_RE.test(colour.trim()) && (
            <span aria-hidden="true" className="h-5 w-5 shrink-0 rounded-full border border-[var(--border)]" style={{ background: colour.trim() }} />
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-connection">
            Connection
          </label>
          <select
            id="profile-connection"
            aria-label="Connection"
            value={connectionId}
            onChange={(e) => handleConnectionChange(e.target.value)}
            className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
          >
            <option value="" disabled>
              Choose a connection
            </option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-model">
            Model
          </label>
          <select
            id="profile-model"
            aria-label="Model"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            disabled={modelsForConnection.length === 0}
            className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm disabled:opacity-50"
          >
            <option value="" disabled>
              Choose a model
            </option>
            {modelsForConnection.map((m) => (
              <option key={m.id} value={m.modelId}>
                {m.displayName} ({m.modelId})
              </option>
            ))}
          </select>
          {modelsForConnection.length === 0 && (
            <p className="mt-1 text-xs text-[var(--text-muted)]">No models for this connection yet -- discover some in the Connections tab.</p>
          )}
        </div>
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]" htmlFor="profile-system-prompt">
          System prompt
        </label>
        <textarea
          id="profile-system-prompt"
          aria-label="System prompt"
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          rows={3}
          className="w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
        />
      </div>

      {/* Codex takes none of them. */}
      {!isCodex && (
        <div>
          <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">Params (blank = provider default)</span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {!isClaudeCode && (
              <>
            <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
              Temperature
              <input
                aria-label="Temperature"
                value={paramsDraft.temperature}
                onChange={(e) => setParamsDraft((d) => ({ ...d, temperature: e.target.value }))}
                placeholder="—"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
              Top P
              <input
                aria-label="Top P"
                value={paramsDraft.topP}
                onChange={(e) => setParamsDraft((d) => ({ ...d, topP: e.target.value }))}
                placeholder="—"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
              />
            </label>
              </>
            )}
            <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
              Max output tokens
              <input
                aria-label="Max output tokens"
                value={paramsDraft.maxOutputTokens}
                onChange={(e) => setParamsDraft((d) => ({ ...d, maxOutputTokens: e.target.value }))}
                placeholder="—"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
              Thinking budget tokens
              <input
                aria-label="Thinking budget tokens"
                value={paramsDraft.thinkingBudgetTokens}
                onChange={(e) => setParamsDraft((d) => ({ ...d, thinkingBudgetTokens: e.target.value }))}
                placeholder="—"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
              />
            </label>
          </div>
        </div>
      )}

      <div>
        <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">{isClaudeCode ? 'Claude Code tools' : 'Tool policy'}</span>
        {isCodex && <CodexLimits />}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
            {isClaudeCode ? 'Files' : 'Filesystem'}
            <select
              aria-label="Filesystem access"
              value={fs}
              onChange={(e) => setFs(e.target.value as FsMode)}
              className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
            >
              <option value="off">off</option>
              <option value="read">read</option>
              <option value="readwrite">readwrite</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
            Approval mode
            <select
              aria-label="Approval mode"
              value={approvalMode}
              onChange={(e) => setApprovalMode(e.target.value as 'always_ask' | 'ask_on_mutate')}
              className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
            >
              <option value="always_ask">always ask</option>
              <option value="ask_on_mutate">ask on mutate</option>
            </select>
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-1.5 text-xs text-[var(--text)]">
            <input type="checkbox" aria-label={isClaudeCode ? 'Bash' : 'Shell access'} checked={shell} onChange={(e) => setShell(e.target.checked)} />
            {isClaudeCode ? 'Bash' : 'Shell access'}
          </label>
          <label className="flex items-center gap-1.5 text-xs text-[var(--text)]">
            <input type="checkbox" aria-label="Artifacts" checked={artifacts} onChange={(e) => setArtifacts(e.target.checked)} />
            Artifacts
          </label>
          <label className="flex items-center gap-1.5 text-xs text-[var(--text)]">
            <input type="checkbox" aria-label="Search past chats" checked={recall} onChange={(e) => setRecall(e.target.checked)} />
            Search past chats
          </label>
          <label className="flex items-center gap-1.5 text-xs text-[var(--text)]" title="Lets this profile's chats send work to other chats (another app's chat, say), which start on it by themselves. Asks once in each chat.">
            <input type="checkbox" aria-label="Message other chats" checked={chatMessages} onChange={(e) => setChatMessages(e.target.checked)} />
            Message other chats
          </label>
          {!isClaudeCode && !isCodex && (
            <label className="flex items-center gap-1.5 text-xs text-[var(--text)]" title={SUBAGENTS_HELP}>
              <input type="checkbox" aria-label="Sub-agents" checked={subagents} onChange={(e) => setSubagents(e.target.checked)} />
              Sub-agents
            </label>
          )}
          <label className="flex items-center gap-1.5 text-xs text-[var(--text)]" title="The model's own browser, kept apart from your everyday one. Asks before each new website.">
            <input type="checkbox" aria-label="Browser" checked={browser} onChange={(e) => setBrowser(e.target.checked)} />
            Browser
          </label>
          {(isClaudeCode || isCodex) && (
            <label className="flex items-center gap-1.5 text-xs text-[var(--text)]">
              <input type="checkbox" aria-label="Web tools" checked={agentWeb} onChange={(e) => setAgentWeb(e.target.checked)} />
              Web tools
            </label>
          )}
        </div>
        {isCodex && agentWeb && <CodexWebNote key={connectionId} connectionId={connectionId} />}
        {computerUse && (
          <label className="mt-3 flex items-start gap-1.5 text-xs text-[var(--text)]">
            <input type="checkbox" className="mt-0.5" aria-label="Computer use" checked={computer} onChange={(e) => setComputer(e.target.checked)} />
            <span className="max-w-prose">
              <span className="block">Computer use</span>
              <span className="block text-[var(--text-muted)]">
                Lets the model see your screen and use apps you approve, while you&apos;re at this computer. Desktop app on Windows only.
              </span>
            </span>
          </label>
        )}
        {isClaudeCode && (
          <div className="mt-3 space-y-2">
            <span className="block text-xs text-[var(--text-muted)]">Folder chats only</span>
            <label className="flex items-center gap-1.5 text-xs text-[var(--text)]">
              <input
                type="checkbox"
                aria-label="MCP servers from your Claude Code config (folder chats only)"
                checked={agentMcp}
                onChange={(e) => setAgentMcp(e.target.checked)}
              />
              MCP servers from your Claude Code config
            </label>
            <label className="flex items-start gap-1.5 text-xs text-[var(--text)]">
              <input
                type="checkbox"
                className="mt-0.5"
                aria-label="Your own Claude Code settings (folder chats only)"
                checked={agentUserSettings}
                onChange={(e) => setAgentUserSettings(e.target.checked)}
              />
              <span className="max-w-prose">
                <span className="block">Your own Claude Code settings</span>
                <span className="block text-[var(--text-muted)]">
                  Your CLAUDE.md, skills, plugins, hooks and MCP servers from ~/.claude. Off, a chat gets only its folder&apos;s own settings, which saves tokens on
                  every session.
                </span>
              </span>
            </label>
          </div>
        )}
        {!isClaudeCode && !isCodex && <p className="mt-1 text-xs text-[var(--text-muted)]">{SUBAGENTS_HELP}</p>}
        {!isClaudeCode && (
          <label className="mt-3 flex items-start gap-1.5 text-xs text-[var(--text)]">
            <input type="checkbox" className="mt-0.5" aria-label="Your own CLAUDE.md" checked={agentUserSettings} onChange={(e) => setAgentUserSettings(e.target.checked)} />
            <span className="max-w-prose">
              <span className="block">Your own CLAUDE.md</span>
              <span className="block text-[var(--text-muted)]">Adds the CLAUDE.md from your Claude settings folder to chats that have a folder.</span>
            </span>
          </label>
        )}
        {shell && (
          <div data-testid="sandbox-shell-settings" className="mt-3 space-y-2">
            <label className="flex max-w-xs flex-col gap-1 text-xs text-[var(--text-muted)]">
              Shell runs
              <select
                aria-label="Shell runs"
                value={shellRuns}
                onChange={(e) => setShellRuns(e.target.value as ShellRuns)}
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-sm text-[var(--text)]"
              >
                <option value="host">on this machine</option>
                <option value="sandbox">in the sandbox</option>
              </select>
            </label>
            {shellRuns === 'sandbox' && (
              <>
                <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
                  The sandbox can reach
                  <textarea
                    aria-label="The sandbox can reach"
                    rows={6}
                    value={hostsText}
                    onChange={(e) => setHostsText(e.target.value)}
                    className="rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 font-mono text-xs text-[var(--text)]"
                  />
                </label>
                <p className="text-xs text-[var(--text-muted)]">
                  One host per line. *.example.com covers its subdomains, and :443 after a host allows only that port. Reaching any other host asks you
                  first. An empty list asks about every host.
                </p>
                <button type="button" onClick={() => setHostsText(DEFAULT_SANDBOX_HOSTS.join('\n'))} className="btn px-2 py-1 text-xs">
                  Reset to defaults
                </button>
                {sandboxReady === false && (
                  <p data-testid="sandbox-not-ready-note" className="text-xs text-[var(--warn)]">
                    The sandbox isn&rsquo;t set up on this machine yet: set it up in Settings &gt; Sandbox.
                  </p>
                )}
              </>
            )}
          </div>
        )}
        {browser && (
          <div className="mt-2 flex w-full flex-col gap-1 text-xs text-[var(--text)]">
            <p className="text-[var(--text-muted)]">The model's own browser, kept apart from your everyday one. Asks before each new website.</p>
            <label className="flex flex-col gap-1">
              <span>
                Sites it may use without asking{' '}
                <span className="text-[var(--text-muted)]">(one per line; example.com is that name only, *.example.com its subdomains but not example.com itself)</span>
              </span>
              <textarea
                aria-label="Sites it may use without asking"
                rows={3}
                value={allowedSites}
                onChange={(e) => setAllowedSites(e.target.value)}
                placeholder="example.com"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 font-mono text-xs text-[var(--text)]"
              />
            </label>
            <p data-testid="browser-allowed-sites-warning" className="text-[var(--warn)]">
              The browser opens and acts on these sites without asking you first, in scheduled runs and sub-agents too. List only sites you
              trust the model to use on its own. Local and private addresses stay refused whatever is listed. Profiles sync, so this list
              applies on your paired machines as well.
            </p>
            <label className="flex flex-col gap-1">
              <span>
                Blocked sites <span className="text-[var(--text-muted)]">(one per line; each also blocks its subdomains)</span>
              </span>
              <textarea
                aria-label="Blocked sites"
                rows={3}
                value={blockedSites}
                onChange={(e) => setBlockedSites(e.target.value)}
                placeholder="example.com"
                className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 font-mono text-xs text-[var(--text)]"
              />
            </label>
          </div>
        )}
      </div>

      <GenerationSection
        connections={allConnections}
        value={generation}
        onChange={setGeneration}
        chatConnection={allConnections.find((c) => c.id === connectionId)}
        chatModel={modelsForConnection.find((m) => m.modelId === modelId)}
        selfNodeId={machines?.self.id}
      />

      {/* Claude Code profiles too: OtherBench relays these servers into their chats (spec 2026-10-11-claude-code-clean-chat-and-mcp-design §2). */}
      <div>
        <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">{isClaudeCode ? 'MCP servers (from OtherBench)' : 'MCP servers this profile may use'}</span>
        <p className="mb-1.5 text-xs text-[var(--text-muted)]">
          This is an access-control decision, not a convenience filter: the permission broker treats a server being checked here as this profile
          having authorised its tools. A tool from a server that is <em>not</em> checked is hard-denied, with no approval prompt offered for it.
        </p>
        {mcpServersFailed ? (
          <p role="alert" data-testid="mcp-allowlist-error" className="text-xs text-[var(--danger)]">
            Couldn&rsquo;t load MCP servers -- this profile&rsquo;s existing allowlist ({mcpServerIds.length} server
            {mcpServerIds.length === 1 ? '' : 's'}) is preserved, but can&rsquo;t be shown or edited until this loads. Reload the page, or
            check Settings &gt; MCP Servers.
          </p>
        ) : mcpServers.length === 0 ? (
          <p className="text-xs text-[var(--text-faint)]">No MCP servers configured yet -- add one in Settings &gt; MCP Servers.</p>
        ) : (
          <div data-testid="mcp-server-allowlist" className="space-y-1">
            {mcpServers.map((s) => (
              <label key={s.id} className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" aria-label={`Allow MCP server ${s.name}`} checked={mcpServerIds.includes(s.id)} onChange={() => toggleMcpServer(s.id)} />
                {s.name}
                {!s.enabled && <span className="text-xs text-[var(--text-muted)]">(disabled -- contributes no tools until re-enabled)</span>}
              </label>
            ))}
          </div>
        )}
      </div>

      <div>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="checkbox" aria-label="Use global memory" checked={useGlobalMemory} onChange={(e) => setUseGlobalMemory(e.target.checked)} />
          Use global memory
        </label>
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
          About you, what OtherBench has learned about you, and the list of your projects (Settings &gt; Memory). Turn off for a clean-room profile, or a
          model you don&rsquo;t want to send that to.
        </p>
      </div>

      {profile && <ProfileSkills profile={profile} />}

      <label className="flex items-center gap-1.5 text-sm">
        <input type="checkbox" aria-label="Default profile" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
        Default profile (used for new chats)
      </label>

      {error && <p className="text-xs text-[var(--danger)]">{error}</p>}

      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="btn btn-primary px-3 py-1.5"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={leave} className="btn px-3 py-1.5">
          {leaveLabel}
        </button>
        {profile && (
          <button
            type="button"
            onClick={() => void handleDelete()}
            disabled={deleting}
            className="btn btn-danger ml-auto px-3 py-1.5"
          >
            {deleting ? 'Deleting…' : 'Delete'}
          </button>
        )}
      </div>
      {question}
    </div>
  );
}

function ProfileRow({
  profile,
  connectionName,
  onlyOn,
  active,
  onSelect,
  buttonRef,
}: {
  profile: Profile;
  connectionName: string;
  /** The other machine its connection only works on, if it does. */
  onlyOn: string | null;
  active: boolean;
  onSelect: () => void;
  buttonRef: Ref<HTMLButtonElement>;
}): JSX.Element {
  return (
    <li>
      <button
        ref={buttonRef}
        type="button"
        data-testid={`profile-row-${profile.id}`}
        onClick={onSelect}
        aria-current={active ? 'true' : undefined}
        className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm ${
          active ? 'bg-[var(--bg-sunken)] shadow-[inset_2px_0_0_var(--accent)]' : 'hover:bg-[var(--bg-sunken)]'
        }`}
      >
        {profile.colour && HEX_COLOUR_RE.test(profile.colour) ? (
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: profile.colour }} />
        ) : (
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-[var(--text-faint)]" />
        )}
        <span className="min-w-0 flex-1 truncate">{profile.name}</span>
        {profile.isDefault && <span className="shrink-0 text-xs text-[var(--text-muted)]">default</span>}
      </button>
      <p className="truncate px-2 pb-1 text-xs text-[var(--text-muted)]">
        {connectionName} · {profile.modelId}
        {onlyOn && <span data-testid="profile-only-on"> · Runs on {onlyOn} only</span>}
      </p>
    </li>
  );
}

/**
 * Profiles panel (task: settings UI, brief item 3). Full CRUD over the
 * named profiles that drive every chat -- name/description/colour, which
 * connection + model to run against, system prompt, sampling params, tool
 * policy (including the MCP server allowlist, `toolPolicy.mcpServerIds`),
 * and default status.
 *
 * MCP servers aren't reference data in the global store the way
 * connections/models/profiles are (see McpServersPanel's doc for why: its
 * health is genuinely live/polled data, not a CRUD row cache) -- so this
 * panel fetches the health-shaped list itself, once, purely to populate
 * `ProfileForm`'s allowlist checklist with names + enabled state.
 */
export function ProfilesPanel(): JSX.Element {
  const connections = useOtherBenchStore((s) => s.connections);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const upsertProfile = useOtherBenchStore((s) => s.upsertProfile);
  const removeProfile = useOtherBenchStore((s) => s.removeProfile);

  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerHealth[]>([]);
  // INVARIANT: an empty `mcpServers` array must not by itself mean "no
  // servers configured" -- that's also exactly what a failed fetch leaves
  // behind, and this list backs an access-control checklist
  // (toolPolicy.mcpServerIds), not a convenience filter. Tracked separately
  // so the form can tell "genuinely none" apart from "couldn't find out"
  // rather than letting the empty local array quietly stand in for both.
  const [mcpServersFailed, setMcpServersFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.mcpServers
      .list()
      .then((servers) => {
        if (!cancelled) {
          setMcpServers(servers);
          setMcpServersFailed(false);
        }
      })
      .catch((err: unknown) => {
        console.error('[otherbench-web] failed to load MCP servers for the profile allowlist:', err);
        if (!cancelled) setMcpServersFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const row = useBackToRow(editingId);

  const selected = editingId && editingId !== 'new' ? (profiles.find((p) => p.id === editingId) ?? null) : null;
  const showForm = editingId === 'new' || selected !== null;
  const connectionName = (id: string): string => connections.find((c) => c.id === id)?.name ?? 'Unknown connection';
  const machines = useOtherBenchStore((s) => s.machines);
  /** A profile whose connection works only on another machine can only run chats there. */
  const onlyOn = (connectionId: string): string | null => {
    const availability = connections.find((c) => c.id === connectionId)?.availability ?? 'anywhere';
    if (availability === 'anywhere' || availability === machines?.self.id) return null;
    return machineName(machines, availability);
  };

  function handleSaved(profile: Profile): void {
    upsertProfile(profile);
    setEditingId(profile.id);
  }

  function handleDeleted(id: string): void {
    removeProfile(id);
    setEditingId(null);
  }

  return (
    <div className="mx-auto flex max-w-5xl gap-6">
      {/* On a phone the open form takes the list's place, until it is left (phoneForm.tsx). */}
      <div className={`w-full shrink-0 sm:block sm:w-72 ${showForm ? 'hidden' : ''}`}>
        <button
          ref={row('new')}
          type="button"
          onClick={() => setEditingId('new')}
          disabled={connections.length === 0}
          title={connections.length === 0 ? 'Create a connection first.' : undefined}
          className="btn btn-primary mb-3 w-full px-2 py-1.5"
        >
          + New profile
        </button>
        {profiles.length === 0 ? (
          <p className="text-sm text-[var(--text-faint)]">No profiles yet.</p>
        ) : (
          <ul data-testid="profiles-list" className="space-y-0.5">
            {profiles.map((p) => (
              <ProfileRow
                key={p.id}
                profile={p}
                connectionName={connectionName(p.connectionId)}
                onlyOn={onlyOn(p.connectionId)}
                active={p.id === editingId}
                onSelect={() => setEditingId(p.id)}
                buttonRef={row(p.id)}
              />
            ))}
          </ul>
        )}
      </div>

      <div className={`min-w-0 flex-1 sm:block ${showForm ? '' : 'hidden'}`}>
        {showForm ? (
          <ProfileForm
            key={editingId === 'new' ? 'new' : (selected?.id ?? 'new')}
            profile={editingId === 'new' ? null : selected}
            mcpServers={mcpServers}
            mcpServersFailed={mcpServersFailed}
            onSaved={handleSaved}
            onDeleted={handleDeleted}
            onCancel={() => setEditingId(null)}
          />
        ) : (
          <div className="space-y-8">
            <p className="text-sm text-[var(--text-faint)]">Select a profile to edit, or create a new one.</p>
            <EngineDefaultsSection />
          </div>
        )}
      </div>
    </div>
  );
}
