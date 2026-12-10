/**
 * routes/exports.mjs — download a skill packaged for one harness, for someone without this repo.
 *
 * Every download goes through scripts/ai/export-skill.mjs, the same code as
 * `npm run ai:skills:export`, so the hub can never hand out a package the CLI would refuse (grader
 * files, a missing referenced script, a secret, a description a strict harness rejects). A refused
 * export is a 422 carrying the checker's reasons, which the UI shows instead of a broken file.
 *
 * Read-only: the package is built in a temporary folder and deleted once it has been sent. Nothing
 * under the canonical source or a harness folder is touched.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { exportSkill, ExportError, EXPORT_HARNESSES, FORMATS } from '../../tooling/export-skill.mjs';
import { SKILLS_DIR } from '../../lib/paths.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { sendJson, HttpError } from '../http-util.mjs';

const CONTENT_TYPES = { 'tar.gz': 'application/gzip', zip: 'application/zip' };

/** `opts` is a test seam: { skillsSrc }. */
export function registerExportRoutes(router, { skillsSrc = SKILLS_DIR } = {}) {
  router.get('/api/exports/harnesses', async (req, res) => {
    sendJson(res, 200, {
      harnesses: EXPORT_HARNESSES.map(({ id, label, dir }) => ({ id, label, dir: dir ? `~/${dir}` : null })),
      // `dir` is a server-side folder, not something a browser can download.
      formats: FORMATS.filter((f) => f !== 'dir'),
    });
  });

  // ?harness=<id>&format=tar.gz|zip
  router.get('/api/exports/skill/:name', async (req, res, { params, query }) => {
    const harness = query.harness;
    const format = query.format || 'tar.gz';
    if (!harness) throw new HttpError(400, 'harness is required');
    if (!CONTENT_TYPES[format]) throw new HttpError(400, `format must be one of: ${Object.keys(CONTENT_TYPES).join(', ')}`);

    const outDir = await mkdtemp(join(tmpdir(), 'ms-export-'));
    try {
      let result;
      try {
        result = await exportSkill(params.name, harness, { skillsSrc, outDir, format });
      } catch (err) {
        if (!(err instanceof ExportError)) throw err;
        // The first line names the skill and harness; the rest are the individual problems.
        const [headline, ...rest] = err.message.split('\n');
        const problems = rest.map((l) => l.replace(/^\s*-\s*/, '')).filter(Boolean);
        const status = /^(unknown|no skill)/.test(headline) ? 400 : 422;
        throw new HttpError(status, headline.replace(/:$/, ''), problems.length ? { problems } : null);
      }
      const body = await readFile(result.path);
      const file = basename(result.path);
      recordAudit('skill-export', { name: params.name, harness, format, warnings: result.warnings });
      res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[format],
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="${file}"`,
        // Warnings travel with the file so the UI can say what a recipient should know.
        'X-Export-Warnings': encodeURIComponent(JSON.stringify(result.warnings)),
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
}
