export type FixtureCount = number

declare module 'claude-code' {
  interface PluginState {
    'fixture-mod': { count: FixtureCount }
  }
}
