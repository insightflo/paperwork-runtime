/**
 * [purpose] P0-38: `PATCH /companies/:companyId/tools/:toolId` must fail closed with 422 when the
 *   request body echoes a masked GET payload ("***REDACTED***") in `adapterConfig`, so a stale
 *   placeholder can never overwrite the stored secret. Valid PATCHes stay untouched.
 */
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companies, toolDefinitions } from '@paperclipai/db';
import { eq } from 'drizzle-orm';
import { errorHandler } from '../middleware/index.js';
import { toolDefinitionRoutes } from '../routes/tool-definitions.js';
import { toolService } from '../services/tools/registry.js';
import { REDACTED_EVENT_VALUE } from '../redaction.js';
import { progressDatabase } from './helpers/tool-progress.js';

const storedConfig = {
  command: 'pnpm qa',
  auth: { type: 'header', headerName: 'Authorization', secretId: 'fixture-secret', version: 'latest' },
};
// P0-38: depth cap regressed the advertised fail-closed guarantee — walk arbitrary depth instead.
const deepDepth = 40;
function deepNest(depth: number, leaf: unknown): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf };
  for (let level = 1; level < depth; level += 1) node = level % 2 === 0 ? { branch: [node] } : { nested: node };
  return node;
}
const rejectedPayloads: [string, unknown][] = [
  ['auth replaced by the sentinel string', { auth: REDACTED_EVENT_VALUE }],
  ['sentinel nested in an object', { command: 'pnpm qa', nested: { deeper: { token: REDACTED_EVENT_VALUE } } }],
  ['sentinel inside an array', { args: ['ok', [REDACTED_EVENT_VALUE]] }],
  ['sentinel embedded in a longer string', { note: `prefix ${REDACTED_EVENT_VALUE} suffix` }],
];

let fixture: Awaited<ReturnType<typeof progressDatabase>>, companyId: string;
function app() {
  const server = express(); server.use(express.json());
  server.use((req, _res, next) => {
    req.actor = { type: 'board', userId: 'test-board', companyIds: [companyId], source: 'authenticated', isInstanceAdmin: true };
    next();
  });
  server.use('/api', toolDefinitionRoutes(fixture.db)); server.use(errorHandler); return server;
}
const patch = (toolId: string) => request(app()).patch(`/api/companies/${companyId}/tools/${toolId}`);
const storedRow = async (toolId: string) =>
  (await fixture.reader.select().from(toolDefinitions).where(eq(toolDefinitions.id, toolId)))[0];
async function createTool(name: string) {
  const tool = await toolService.createDefinition(fixture.db, {
    companyId, name: `${name}-${randomUUID()}`, adapterType: 'builtin', adapterConfig: storedConfig,
  });
  return tool.id;
}

beforeAll(async () => {
  fixture = await progressDatabase();
  [companyId] = (await fixture.db.insert(companies).values({ name: 'Redacted guard', issuePrefix: randomUUID() }).returning()).map(c => c.id);
}, 60_000);
afterAll(async () => { await fixture?.cleanup(); });

describe('tool definition PATCH rejects redacted placeholder literals', () => {
  it.each(rejectedPayloads)('rejects %s with 422 and keeps the stored secret', async (_label, adapterConfig) => {
    const toolId = await createTool('redacted');
    const before = await storedRow(toolId);

    const response = await patch(toolId).send({ adapterConfig });

    expect(response.status).toBe(422);
    expect(response.body.details).toEqual({ code: 'redacted_placeholder_not_allowed' });
    expect(response.body.error).toContain('must not contain redacted placeholder literals');
    const after = await storedRow(toolId);
    expect(after.adapterConfig).toEqual(storedConfig);
    expect(after.adapterConfig).toEqual(before.adapterConfig);
  });

  it('rejects the sentinel nested beyond 35 levels and keeps the stored secret untouched', async () => {
    const toolId = await createTool('redacted-deep');
    const before = await storedRow(toolId);

    const response = await patch(toolId).send({ adapterConfig: deepNest(deepDepth, REDACTED_EVENT_VALUE) });

    expect(response.status).toBe(422);
    expect(response.body.details).toEqual({ code: 'redacted_placeholder_not_allowed' });
    expect((await storedRow(toolId)).adapterConfig).toEqual(before.adapterConfig);
    expect((await storedRow(toolId)).adapterConfig).toEqual(storedConfig);
  });

  it('accepts a clean adapterConfig nested beyond 35 levels', async () => {
    const toolId = await createTool('deep-clean');
    const adapterConfig = { command: 'pnpm qa --deep', deep: deepNest(deepDepth, 'plain-value') };

    const response = await patch(toolId).send({ adapterConfig });

    expect(response.status).toBe(200);
    expect((await storedRow(toolId)).adapterConfig).toEqual(adapterConfig);
  });

  it('accepts a valid adapterConfig without the sentinel', async () => {
    const toolId = await createTool('valid');
    const adapterConfig = {
      command: 'pnpm qa --fast',
      auth: { type: 'header', headerName: 'Authorization', secretId: 'rotated-secret', version: 'latest' },
    };

    const response = await patch(toolId).send({ adapterConfig });

    expect(response.status).toBe(200);
    expect(response.body.adapterConfig).toMatchObject({ command: 'pnpm qa --fast' });
    expect((await storedRow(toolId)).adapterConfig).toEqual(adapterConfig);
  });

  it('accepts a partial PATCH that omits adapterConfig entirely', async () => {
    const toolId = await createTool('partial');

    const response = await patch(toolId).send({ description: 'no adapterConfig here' });

    expect(response.status).toBe(200);
    expect(response.body.description).toBe('no adapterConfig here');
    expect((await storedRow(toolId)).adapterConfig).toEqual(storedConfig);
  });
});
