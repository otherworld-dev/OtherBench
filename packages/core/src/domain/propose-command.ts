/**
 * `propose_command`: an AI proposes a command for this machine's library, and the user's click on its card saves it.
 * Nothing but that click can: the card is an ask, never an approval, so no grant, policy or Auto answers it.
 */
import { MAX_COMMAND_FILE_BYTES } from './commands.js';

export const PROPOSE_COMMAND_TOOL = 'propose_command';

export const PROPOSE_COMMAND_DESCRIPTION =
  'Propose a command: text the user can send later, to any AI, by typing its name after a slash, such as /release. The user sees all of it on a card and saves it or not; nothing is saved without their click. ' +
  'Use it only when they ask for a command, or agreed that one would help. It is kept on this machine for every chat, never in a project. If there is one of that name already, the card shows what would be replaced.';

export const PROPOSE_COMMAND_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'What is typed after the slash: lower case letters, digits and hyphens, 64 at most.' },
    description: { type: 'string', description: 'One line on what it does, shown in the menu.' },
    instructions: { type: 'string', description: `The text that is sent, ${MAX_COMMAND_FILE_BYTES / 1024} KB at most. $ARGUMENTS is replaced by what the user types after the name.` },
  },
  required: ['name', 'description', 'instructions'],
};

const SAVE_FAILED = 'not saved, though the user clicked Save: ';
/** The tool's answer when Save was clicked and the command couldn't be saved. */
export const saveFailed = (reason: string): string => SAVE_FAILED + reason;
/** Why a command the user clicked Save for wasn't saved, from the tool's answer; null for any other answer. */
export const failedSaveReason = (result: unknown): string | null => (typeof result === 'string' && result.startsWith(SAVE_FAILED) ? result.slice(SAVE_FAILED.length) : null);

export const SUBAGENT_COMMAND_REFUSAL = "A sub-agent can't propose a command. Put what is worth keeping in your answer.";
export const UNATTENDED_COMMAND_REFUSAL = "Nobody is here to look at it, so a command can't be proposed in this run. Put its text in your reply.";
