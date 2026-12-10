import type { Register } from 'claude-code'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'fixture', description: 'A fixture command' })
    await $.tool.register({
      name: 'report_step',
      description: 'Report a step',
      inputSchema: { type: 'object' },
    })
    return next(e)
  })
  on("tool.call", async ($, e, next) => next(e))
  on('command.run', { command: 'fixture' }, async () => ({ text: 'ok' }))
}
