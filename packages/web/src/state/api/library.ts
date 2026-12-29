/** `api.library`: the skills library, and a project's skills that wait to be allowed (server/src/routes/library.ts). */
import type { SkillImportPreview, SkillImportResult, SkillLibraryView, SkillPick, SkillView, WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { request, post } from './http.js';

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
};
