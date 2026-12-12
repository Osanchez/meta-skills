/**
 * web-view-imports.test.mjs — a view must import every shared term it uses.
 *
 * The bug this exists for: `reviewTerms.js` was imported by nothing at all, while `Review.jsx`
 * referenced five of its exports. In a browser that is a ReferenceError at render time, React
 * unmounts the whole tree, and EVERY route goes blank — not just the broken one. The Review and
 * Settings tabs were dead this way, and nothing caught it: the module parses, `vite build`
 * succeeds (bundlers do not resolve free identifiers), and no test rendered a page.
 *
 * Settings had the same shape from a missed rename — it rendered `<SaveState>` when the component
 * defined right above it is called `Status`.
 *
 * Scope, stated plainly: this is a regex check over the shared TERM modules, not a linter. It
 * catches "used but never imported" for exactly those files, which is the class that broke here.
 * A general undefined-identifier check needs a real JSX-aware linter, which this repo does not have.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';

const SRC = join(APP_ROOT, 'web/app/src');
const VIEWS = join(SRC, 'views');

/** The shared definition modules every view pulls its wording from. */
const TERM_MODULES = ['reviewTerms.js', 'evalTerms.js', 'scoreTerms.js'];

function exportsOf(file) {
  const text = readFileSync(join(SRC, file), 'utf8');
  return [...text.matchAll(/^export (?:const|function)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
}

test('every shared term a view uses is imported by that view', () => {
  const views = readdirSync(VIEWS).filter((f) => f.endsWith('.jsx'));
  assert.ok(views.length > 0, 'there are views to check');

  const problems = [];
  for (const mod of TERM_MODULES) {
    if (!existsSync(join(SRC, mod))) continue;
    const names = exportsOf(mod);
    assert.ok(names.length > 0, `${mod} exports something`);

    for (const view of views) {
      const text = readFileSync(join(VIEWS, view), 'utf8');
      // What this view imports from THIS module, if anything.
      const importRe = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*['"][^'"]*${mod.replace('.', '\\.')}['"]`);
      const imported = new Set((text.match(importRe)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean));

      for (const name of names) {
        // Referenced as an identifier, not merely as a substring of a longer word.
        const used = new RegExp(`(?<![\\w$.])${name}(?![\\w$])`).test(text.replace(importRe, ''));
        if (used && !imported.has(name)) problems.push(`${view} uses ${name} from ${mod} without importing it`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('a view never renders a component that is not defined or imported', () => {
  // Narrow on purpose: only JSX tags in PascalCase, which are components rather than DOM elements.
  // `<SaveState>` passed the bundler and blanked the Settings tab at runtime.
  const problems = [];
  for (const view of readdirSync(VIEWS).filter((f) => f.endsWith('.jsx'))) {
    const text = readFileSync(join(VIEWS, view), 'utf8');
    const defined = new Set([
      ...[...text.matchAll(/(?:function|const)\s+([A-Z][\w$]*)/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\s+([A-Z][\w$]*)\s+from/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\s*\{([^}]*)\}/g)]
        .flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()))
        .filter((n) => /^[A-Z]/.test(n)),
      // Destructured out of an object — `const { Component } = widget`. A dashboard that renders a
      // component chosen at runtime from a registry has no other way to name it, and this is a real
      // definition site the check simply could not see. Extended rather than relaxed: the tag must
      // still be bound to SOMETHING in the file, which is the property that caught <SaveState>.
      ...[...text.matchAll(/(?:const|let)\s*\{([^}]*)\}\s*=/g)]
        .flatMap((m) => m[1].split(',').map((x) => x.trim().split(':').pop().trim()))
        .filter((n) => /^[A-Z][\w$]*$/.test(n)),
    ]);
    // React.Fragment shorthand and namespaced tags are not plain identifiers.
    for (const m of text.matchAll(/<([A-Z][\w$]*)(?![\w$.])/g)) {
      if (!defined.has(m[1])) problems.push(`${view} renders <${m[1]}> which is neither defined nor imported`);
    }
  }
  assert.deepEqual([...new Set(problems)], [], [...new Set(problems)].join('\n'));
});

test('both Files tabs go through ONE shared browser — they cannot drift apart again', () => {
  // They had drifted: the Skills viewer rendered markdown and showed file sizes but was read-only
  // and knew nothing about the package layout; the review viewer could create/edit/delete but
  // showed every file as raw text. Each had what the other needed, and every future fix would have
  // had to be made twice.
  const skills = readFileSync(join(VIEWS, 'Skills.jsx'), 'utf8');
  const review = readFileSync(join(VIEWS, 'Review.jsx'), 'utf8');
  for (const [name, src] of [['Skills.jsx', skills], ['Review.jsx', review]]) {
    assert.match(src, /import SkillFiles from '\.\.\/components\/SkillFiles\.jsx'/, `${name} uses the shared browser`);
    assert.match(src, /<SkillFiles\b/, `${name} renders it`);
    // A second private tree implementation is how they diverged the first time.
    assert.ok(!/function (buildTree|TreeDir|TreeFile|sortedChildren)\b/.test(src),
      `${name} must not re-implement the tree`);
    assert.ok(!/const DIR_PURPOSE\b/.test(src), `${name} must not re-declare directory purposes`);
  }
  // The live library is read-only from the UI: it is written by ai:sync after a merge. Passing a
  // save callback there would put edits into the canonical source with nobody having approved them.
  const filesFn = skills.slice(skills.indexOf('function Files({ name, tree })'), skills.indexOf('function SkillDetail'));
  assert.ok(!/onSave=/.test(filesFn), 'the live skill viewer must not be writable');
  assert.match(review, /onSave=\{save\}/, 'the staged draft is writable');
});

test('the file viewer pane can shrink — a grid item without min-w-0 blows out the layout', () => {
  // Measured before the fix: the pane rendered 3900px wide at EVERY viewport and pushed the page
  // into horizontal scroll, because a grid item defaults to min-width:auto and refuses to shrink
  // below its widest unwrapped line (report-view's frontmatter description is one very long line).
  // The overflow-auto containers inside are what should scroll, and they cannot while the track
  // keeps growing.
  const src = readFileSync(join(SRC, 'components/SkillFiles.jsx'), 'utf8');
  const cards = [...src.matchAll(/<Card className="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(cards.length >= 2, 'both panes are Cards');
  for (const cls of cards) assert.match(cls, /\bmin-w-0\b/, 'every grid-child pane must be able to shrink');
});

/**
 * Every row of fixed-width tabs must scroll ITSELF rather than widen the page.
 *
 * The same defect appeared three times — the top nav, the Review sub-tabs, and the Skills detail
 * sub-tabs — and it fails identically each time: a flex item defaults to `min-width: auto`, so a
 * row of `px-4` tabs widens its parent instead of shrinking. Measured before the fix: the top nav
 * put the page into 120px of horizontal scroll at a 600px viewport, on EVERY route, and /review
 * was still 88px over at 375 after the nav was fixed. Sibling of the file-viewer test above, which
 * is the same bug reached from the other direction.
 */
test('a row of fixed-width tabs scrolls itself instead of widening the page', () => {
  const strips = [
    ['App.jsx', join(SRC, 'App.jsx'), /<nav className="([^"]*)"/],
    ['Review.jsx', join(VIEWS, 'Review.jsx'), /<div className="([^"]*)flex items-center gap-1([^"]*)border-b border-hair"/],
    ['Skills.jsx', join(VIEWS, 'Skills.jsx'), /<div className="([^"]*)flex items-center gap-1([^"]*)border-b border-hair"/],
  ];
  for (const [name, path, re] of strips) {
    const src = readFileSync(path, 'utf8');
    const m = src.match(re);
    assert.ok(m, `${name}: could not find the tab strip — if it was renamed, update this test rather than dropping it`);
    const cls = m[0];
    assert.match(cls, /\boverflow-x-auto\b/, `${name}: the tab strip must scroll itself`);
    assert.match(cls, /\bno-scrollbar\b/, `${name}: and do it without drawing a bar under the tabs`);
  }

  // The tabs themselves must not shrink or wrap, or the strip collapses into unreadable stubs
  // instead of scrolling.
  for (const [name, path] of [['App.jsx', join(SRC, 'App.jsx')], ['Review.jsx', join(VIEWS, 'Review.jsx')], ['Skills.jsx', join(VIEWS, 'Skills.jsx')]]) {
    const src = readFileSync(path, 'utf8');
    for (const m of src.matchAll(/`([^`]*(?:px-4 py-2 text-sm transition-colors|px-3 py-1\.5 text-sm)[^`]*)`/g)) {
      assert.match(m[1], /\bshrink-0\b/, `${name}: a tab must not shrink`);
      assert.match(m[1], /\bwhitespace-nowrap\b/, `${name}: a tab label must not wrap`);
    }
  }

  // `.no-scrollbar` has to actually exist, or every assertion above passes on a class that does
  // nothing.
  const css = readFileSync(join(SRC, 'index.css'), 'utf8');
  assert.match(css, /\.no-scrollbar\s*\{/, 'the utility the strips rely on must be defined');
});

test('the pager wraps rather than pushing the page wide', () => {
  // Same family: the count, the per-page select and up to nine page buttons are ~390px of fixed
  // content inside a flex row that refused to shrink.
  const src = readFileSync(join(SRC, 'components/Pager.jsx'), 'utf8');
  assert.match(src, /flex flex-wrap items-center justify-between/, 'the outer row wraps');
  assert.match(src, /flex min-w-0 flex-wrap items-center gap-2/, 'and the controls group can shrink');
});

test('inputs are rectangular, and every input goes through the one .field class', () => {
  // A 999px radius reads as a search box and is actively wrong on a multi-line textarea — the code
  // editor rendered with rounded ends. Buttons and pills keep theirs; only fields changed.
  const css = readFileSync(join(SRC, 'index.css'), 'utf8');
  const field = css.slice(css.indexOf('.field {'), css.indexOf('.field:focus'));
  assert.ok(!/rounded-pill/.test(field), '.field must not be a pill');
  assert.match(field, /rounded-lg/);

  // The shape is defined once because every input in the app uses this class. A raw <input> with
  // its own styling is how one control drifts back to a different shape.
  const problems = [];
  for (const dir of ['views', 'components']) {
    for (const f of readdirSync(join(SRC, dir)).filter((n) => n.endsWith('.jsx'))) {
      const src = readFileSync(join(SRC, dir, f), 'utf8');
      for (const m of src.matchAll(/<(input|textarea|select)\b[^>]*className="([^"]*)"/g)) {
        if (!/\bfield\b/.test(m[2])) problems.push(`${dir}/${f}: <${m[1]}> does not use .field`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

/**
 * The package tree's collapse state must be the USER'S, not something recomputed each render.
 *
 * The bug: the open file's ancestors were revealed inline in the render body and the result passed
 * down as the collapsed set, so it silently overrode every click. A folder containing the open file
 * could not be collapsed at all — state updated, the next render undid it, nothing on screen said
 * why. `revealAncestors` alone cannot prevent this (it reveals whenever it is called); the fix is
 * that it is called from an effect keyed on `openPath`, so only a CHANGE of open file reveals.
 */
test('the file tree reveals on open-path change, never on every render', () => {
  const src = readFileSync(join(SRC, 'components/SkillFiles.jsx'), 'utf8');
  assert.match(src, /useEffect\(\(\) => \{ setCollapsed\(\(prev\) => revealAncestors\(prev, openPath\)\); \}, \[openPath\]\)/,
    'reveal runs from an effect keyed on openPath');
  assert.match(src, /collapsed=\{collapsed\}/, 'the tree receives the real collapsed state');
  assert.ok(!/collapsed=\{revealed\}/.test(src), 'a per-render derived set must not stand in for it');
});

/**
 * Every folder row must be clickable, in BOTH callers.
 *
 * The name was wired only to `onSelectDir`, which the read-only live-library viewer never passes —
 * so on the Skills tab clicking a folder did nothing at all, and only the 10px chevron collapsed it.
 */
test('a folder row does something when clicked even with no selection handler', () => {
  const src = readFileSync(join(SRC, 'components/SkillFiles.jsx'), 'utf8');
  assert.match(src, /selectable \? onSelectDir\(selected \? '' : path\) : onToggle\(path\)/,
    'the name falls back to collapsing when the tree is not selectable');
});

/**
 * Gate 5 offers TWO experiments and one scheduling choice. The failure this guards is the one a
 * reader hit on the live tab: "Lift test", "Regression suite" and "Or queue it" rendered as three
 * peers, so the queue read as a third kind of measurement — or as a duplicate of the other two.
 *
 * It is neither: `enqueue()` in eval-queue.mjs writes `kind: 'lift'` unconditionally, so queueing
 * is the lift run deferred under a shared cap. If that ever becomes configurable, this test fails
 * and the copy has to be revisited — which is the point. Copy that describes a coupling in code is
 * only true while the coupling holds.
 */
test('Gate 5 describes exactly the Tier-3 kinds the runner can run', () => {
  const skills = readFileSync(join(SRC, 'components/Tier3Run.jsx'), 'utf8');
  const runner = readFileSync(join(APP_ROOT, 'lib/tier3-runner.mjs'), 'utf8');

  const runnable = [...runner.matchAll(/^\s{2}(\w+): join\(BENCH_DIR, '/gm)].map((m) => m[1]);
  assert.deepEqual(runnable.filter((k) => k !== 'routing').sort(), ['contract', 'lift', 'regression'], 'the per-skill kinds on the Tests tab');
  assert.ok(runnable.includes('routing'), 'routing is a library-wide kind, run from the Suite tab');

  const block = skills.match(/const TIER3_KINDS = \{[\s\S]*?\n\};/);
  assert.ok(block, 'components/Tier3Run.jsx defines TIER3_KINDS');
  const described = [...block[0].matchAll(/^\s{2}(\w+): \{/gm)].map((m) => m[1]);
  assert.deepEqual(described.sort(), runnable.filter((k) => k !== 'routing').sort(),
    'every runnable Tier-3 kind is described on the tab, and nothing else is');

  // Each one must say what it does and what the number means, not just name itself.
  for (const kind of described) {
    for (const field of ['asks', 'how', 'reads', 'needs']) {
      const body = block[0].split(`${kind}: {`)[1].split('\n  },')[0];
      assert.ok(new RegExp(`^\\s{4}${field}:`, 'm').test(body),
        `${kind} explains "${field}" before anyone spends money on it`);
    }
  }
});

test('every Tier-3 run goes through the queue — there is no second door', () => {
  const route = readFileSync(join(APP_ROOT, 'web/routes/tier3.mjs'), 'utf8');
  const api = readFileSync(join(SRC, 'api.js'), 'utf8');
  const skills = readFileSync(join(VIEWS, 'Skills.jsx'), 'utf8');

  // The confirmed POST enqueues; it must not spawn a run beside the loop. Two doors onto the same
  // spending meant a run could start while another was already going, with nothing showing both.
  assert.ok(!/\brunTier3\(/.test(route), 'the route no longer spawns a run directly');
  assert.match(route, /addEntries\(\{ skills: \[name\], kind/, 'it submits a kind-tagged entry');
  assert.match(route, /startQueue\(/, 'and starts the loop when nothing is draining');

  // The cap is GONE, and its absence is asserted rather than merely untested — a removed spend
  // guard that nothing pins tends to grow back. What the submit carries instead is the skill's own
  // measured cost, which is the question the cap field was badly asking.
  assert.ok(!/budgetUsd/.test(route), 'the route neither takes nor requires a budget cap');
  assert.ok(!/budgetUsd/.test(api), 'and the client does not send one');
  assert.match(route, /projectRunCost\(\{ skill: name, kind, trials \}\)/,
    'the confirm plan carries this skill\'s measured cost per run');

  // The UI has no add-to-queue call of its own any more; that is what made queueing read as a
  // third kind of measurement sitting beside lift and regression.
  assert.ok(!/evalQueueAdd/.test(api), 'the client has no separate enqueue call');
  assert.ok(!/QueueAddForSkill/.test(skills), 'and the Tests tab has no separate queue control');
});

test('the queue keeps lift and regression apart — they are different experiments', () => {
  const queueLib = readFileSync(join(APP_ROOT, 'lib/eval-queue.mjs'), 'utf8');

  // Was hardcoded `kind: 'lift'` while queueing was opt-in and lift-only. Both experiments land
  // here now, and collapsing them would let a queued lift run suppress a regression run.
  assert.ok(!/kind: 'lift',$/m.test(queueLib), 'the entry kind is not hardcoded');
  assert.match(queueLib, /export const QUEUE_KINDS = \['lift', 'regression', 'contract', 'routing'\]/, 'every kind is accepted');
  assert.match(queueLib, /\$\{e\.skill\}::\$\{e\.kind\}::\$\{e\.harness/, 'dedupe is keyed on skill, kind AND harness');

  // The Dashboard table has to say which experiment a row is, now that a row can be either.
  const ui = readFileSync(join(SRC, 'components/MeasurementQueue.jsx'), 'utf8');
  assert.match(ui, /label: 'Experiment'/, 'the queue table names the experiment per row');
  assert.match(ui, /e\.kind \?\? 'lift'/, 'and renders it, defaulting pre-kind entries to lift');
});

test('the queue loop reloads between entries, so a submit mid-drain is not lost', () => {
  const queueLib = readFileSync(join(APP_ROOT, 'lib/eval-queue.mjs'), 'utf8');
  const loop = queueLib.slice(queueLib.indexOf('export async function startQueue'));

  // Iterating a snapshot both missed entries added during a run and then clobbered them on the
  // next save(). With the run button as the only way in, that is the common case, not a corner.
  assert.ok(!/for \(const entry of q\.entries\)/.test(loop), 'the loop does not iterate a snapshot');
  assert.match(loop, /const live = loadQueue\(\);/, 'it re-reads the queue each iteration');
  assert.match(loop, /q = loadQueue\(\);\n\s*Object\.assign\(q\.entries\.find/,
    'and merges a finished run onto a re-read queue rather than an eight-minute-old one');
});
