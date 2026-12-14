export type SyncEngine = 'legacy' | 'replication';

export function syncEngine(env: NodeJS.ProcessEnv = process.env): SyncEngine {
  return env.DB_SYNC_ENGINE === 'replication' ? 'replication' : 'legacy';
}
