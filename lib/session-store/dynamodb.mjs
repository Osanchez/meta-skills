/**
 * session-store/dynamodb.mjs — DynamoDB-backed session storage. Points at DynamoDB Local for
 * dev (docker/docker-compose.yaml's `dynamodb-local` service) and real AWS DynamoDB in
 * production by changing nothing but config: same SDK, same API calls, only the endpoint and
 * credentials differ. That's the whole point of choosing DynamoDB Local over a stand-in like
 * SQLite — there is no rewrite later, only a config change.
 *
 * Table shape: partition key `sessionId` (String), on-demand (pay-per-request) billing so an
 * idle table costs nothing. `listSessions()` does a full Scan — the pipeline's own clustering
 * code already loads everything into memory and filters in JS (see cluster.mjs), so a Scan
 * matches the actual access pattern; this is not a general-purpose query layer.
 */

import {
  DynamoDBClient, CreateTableCommand, DescribeTableCommand, ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, PutCommand, GetCommand, ScanCommand, DeleteCommand,
} from '@aws-sdk/lib-dynamodb';

let cachedClient = null;
let cachedConfigKey = null;

function configKey(cfg) {
  return `${cfg.endpoint}::${cfg.region}::${cfg.tableName}`;
}

function getDocClient(cfg) {
  const key = configKey(cfg);
  if (cachedClient && cachedConfigKey === key) return cachedClient;

  const client = new DynamoDBClient({
    region: cfg.region || 'local',
    endpoint: cfg.endpoint || undefined,
    // DynamoDB Local doesn't validate credentials, but the SDK still requires SOMETHING to be
    // present before it will sign a request — this is not a real AWS credential.
    ...(cfg.endpoint ? { credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
  });
  cachedClient = DynamoDBDocumentClient.from(client);
  cachedConfigKey = key;
  return cachedClient;
}

/** Exported for tests to force a fresh client against a different endpoint. */
export function resetClientCache() {
  cachedClient = null;
  cachedConfigKey = null;
}

export async function saveSession(record, cfg) {
  const doc = getDocClient(cfg);
  await doc.send(new PutCommand({ TableName: cfg.tableName, Item: record }));
}

export async function getSession(sessionId, cfg) {
  const doc = getDocClient(cfg);
  const result = await doc.send(new GetCommand({ TableName: cfg.tableName, Key: { sessionId } }));
  return result.Item ?? null;
}

export async function listSessions({ limit } = {}, cfg) {
  const doc = getDocClient(cfg);
  const items = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const result = await doc.send(new ScanCommand({ TableName: cfg.tableName, ExclusiveStartKey }));
    items.push(...(result.Items || []));
    ExclusiveStartKey = result.LastEvaluatedKey;
  } while (ExclusiveStartKey && (!limit || items.length < limit));
  return limit ? items.slice(0, limit) : items;
}

export async function deleteSession(sessionId, cfg) {
  const doc = getDocClient(cfg);
  await doc.send(new DeleteCommand({ TableName: cfg.tableName, Key: { sessionId } }));
}

export async function isFinalized(sessionId, cfg) {
  return (await getSession(sessionId, cfg)) !== null;
}

/** Idempotent: creates the table if it doesn't exist yet, no-ops if it does. Called explicitly
 *  (`ms:db:setup`), not on every request — table creation is a one-time provisioning step, not
 *  something to retry on every save. */
export async function ensureReady(cfg) {
  const client = new DynamoDBClient({
    region: cfg.region || 'local',
    endpoint: cfg.endpoint || undefined,
    ...(cfg.endpoint ? { credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
  });

  try {
    await client.send(new DescribeTableCommand({ TableName: cfg.tableName }));
    return { created: false };
  } catch (err) {
    if (!(err instanceof ResourceNotFoundException)) throw err;
  }

  await client.send(new CreateTableCommand({
    TableName: cfg.tableName,
    AttributeDefinitions: [{ AttributeName: 'sessionId', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'sessionId', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
  }));
  return { created: true };
}
