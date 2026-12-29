import { describe, expect, it } from 'vitest';
import { isLicenceFile, isTiedLicence, licenceLabel } from '../src/domain/skill-licence.js';

// Wording of real licences found with Claude Code's plugins and skills in December 2026, shortened.
const SERVICES = `© 2025 Anthropic, PBC. All rights reserved.

LICENSE: Use of these materials (including all code, prompts, assets, files,
and other components of this Skill) is governed by your agreement with
Anthropic regarding use of Anthropic's services.

- Extract these materials from the Services or retain copies of these
  materials outside the Services`;
const PLUGIN = `Claude Security for Claude Code

Copyright (c) 2026 Anthropic, PBC. All rights reserved.

for your internal use, solely with Claude Code or other Anthropic products
and services. You may not use the Plugin with any non-Anthropic product.`;
const MIT = 'MIT License\n\nCopyright (c) 2025 Jesse Vincent\n\nPermission is hereby granted, free of charge, to any person obtaining a copy';
const APACHE = '\n                                 Apache License\n                           Version 2.0, January 2004\n\n   Copyright 2025 Anthropic, PBC. All rights reserved.';

describe('isTiedLicence', () => {
  it.each([
    ['its document skills', SERVICES],
    ['its security plugin', PLUGIN],
    ['curly quotes and Markdown', '**Use** is allowed only\n> with **Claude** products.'],
    ["one sentence that's enough", 'You may keep no copies outside of the Services.'],
    ['use in connection with Claude', 'You may use the Skill solely in connection with Claude.'],
    ["use in connection with Anthropic's products", "The Skill may be used only in connection with Anthropic's products or services."],
    ['the same, over lines and in bold', '**Solely** for use in connection with\n> your use of the **Claude** products.'],
    ['all rights reserved, and nothing granted', 'Copyright 2026 Anthropic. All rights reserved.'],
  ])('is true for %s', (_what, text) => {
    expect(isTiedLicence([text], ['Proprietary. LICENSE.txt has complete terms'])).toBe(true);
    expect(isTiedLicence([MIT, text], [null])).toBe(true);
  });

  it('is false for an open licence, whoever wrote it, and for none', () => {
    expect(isTiedLicence([MIT], ['MIT'])).toBe(false);
    expect(isTiedLicence([APACHE], ['Complete terms in LICENSE.txt'])).toBe(false);
    // Anthropic only holds the copyright.
    expect(isTiedLicence([MIT.replace('Jesse Vincent', 'Anthropic, PBC')], ['MIT'])).toBe(false);
    expect(isTiedLicence([`${APACHE}\n\n   Contributions are used in connection with the Work. Anthropic is a trademark of Anthropic, PBC.`], ['Apache-2.0'])).toBe(false);
    expect(isTiedLicence([], ['Apache-2.0', null])).toBe(false);
    expect(isTiedLicence([], [null])).toBe(false);
  });

  it('goes by the header when there is no text, and by the text when there is one', () => {
    expect(isTiedLicence([], ['Proprietary. LICENSE.txt has complete terms'])).toBe(true);
    expect(isTiedLicence([], ['For use with Claude Code only'])).toBe(false);
    expect(isTiedLicence([], ["Only for use with Anthropic's services"])).toBe(true);
    expect(isTiedLicence(['Property of Example Ltd. Staff may use this in any program.'], ['Proprietary'])).toBe(false);
  });
});

it('names a licence by its header, else by the first line of its text', () => {
  expect(licenceLabel('Apache-2.0', APACHE)).toBe('Apache-2.0');
  expect(licenceLabel('Complete terms in LICENSE.txt', APACHE)).toBe('Apache License');
  expect(licenceLabel('SEE LICENSE IN LICENSE', MIT)).toBe('MIT License');
  expect(licenceLabel(null, `# ${MIT}`)).toBe('MIT License');
  expect(licenceLabel('Complete terms in LICENSE.txt', null)).toBe('Complete terms in LICENSE.txt');
  expect(licenceLabel(null, null)).toBeNull();
});

it('knows a licence file by its name', () => {
  for (const name of ['LICENSE', 'licence.txt', 'LICENSE-MIT', 'COPYING', 'Terms.md']) expect(isLicenceFile(name), name).toBe(true);
  for (const name of ['licensing.md', 'SKILL.md', 'my-license.txt']) expect(isLicenceFile(name), name).toBe(false);
});
