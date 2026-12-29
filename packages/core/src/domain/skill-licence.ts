/**
 * What a skill's licence says, as far as importing it needs to know. Pure (no Node imports).
 */

/** A licence file by its name: LICENSE, LICENCE.txt, COPYING, LICENSE-MIT, TERMS.md. */
export const isLicenceFile = (name: string): boolean => /^(?:licen[cs]e|copying|terms)(?:[-_.][\w.-]*)?$/i.test(name);

/** Ways a licence ties use to Anthropic's services, or forbids it elsewhere. From the ones in use at the end of 2026. */
const TIES = [
  // Its browser, computer-use, Word, PDF, PowerPoint and Excel skills.
  /governed by (?:your|an?|the) agreement with anthropic/,
  /regarding use of anthropic's services/,
  /outside (?:of )?(?:the services|anthropic's|claude)/,
  // Its Claude Security plugin.
  /proprietary to anthropic/,
  /\bnon-anthropic\b/,
  /\b(?:only|solely|exclusively) (?:be used |for use )?(?:with|within|in|on|through|in connection with) (?:the |your use of (?:the )?)?(?:claude|anthropic)/,
  /anthropic's (?:consumer|commercial) terms/,
];
/** A licence that lets anybody use the text anywhere, whoever wrote it. */
const OPEN = /\bapache license\b|\bapache-2\.0\b|permission is hereby granted, free of charge|redistribution and use in source and binary forms|creative commons|mozilla public license|gnu (?:lesser |affero )?general public license|permission to use, copy, modify/;

/**
 * Whether the licence only lets a skill be used with Anthropic's services. `texts` are its licence files (and its
 * plugin's), `fields` the licence named in its header (and its plugin's). A header that only says "Proprietary", with
 * no text to read, counts too: nothing then says it may be used elsewhere.
 */
export function isTiedLicence(texts: readonly string[], fields: readonly (string | null)[]): boolean {
  const plain = (text: string): string => text.replace(/[\u2018\u2019]/g, "'").replace(/[*_`>#\s]+/g, ' ').toLowerCase();
  const all = [...texts, ...fields.filter((field) => field !== null)].map(plain);
  if (all.some((text) => TIES.some((tie) => tie.test(text)))) return true;
  if (texts.some((text) => /anthropic/i.test(text) && /all rights reserved/i.test(text) && !OPEN.test(plain(text)))) return true;
  return texts.length === 0 && fields.some((field) => field !== null && /\bproprietary\b/i.test(field));
}

/** A licence in a few words: what the header says, unless that only points at the file, else the file's first line. */
export function licenceLabel(field: string | null, text: string | null): string | null {
  const points = field !== null && /\b(?:in|see)\b.*(?:licen[cs]e|copying|terms)|(?:licen[cs]e|copying|terms)\S*\.(?:txt|md)/i.test(field);
  if (field !== null && !points) return field;
  const first = text?.split(/\r?\n/).map((line) => line.replace(/^[#*\s]+|[#*\s]+$/g, '')).find((line) => line !== '');
  return first?.slice(0, 100) ?? field;
}
