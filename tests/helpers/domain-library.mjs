/**
 * domain-library.mjs — a throwaway DOMAIN library, for tests of the `<domain>/skills/<name>/` layout.
 *
 * Import it before anything from lib/: the library root and its layout are constants resolved when
 * lib/roots.mjs is first imported, and importing this file is what points METASKILLS_LIBRARY_ROOT at
 * the fixture. Then load the code under test with `await import()`:
 *
 *   import { DOMAIN_LIBRARY, git } from './helpers/domain-library.mjs';
 *   const { skillDir } = await import('../lib/skill-locator.mjs');
 *
 * It lives in the test process's own state dir (setup-isolated-state.mjs), which is removed on exit.
 * `origin` is a bare repo beside it, so a push goes nowhere else.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

if (!process.env.METASKILLS_STATE_DIR) throw new Error('domain-library.mjs needs the setup-isolated-state.mjs preload');

/** Every skill in the fixture, in the order a listing returns them. */
export const DOMAIN_SKILLS = [
  { name: 'compare-options', domain: 'general' },
  { name: 'trace-frames', domain: 'game-development' },
  { name: 'write-brief', domain: 'general' },
];

export const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const title = (slug) => slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

export function skillMd(name) {
  return `---\nname: ${name}\ndescription: "Use when a test needs the ${title(name)} skill. Returns one short answer."\n---\n\n# ${title(name)}\n\n## Example\n\nAsk for one answer and check it.\n`;
}

/** Write files as { 'relative/path': content } under `dir`. */
export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
}

// The rules a public collection checks on itself: one name per skill, README names it, links resolve.
const COLLECTION_TEST = `"""Offline contract checks for the collection."""
from pathlib import Path
import re
import unittest
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]


class CollectionTests(unittest.TestCase):
    def test_independent_skill_directories(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        names = set()
        for skill in ROOT.glob("*/skills/*/SKILL.md"):
            with self.subTest(skill=skill):
                name = skill.parent.name
                self.assertNotIn(name, names)
                names.add(name)
                self.assertRegex(name, r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                self.assertLessEqual(len(name), 64)
                self.assertIn(skill.relative_to(ROOT).as_posix(), readme)
                opening, meta, body = skill.read_text(encoding="utf-8").split("---", 2)
                self.assertEqual(opening, "")
                self.assertIn("name: " + name, meta.splitlines())
                self.assertRegex(meta, r"(?m)^description: .{1,1024}$")
                self.assertIn("example", body.lower())
                ui = skill.parent / "agents/openai.yaml"
                if ui.exists():
                    self.assertIn("$" + name, ui.read_text(encoding="utf-8"))
        self.assertTrue(names)

    def test_local_links_resolve_and_skill_links_travel(self):
        for page in ROOT.rglob("*.md"):
            scope = page.parent if page.name == "SKILL.md" else ROOT
            for href in re.findall(r"\\]\\(([^)]+)\\)", page.read_text(encoding="utf-8")):
                link = urlsplit(href)
                if link.scheme or not link.path:
                    continue
                target = (page.parent / unquote(link.path)).resolve()
                self.assertTrue(target.is_relative_to(scope), (page, href))
                self.assertTrue(target.exists(), (page, href))
`;

/** Build the fixture at `dir`, committed and pushed to `<dir>-origin.git`. Returns both paths. */
export function createDomainLibrary(dir) {
  const origin = `${dir}-origin.git`;
  const byDomain = [...DOMAIN_SKILLS].sort((a, b) => (a.domain < b.domain ? 1 : a.domain > b.domain ? -1 : 0));
  const rows = byDomain.map(({ name, domain }) => {
    const label = domain === 'general' ? 'General' : 'Game development';
    return `| ${label} | [${title(name)}](${domain}/skills/${name}/SKILL.md) | A test needs it | One short answer |`;
  });
  writeFiles(dir, {
    'README.md': `# Example Skills\n\n## Skills\n\n| Domain | Skill | Use it when | What you get |\n| --- | --- | --- | --- |\n${rows.join('\n')}\n\n## Notes\n\nEach folder stands alone.\n`,
    'tests/test_assets.py': COLLECTION_TEST,
    '.gitignore': '__pycache__/\n',
    ...Object.fromEntries(DOMAIN_SKILLS.map(({ name, domain }) => [`${domain}/skills/${name}/SKILL.md`, skillMd(name)])),
    // Files a package may hold that the hub's staging can not.
    'general/skills/compare-options/LICENSE': 'Example licence\n',
    'general/skills/compare-options/agents/openai.yaml': 'interface:\n  default_prompt: "Use $compare-options."\n',
    'general/skills/compare-options/references/notes.md': '# Notes\n\nOne reference.\n',
  });
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Fixture Author');
  git(dir, 'config', 'user.email', 'fixture@example.test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'fixture domain library');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'remote', 'set-head', 'origin', 'main');
  return { dir, origin };
}

export const { dir: DOMAIN_LIBRARY, origin: DOMAIN_ORIGIN } = createDomainLibrary(join(process.env.METASKILLS_STATE_DIR, 'domain-library'));
process.env.METASKILLS_LIBRARY_ROOT = DOMAIN_LIBRARY;
