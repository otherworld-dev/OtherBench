/** `api.library`: the skills library, and a project's skills that wait to be allowed (server/src/routes/library.ts). */
import type { CommandDraft } from '@otherbench/core/domain/commands.js';
import type { AllowedProject, CommandLibraryView, SkillImportPreview, SkillImportResult, SkillLibraryView, SkillPick, SkillView, WaitingCommands, WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { post, put, request } from './http.js';

export const libraryApi = {
  skills: () => request<SkillLibraryView>('/library/skills'),
  /** The same, after bringing Claude Code's copies up to date. */
  check: () => post<SkillLibraryView>('/library/skills/check', {}),
  view: (name: string) => request<SkillView>(`/library/skills/${encodeURIComponent(name)}`),
  preview: (folder: string) => post<SkillImportPreview>('/library/skills/import/preview', { folder }),
  import: (folder: string, skills: SkillPick[]) => post<SkillImportResult>('/library/skills/import', { folder, skills }),
  remove: (name: string) => post<{ to: string }>(`/library/skills/${encodeURIComponent(name)}/remove`, {}),
  useLibraryCopy: (name: string) => post<SkillLibraryView>(`/library/skills/${encodeURIComponent(name)}/use-library-copy`, {}),
  waiting: (chatId: string) => request<{ waiting: WaitingSkills | null }>(`/library/project-skills?chatId=${encodeURIComponent(chatId)}`),
  /** Allows exactly what was shown: a 409 if it changed since. */
  allow: (chatId: string, hash: string) => post<void>('/library/project-skills/allow', { chatId, hash }),
  /** The same two for a project's commands, which are allowed apart. */
  waitingCommands: (chatId: string) => request<{ waiting: WaitingCommands | null }>(`/library/project-commands?chatId=${encodeURIComponent(chatId)}`),
  /** This machine's own commands. */
  commands: () => request<CommandLibraryView>('/library/commands'),
  /** `seen`: the version it was made from, or null for a new one; a 409 when that isn't what is there. */
  saveCommand: ({ name, ...text }: CommandDraft, seen: string | null) => put<CommandLibraryView>(`/library/commands/${encodeURIComponent(name)}`, { ...text, version: seen }),
  deleteCommand: (name: string, seen: string) => request<{ to: string }>(`/library/commands/${encodeURIComponent(name)}?version=${encodeURIComponent(seen)}`, { method: 'DELETE' }),
  /** The projects whose own skills or commands were allowed. */
  allowed: () => request<{ projects: AllowedProject[] }>('/library/allowed'),
  takeBack: (folder: string) => post<{ projects: AllowedProject[] }>('/library/allowed/take-back', { folder }),
  allowCommands: (chatId: string, hash: string) => post<void>('/library/project-commands/allow', { chatId, hash }),
};
