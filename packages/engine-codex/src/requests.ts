import type { InitializeParams } from './protocol/InitializeParams.js';
import type { InitializeResponse } from './protocol/InitializeResponse.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { ServerRequest } from './protocol/ServerRequest.js';
import type { ApplyPatchApprovalResponse } from './protocol/ApplyPatchApprovalResponse.js';
import type { ExecCommandApprovalResponse } from './protocol/ExecCommandApprovalResponse.js';
import type { CommandExecutionRequestApprovalResponse } from './protocol/v2/CommandExecutionRequestApprovalResponse.js';
import type { ConfigValueWriteParams } from './protocol/v2/ConfigValueWriteParams.js';
import type { ConfigWriteResponse } from './protocol/v2/ConfigWriteResponse.js';
import type { DynamicToolCallResponse } from './protocol/v2/DynamicToolCallResponse.js';
import type { FileChangeRequestApprovalResponse } from './protocol/v2/FileChangeRequestApprovalResponse.js';
import type { GetAccountRateLimitsParams } from './protocol/v2/GetAccountRateLimitsParams.js';
import type { GetAccountRateLimitsResponse } from './protocol/v2/GetAccountRateLimitsResponse.js';
import type { HooksListParams } from './protocol/v2/HooksListParams.js';
import type { HooksListResponse } from './protocol/v2/HooksListResponse.js';
import type { McpServerElicitationRequestResponse } from './protocol/v2/McpServerElicitationRequestResponse.js';
import type { ModelListParams } from './protocol/v2/ModelListParams.js';
import type { ModelListResponse } from './protocol/v2/ModelListResponse.js';
import type { PermissionsRequestApprovalResponse } from './protocol/v2/PermissionsRequestApprovalResponse.js';
import type { ThreadBackgroundTerminalsCleanParams } from './protocol/v2/ThreadBackgroundTerminalsCleanParams.js';
import type { ThreadBackgroundTerminalsCleanResponse } from './protocol/v2/ThreadBackgroundTerminalsCleanResponse.js';
import type { ThreadCompactStartParams } from './protocol/v2/ThreadCompactStartParams.js';
import type { ThreadCompactStartResponse } from './protocol/v2/ThreadCompactStartResponse.js';
import type { ThreadInjectItemsParams } from './protocol/v2/ThreadInjectItemsParams.js';
import type { ThreadInjectItemsResponse } from './protocol/v2/ThreadInjectItemsResponse.js';
import type { ThreadResumeParams } from './protocol/v2/ThreadResumeParams.js';
import type { ThreadResumeResponse } from './protocol/v2/ThreadResumeResponse.js';
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams.js';
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse.js';
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse.js';
import type { TurnInterruptParams } from './protocol/v2/TurnInterruptParams.js';
import type { TurnInterruptResponse } from './protocol/v2/TurnInterruptResponse.js';
import type { TurnStartParams } from './protocol/v2/TurnStartParams.js';
import type { TurnStartResponse } from './protocol/v2/TurnStartResponse.js';
import type { TurnSteerParams } from './protocol/v2/TurnSteerParams.js';
import type { TurnSteerResponse } from './protocol/v2/TurnSteerResponse.js';
import type { WindowsSandboxReadinessResponse } from './protocol/v2/WindowsSandboxReadinessResponse.js';

/**
 * The requests OtherBench makes of `codex app-server`, and their answers. To use another, add it here with its types
 * from src/protocol, then run scripts/generate-protocol.mjs, which copies what this package's source imports.
 */
export interface Requests {
  initialize: { params: InitializeParams; result: InitializeResponse };
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse };
  'thread/resume': { params: ThreadResumeParams; result: ThreadResumeResponse };
  'thread/inject_items': { params: ThreadInjectItemsParams; result: ThreadInjectItemsResponse };
  'thread/compact/start': { params: ThreadCompactStartParams; result: ThreadCompactStartResponse };
  /** Ends the commands a stopped reply left running: `turn/interrupt` alone doesn't. */
  'thread/backgroundTerminals/clean': { params: ThreadBackgroundTerminalsCleanParams; result: ThreadBackgroundTerminalsCleanResponse };
  'turn/start': { params: TurnStartParams; result: TurnStartResponse };
  /** Not used yet: for messages into a running reply, which come with the next stage. */
  'turn/steer': { params: TurnSteerParams; result: TurnSteerResponse };
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse };
  'model/list': { params: ModelListParams; result: ModelListResponse };
  'hooks/list': { params: HooksListParams; result: HooksListResponse };
  'config/value/write': { params: ConfigValueWriteParams; result: ConfigWriteResponse };
  'windowsSandbox/readiness': { params: undefined; result: WindowsSandboxReadinessResponse };
  /** Not used yet: for the plan's usage, which comes with the next stage. */
  'account/rateLimits/read': { params: GetAccountRateLimitsParams | undefined; result: GetAccountRateLimitsResponse };
}

/**
 * The notifications OtherBench reads; any other is dropped. The record has to match the generated union exactly to
 * compile, so a listener's `switch` sees no name its type lacks.
 */
const NOTIFICATIONS: Record<ServerNotification['method'], true> = {
  error: true,
  warning: true,
  guardianWarning: true,
  configWarning: true,
  'thread/started': true,
  'thread/status/changed': true,
  'thread/closed': true,
  'thread/compacted': true,
  'thread/settings/updated': true,
  'thread/tokenUsage/updated': true,
  'turn/started': true,
  'turn/completed': true,
  'turn/diff/updated': true,
  'turn/plan/updated': true,
  'hook/started': true,
  'hook/completed': true,
  'item/started': true,
  'item/completed': true,
  'item/agentMessage/delta': true,
  'item/plan/delta': true,
  'item/reasoning/summaryTextDelta': true,
  'item/reasoning/summaryPartAdded': true,
  'item/reasoning/textDelta': true,
  'item/commandExecution/outputDelta': true,
  'item/commandExecution/terminalInteraction': true,
  'item/fileChange/outputDelta': true,
  'item/fileChange/patchUpdated': true,
  'item/mcpToolCall/progress': true,
  'item/autoApprovalReview/started': true,
  'item/autoApprovalReview/completed': true,
  'serverRequest/resolved': true,
  'mcpServer/startupStatus/updated': true,
  'model/rerouted': true,
  'account/updated': true,
  'account/rateLimits/updated': true,
};

export function isKnownNotification(method: string): method is ServerNotification['method'] {
  return Object.hasOwn(NOTIFICATIONS, method);
}

/** How each request from Codex is told no: its own "declined" answer where it has one, else null for a protocol error. */
const DECLINED = {
  'item/commandExecution/requestApproval': { decision: 'decline' } satisfies CommandExecutionRequestApprovalResponse,
  'item/fileChange/requestApproval': { decision: 'decline' } satisfies FileChangeRequestApprovalResponse,
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse,
  'item/tool/requestUserInput': { answers: {} } satisfies ToolRequestUserInputResponse,
  'item/tool/call': { success: false, contentItems: [{ type: 'inputText', text: 'OtherBench declined this call.' }] } satisfies DynamicToolCallResponse,
  'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null } satisfies McpServerElicitationRequestResponse,
  applyPatchApproval: { decision: { denied: { rejection: 'OtherBench declined this change.' } } } satisfies ApplyPatchApprovalResponse,
  execCommandApproval: { decision: { denied: { rejection: 'OtherBench declined this command.' } } } satisfies ExecCommandApprovalResponse,
  'account/chatgptAuthTokens/refresh': null,
  'attestation/generate': null,
} satisfies Record<ServerRequest['method'], unknown>;

export function isKnownRequest(method: string): method is ServerRequest['method'] {
  return Object.hasOwn(DECLINED, method);
}

/** The answer that declines `method`, or null when only a protocol error can. */
export function declinedAnswer(method: string): object | null {
  return isKnownRequest(method) ? DECLINED[method] : null;
}
