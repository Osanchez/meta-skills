// skills-block.mjs — Renders the OpenSkills-format <skills_system> XML block from the
// canonical skill inventory (.ai-shared/generated/skill-inventory.json).
//
// This is the block OpenSkills' own `openskills sync` would write into AGENTS.md; we render
// it ourselves (see docs/archive/ai-shared-specs/ai-shared-finalization.md §3) so the SHA-manifest stays the owner of
// every generated surface instead of a second tool writing into them.

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderSkillsBlock(skills) {
  const skillEntries = skills
    .map((s) =>
      [
        '<skill>',
        `<name>${escapeXml(s.name)}</name>`,
        `<description>${escapeXml(s.description)}</description>`,
        '<location>global</location>',
        '</skill>',
      ].join('\n')
    )
    .join('\n\n');

  return [
    '<skills_system priority="1">',
    '',
    '## Available Skills',
    '',
    '<!-- SKILLS_TABLE_START -->',
    '<usage>',
    'When users ask you to perform tasks, check if any of the available skills below can help complete the task more effectively.',
    '',
    'How to use skills:',
    '- Invoke: `npx openskills read <skill-name>` (run in your shell)',
    '- The skill content will load with detailed instructions',
    '- Base directory provided in output for resolving bundled resources',
    '',
    'Usage notes:',
    '- Only use skills listed in <available_skills> below',
    '- Do not invoke a skill that is already loaded in your context',
    '</usage>',
    '',
    '<available_skills>',
    '',
    skillEntries,
    '',
    '</available_skills>',
    '<!-- SKILLS_TABLE_END -->',
    '',
    '</skills_system>',
  ].join('\n');
}
