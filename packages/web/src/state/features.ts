import { create } from 'zustand';
import type { AppSettings } from '@otherbench/core/ports/store.js';
import { DEFAULT_HANDOVER_THRESHOLD } from '@otherbench/core/domain/handover.js';
import { api } from './api.js';

/**
 * GitHub and Nextcloud on or off on this machine (Settings, Features). Off hides every part of the UI that uses it.
 * Also the fresh chat card's switch and threshold (Settings, Claude accounts), which the card reads on every render, and
 * the start commands the Deck and Issues tabs' Chat buttons send (Settings, Features). And the profile each AI's line of
 * "Carry on with..." uses (Settings, Profiles).
 */
export interface Features {
  github: boolean;
  nextcloud: boolean;
  handoverEnabled: boolean;
  handoverThresholdTokens: number;
  deckStartCommand: string;
  issueStartCommand: string;
  /** The chat agenda (Settings, Features): the Code panel's Agenda tab and the Inspector's Agenda section. Off by default. */
  chatAgenda: boolean;
  /** Chat notes (Settings, Features): the Inspector's My notes section. Off by default. */
  chatNotes: boolean;
  /** Git safety rules (Settings, Features): the server refuses the shell commands they name. Off by default. */
  gitRules: boolean;
  /** The Nextcloud tab's parts (Settings, Features, under Nextcloud), each on by default; only shown while `nextcloud` is on. */
  deck: boolean;
  wiki: boolean;
  links: boolean;
  /** Copy each app's notes to its Collectives page (Settings, Features). On by default. */
  notesToCollectives: boolean;
  /** The profile "Carry on with..." offers for each AI, by id; one left out uses that AI's first profile. */
  engineDefaults: AppSettings['engineDefaults'];
}

/** The last answer, so a window opens with the right tabs rather than flashing the ones that are off. */
const STORAGE_KEY = 'otherbench.features';
const ALL_ON: Features = { github: true, nextcloud: true, handoverEnabled: true, handoverThresholdTokens: DEFAULT_HANDOVER_THRESHOLD, deckStartCommand: '', issueStartCommand: '', chatAgenda: false, chatNotes: false, gitRules: false, deck: true, wiki: true, links: true, notesToCollectives: true, engineDefaults: {} };

/** Whatever a server or an old saved answer holds, as a map. */
const asDefaults = (value: unknown): AppSettings['engineDefaults'] => (typeof value === 'object' && value !== null ? value : {});

function loadFeatures(): Features {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<Features> | null;
    return {
      github: raw?.github !== false,
      nextcloud: raw?.nextcloud !== false,
      handoverEnabled: raw?.handoverEnabled !== false,
      handoverThresholdTokens: typeof raw?.handoverThresholdTokens === 'number' ? raw.handoverThresholdTokens : DEFAULT_HANDOVER_THRESHOLD,
      deckStartCommand: typeof raw?.deckStartCommand === 'string' ? raw.deckStartCommand : '',
      issueStartCommand: typeof raw?.issueStartCommand === 'string' ? raw.issueStartCommand : '',
      chatAgenda: raw?.chatAgenda === true,
      chatNotes: raw?.chatNotes === true,
      gitRules: raw?.gitRules === true,
      deck: raw?.deck !== false,
      wiki: raw?.wiki !== false,
      links: raw?.links !== false,
      notesToCollectives: raw?.notesToCollectives !== false,
      engineDefaults: asDefaults(raw?.engineDefaults),
    };
  } catch {
    return ALL_ON;
  }
}

export const useFeatures = create<Features>(() => loadFeatures());

/** Takes the switches from settings the server sent. */
export function applyFeatures(settings: Pick<AppSettings, 'githubEnabled' | 'nextcloudEnabled'> & Partial<Pick<AppSettings, 'handoverEnabled' | 'handoverThresholdTokens' | 'deckStartCommand' | 'issueStartCommand' | 'chatAgenda' | 'chatNotes' | 'gitRules' | 'nextcloudDeck' | 'nextcloudWiki' | 'nextcloudLinks' | 'appNotesToCollectives' | 'engineDefaults'>>): void {
  const features: Features = {
    github: settings.githubEnabled !== false,
    nextcloud: settings.nextcloudEnabled !== false,
    handoverEnabled: settings.handoverEnabled !== false,
    handoverThresholdTokens: typeof settings.handoverThresholdTokens === 'number' ? settings.handoverThresholdTokens : DEFAULT_HANDOVER_THRESHOLD,
    deckStartCommand: typeof settings.deckStartCommand === 'string' ? settings.deckStartCommand : '',
    issueStartCommand: typeof settings.issueStartCommand === 'string' ? settings.issueStartCommand : '',
    chatAgenda: settings.chatAgenda === true,
    chatNotes: settings.chatNotes === true,
    gitRules: settings.gitRules === true,
    deck: settings.nextcloudDeck !== false,
    wiki: settings.nextcloudWiki !== false,
    links: settings.nextcloudLinks !== false,
    notesToCollectives: settings.appNotesToCollectives !== false,
    engineDefaults: asDefaults(settings.engineDefaults),
  };
  useFeatures.setState(features);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(features));
  } catch {
    // Storage full or blocked: the next start just asks the server again.
  }
}

/** Reads them from the server: at start-up (each events hello) and whenever another window changes them. */
export function refreshFeatures(): void {
  // A promise from the start, so a mocked or older client's failure is logged rather than thrown.
  Promise.resolve()
    .then(() => api.settings.get())
    .then((settings) => {
      if (settings) applyFeatures(settings);
    })
    .catch((err: unknown) => console.error('[otherbench-web] failed to load the feature switches:', err));
}
