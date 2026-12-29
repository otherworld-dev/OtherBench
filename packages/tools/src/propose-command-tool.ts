import { checkCommandDraft, type CommandDraft } from '@otherbench/core/domain/commands.js';
import { PROPOSE_COMMAND_DESCRIPTION, PROPOSE_COMMAND_PARAMETERS, PROPOSE_COMMAND_TOOL, saveFailed } from '@otherbench/core/domain/propose-command.js';
import { inputError, type AskFn } from '@otherbench/core/domain/thread-tools.js';
import type { CommandShelf } from '@otherbench/core/ports/command-shelf.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';

/** Only these are taken from a call: there is no way to say where a command goes. */
function proposalOf(args: unknown): Record<'name' | 'description' | 'instructions', unknown> {
  const { name, description, instructions } = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  return { name, description, instructions };
}

const isSame = (a: CommandDraft, b: CommandDraft): boolean => a.description === b.description && a.argumentHint === b.argumentHint && a.instructions === b.instructions;

/**
 * `propose_command`, for API engines and, relayed, Claude Code. The broker lets it run (source `thread`) because
 * running it only raises a card: a click on Save, and nothing else, writes the command, exactly as the card had it.
 */
export function proposeCommandTool(shelf: CommandShelf, askUser: AskFn): ToolSpec {
  return {
    name: PROPOSE_COMMAND_TOOL,
    description: PROPOSE_COMMAND_DESCRIPTION,
    parameters: PROPOSE_COMMAND_PARAMETERS,
    risk: 'mutate',
    source: 'thread',
    // Makes the relay to Claude Code run only an argument object the gate decided on.
    describeCall: async (args) => ({ args: proposalOf(args), risk: 'mutate' }),
    execute: async (args, ctx) => {
      const proposal = proposalOf(args);
      const checked = checkCommandDraft({ ...proposal, argumentHint: '' });
      if ('problem' in checked) return inputError(checked.problem);
      const there = await shelf.look(checked.name);
      if (there !== null && 'problem' in there) return inputError(there.problem);
      // The tool has no hint to give, so the user's own stays.
      const draft = checkCommandDraft({ ...checked, argumentHint: there?.draft.argumentHint ?? '' });
      if ('problem' in draft) return inputError(draft.problem);
      if (there && isSame(there.draft, draft)) return `not saved: /${draft.name} is there already, and is the same.`;
      const { name, ...text } = draft;
      const outcome = await askUser(ctx, {
        ...{ kind: 'command', toolName: PROPOSE_COMMAND_TOOL, name, ...text },
        replaces: there && { description: there.draft.description, argumentHint: there.draft.argumentHint, instructions: there.draft.instructions, dropsLines: there.otherLines },
        claudeToo: await shelf.claudeHas(name),
      });
      if ('unattended' in outcome) return 'not saved: nobody is here to look at it. Put its text in your reply.';
      if ('cancelled' in outcome) return 'not saved: the turn was stopped before the user answered.';
      if (!('approve' in outcome.reply)) return "not saved: the user didn't want it. Don't propose it again unless they ask.";
      try {
        await shelf.saveProposed(draft, there?.version ?? null);
      } catch (err) {
        return saveFailed(err instanceof Error ? err.message : "It couldn't be written.");
      }
      return `saved: the user can type /${name} in any chat on this machine from their next message on.`;
    },
  };
}
