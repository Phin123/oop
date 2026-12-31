import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, jsonSchemaTransformObject, serializerCompiler,
  validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, type AuthUser, issueCaptureToken, type TokenVerifier } from './auth.ts';
import { addContent, createCapture } from './captures.ts';
import { enqueue } from './content/jobs.ts';
import { type Db, elevate, logActivity, many, one } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import { type FileStore, MAX_FILE_BYTES, receiveFile, type ReceivedFile } from './files.ts';
import * as items from './items.ts';
import { setReminder, snooze, turnOffReminder } from './reminders/service.ts';
import * as S from './schemas.ts';

declare module 'fastify' {
  interface FastifyRequest { user: AuthUser }
  interface FastifyContextConfig { captureToken?: boolean }
}

export interface AppDeps {
  db: Db;
  files: FileStore;
  verifyToken: TokenVerifier;
  logger?: FastifyServerOptions['logger'];
  trustProxyHops?: number;
  /** Requests per minute. */
  limits?: { perAddress: number; perUser: number };
  now?: () => Date;
}

const Id = z.object({ id: z.uuid() });
const Empty = z.null().describe('No content');
const uploadBody = (details: z.ZodType) => {
  const { $schema: _, ...schema } = z.toJSONSchema(details, { io: 'input' });
  return {
    required: true,
    description: 'JSON for links and text. For a file, multipart/form-data with the part `details` (the same JSON) first, then `file` (up to 25 MB).',
    content: {
      'application/json': { schema },
      'multipart/form-data': { schema: { type: 'object', required: ['details', 'file'],
        properties: { details: schema, file: { type: 'string', format: 'binary' } } } },
    },
  };
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { db, files } = deps;
  const now = deps.now ?? (() => new Date());
  const limits = deps.limits ?? { perAddress: 600, perUser: 120 };
  const app = Fastify({
    logger: deps.logger ?? false, bodyLimit: 1024 * 1024,
    trustProxy: deps.trustProxyHops ? (_address: string, hop: number) => hop <= deps.trustProxyHops! : false,
    // The default request log includes the URL, and a search could be private.
    logController: new LogController({ disableRequestLogging: true }),
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook('onResponse', async (req, reply) => {
    req.log.info({ method: req.method, route: req.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime), userId: req.user?.id }, 'request');
  });

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, req, reply) => {
    let known: ApiError;
    const dbCode = (error as { code?: string }).code ?? '';
    if (error instanceof ApiError) known = error;
    else if (hasZodFastifySchemaValidationErrors(error)) {
      const detail = error.validation.map((v) => `${v.instancePath.slice(1).replaceAll('/', '.') || 'request'}: ${v.message}`).join('; ');
      known = new ApiError(422, 'invalid_request', detail);
    } else if (error.statusCode === 413) known = new ApiError(413, 'too_large', 'That is too large to send.');
    else if (error.statusCode && error.statusCode < 500) known = new ApiError(error.statusCode, 'invalid_request', 'The request could not be read.');
    else if (/^(ECONN|ENOTFOUND|ETIMEDOUT|57P0|53|08)/.test(dbCode)) known = new ApiError(503, 'unavailable', 'Oop is temporarily unavailable.');
    else known = new ApiError(500, 'internal', 'Something went wrong on our side.');
    // Name and code only: database messages can quote the user's data.
    if (known.status >= 500) req.log.error({ name: error.name, code: error.code, stack: error.stack?.split('\n').slice(1, 6) }, 'request failed');
    if (known.status === 429 && !reply.hasHeader('retry-after')) reply.header('retry-after', '60');
    return reply.status(known.status).send({ error: { code: known.code, message: known.message, request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'No such address.', request_id: req.id } }));

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Oop API', version: '1.0.0', description: 'Capture, understand, remind.\n\nErrors are always `{ "error": { "code", "message", "request_id" } }`. Rate limits return 429 with `Retry-After`.' },
      components: { securitySchemes: {
        session: { type: 'http', scheme: 'bearer', description: 'Supabase access token' },
        captureToken: { type: 'http', scheme: 'bearer', description: 'Capture-only token for the Share Extension' },
      } },
      security: [{ session: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: (input) => {
      const doc = jsonSchemaTransformObject(input) as {
        paths?: Record<string, Record<string, Record<string, unknown>>>; components?: { schemas?: Record<string, unknown> };
      };
      const paths = doc.paths ?? {};
      if (paths['/api/v1/captures']?.post) {
        paths['/api/v1/captures'].post.requestBody = uploadBody(S.CaptureDetails);
        paths['/api/v1/captures'].post.security = [{ session: [] }, { captureToken: [] }];
      }
      if (paths['/api/v1/items/{id}/contents']?.post) paths['/api/v1/items/{id}/contents'].post.requestBody = uploadBody(S.ContentDetails);
      // Every shape is generated in a request and a response version. Keep the ones in use.
      const all = doc.components?.schemas ?? {};
      const used = new Set<string>();
      const visit = (node: unknown) => {
        for (const [, name] of JSON.stringify(node).matchAll(/#\/components\/schemas\/([\w.-]+)/g)) {
          if (!used.has(name!)) { used.add(name!); visit(all[name!] ?? null); }
        }
      };
      visit(paths);
      for (const name of Object.keys(all)) if (!used.has(name)) delete all[name];
      return doc as ReturnType<typeof jsonSchemaTransformObject>;
    },
  });
  await app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 1, fieldSize: 1024 * 1024 } });
  // Checked explicitly rather than by the plugin's hooks, which run only one limit per request
  // and only after sign-in, leaving token guessing unlimited.
  await app.register(rateLimit, { global: false });
  const limiter = (max: number, keyGenerator: (req: FastifyRequest) => string) => {
    const check = app.createRateLimit({ max, timeWindow: '1 minute', keyGenerator });
    return async (req: FastifyRequest, reply: FastifyReply) => {
      const result = await check(req);
      if (result.isAllowed || !result.isExceeded) return;
      reply.header('retry-after', result.ttlInSeconds);
      throw new ApiError(429, 'too_many_requests', 'Too many requests. Please wait a moment.');
    };
  };

  app.get('/healthz', { schema: { hide: true } }, async () => {
    await db.pool.query('select 1');
    return { ok: true };
  });

  await app.register(async (scope) => {
    const api = scope.withTypeProvider<ZodTypeProvider>();
    api.addHook('onRequest', limiter(limits.perAddress, (req) => `address:${req.ip}`));
    api.addHook('onRequest', async (req) => {
      req.user = await authenticate(db, deps.verifyToken, req.headers.authorization);
      if (req.user.via === 'capture' && !req.routeOptions.config.captureToken) {
        throw new ApiError(403, 'capture_only', 'This token can only save items.');
      }
    });
    api.addHook('onRequest', limiter(limits.perUser, (req) => `user:${req.user.id}`));

    const uid = (req: FastifyRequest) => req.user.id;
    const errors = { '4xx': S.ErrorBody };

    // ------------------------------------------------------------ capture
    api.post('/captures', {
      config: { captureToken: true },
      schema: { tags: ['Capture'], summary: 'Save something',
        description: 'Safe to repeat with the same client_capture_id: returns 200 and the existing item. The response means the original is stored.',
        response: { 200: S.CaptureResult, 201: S.CaptureResult, ...errors } },
    }, async (req, reply) => {
      const { details, file } = await readUpload(req, S.CaptureDetails);
      try {
        const result = await createCapture({ db, files }, uid(req), details, file, now());
        const item = await db.user(uid(req), (tx) => items.getItem(tx, result.itemId)).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) throw new ApiError(410, 'item_deleted', 'This was saved earlier and has since been deleted.');
          throw error;
        });
        return reply.status(result.created ? 201 : 200).send({ item, possible_duplicate_of: result.duplicateOf });
      } finally {
        await file?.discard();
      }
    });

    // ------------------------------------------------------------ items
    api.get('/items', {
      schema: { tags: ['Items'], summary: 'List and search', querystring: S.ItemQuery,
        response: { 200: z.object({ items: z.array(S.ItemSummary), next_cursor: z.string().nullable() }), ...errors } },
    }, (req) => items.listItems(db, uid(req), req.query));

    api.get('/items/:id', { schema: { tags: ['Items'], summary: 'Everything about one item', params: Id, response: { 200: S.ItemDetail, ...errors } } },
      async (req) => await db.user(uid(req), (tx) => items.itemDetail(tx, req.params.id)) as never);

    api.patch('/items/:id', {
      schema: { tags: ['Items'], summary: 'Edit, complete, archive or reopen', params: Id, body: S.ItemPatch, response: { 200: S.ItemSummary, ...errors } },
    }, (req) => db.user(uid(req), async (tx) => {
      await items.patchItem(tx, uid(req), req.params.id, req.body, now());
      return items.getItem(tx, req.params.id);
    }));

    api.delete('/items/:id', {
      schema: { tags: ['Items'], summary: 'Delete', description: 'Erased after 30 days. Until then it can be restored by setting its status to active.', params: Id, response: { 204: Empty, ...errors } },
    }, async (req, reply) => {
      await db.user(uid(req), (tx) => items.deleteItem(tx, uid(req), req.params.id));
      return reply.status(204).send(null);
    });

    api.post('/items/:id/contents', {
      schema: { tags: ['Items'], summary: 'Add a screenshot, file or text to an item', params: Id, response: { 200: S.ItemDetail, ...errors } },
    }, async (req) => {
      const { details, file } = await readUpload(req, S.ContentDetails);
      try {
        await addContent({ db, files }, uid(req), req.params.id, details, file);
      } finally {
        await file?.discard();
      }
      return await db.user(uid(req), (tx) => items.itemDetail(tx, req.params.id)) as never;
    });

    api.get('/items/:id/contents/:contentId/file', {
      schema: { tags: ['Items'], summary: 'Temporary link to an original file', params: z.object({ id: z.uuid(), contentId: z.uuid() }),
        response: { 200: z.object({ url: z.string(), expires_in_seconds: z.number() }), ...errors } },
    }, async (req) => {
      const row = await db.user(uid(req), (tx) => one<{ file_storage_path: string }>(tx, `select c.file_storage_path from public.original_contents c
        join public.saved_items i on i.id = c.saved_item_id where c.id = $1 and i.id = $2 and i.status <> 'deleted' and c.file_storage_path is not null`,
        [req.params.contentId, req.params.id]));
      if (!row) throw notFound('file');
      return { url: await files.signedUrl(row.file_storage_path, 300), expires_in_seconds: 300 };
    });

    api.post('/items/:id/process', {
      schema: { tags: ['Items'], summary: 'Try to understand the content again', params: Id, response: { 202: Empty, ...errors } },
    }, async (req, reply) => {
      await db.user(uid(req), async (tx) => {
        await items.getItem(tx, req.params.id);
        await elevate(tx);
        await tx.query(`update public.ai_contexts set processing_status = 'pending', processing_error = null where saved_item_id = $1`, [req.params.id]);
        await enqueue(tx, uid(req), req.params.id, 'understand_content');
      });
      return reply.status(202).send(null);
    });

    // ------------------------------------------------------------ intention and tasks
    api.put('/items/:id/intention', {
      schema: { tags: ['Intention and tasks'], summary: 'Set the intention', params: Id, body: z.object({ intention: S.IntentionText }), response: { 200: S.ItemSummary, ...errors } },
    }, (req) => db.user(uid(req), async (tx) => {
      await items.setIntention(tx, uid(req), req.params.id, req.body.intention);
      return items.getItem(tx, req.params.id);
    }));

    api.delete('/items/:id/intention', { schema: { tags: ['Intention and tasks'], summary: 'Remove the intention', params: Id, response: { 204: Empty, ...errors } } },
      async (req, reply) => {
        await db.user(uid(req), (tx) => items.setIntention(tx, uid(req), req.params.id, null));
        return reply.status(204).send(null);
      });

    api.get('/tasks', {
      schema: { tags: ['Intention and tasks'], summary: 'Tasks across active items', querystring: S.TaskQuery, response: { 200: z.object({ tasks: z.array(S.TaskWithItem) }), ...errors } },
    }, async (req) => {
      const { status, limit } = req.query;
      const statuses = status === 'outstanding' ? ['pending', 'in_progress'] : [status];
      // Outstanding means still to do, so only on items still in play.
      const itemStatuses = status === 'outstanding' ? ['active'] : ['active', 'completed', 'archived'];
      return { tasks: await db.user(uid(req), (tx) => many(tx, `select t.*, i.title as item_title from public.tasks t
        join public.saved_items i on i.id = t.saved_item_id
        where t.user_id = $1 and t.status::text = any($2) and i.status::text = any($3)
        order by t.due_date nulls last, i.created_at desc, t.sort_order, t.id limit $4`, [uid(req), statuses, itemStatuses, limit])) } as never;
    });

    api.post('/items/:id/tasks', {
      schema: { tags: ['Intention and tasks'], summary: 'Add a task', params: Id, body: S.TaskCreate, response: { 201: S.Task, ...errors } },
    }, async (req, reply) => {
      const b = req.body;
      const task = await db.user(uid(req), async (tx) => {
        await items.getItem(tx, req.params.id);
        const row = await one(tx, `insert into public.tasks (saved_item_id, user_id, task_title, task_description, status, due_date, sort_order)
          values ($1, $2, $3, $4, $5, $6, coalesce($7, (select coalesce(max(sort_order) + 1, 0) from public.tasks where saved_item_id = $1))) returning *`,
          [req.params.id, uid(req), b.task_title, b.task_description ?? null, b.status ?? 'pending', b.due_date ?? null, b.sort_order ?? null]);
        await elevate(tx);
        await logActivity(tx, uid(req), req.params.id, 'task_created', { origin: 'manual' });
        return row;
      });
      return reply.status(201).send(task as never);
    });

    api.patch('/tasks/:id', {
      schema: { tags: ['Intention and tasks'], summary: 'Edit or complete a task', description: 'Never changes the item itself.', params: Id, body: S.TaskPatch, response: { 200: S.Task, ...errors } },
    }, (req) => db.user(uid(req), async (tx) => {
      const before = await one<{ status: string }>(tx, `select t.status from public.tasks t join public.saved_items i on i.id = t.saved_item_id
        where t.id = $1 and i.status <> 'deleted' for update of t`, [req.params.id]);
      if (!before) throw notFound('task');
      // Column names come from the validated schema, never from the request.
      const entries = Object.entries(req.body);
      const row = await one<{ saved_item_id: string; status: string }>(tx, `update public.tasks set ${entries.map(([k], i) => `${k} = $${i + 2}`).join(', ')} where id = $1 returning *`,
        [req.params.id, ...entries.map(([, v]) => v)]);
      await elevate(tx);
      if (row!.status === 'completed' && before.status !== 'completed') await logActivity(tx, uid(req), row!.saved_item_id, 'task_completed');
      return row as never;
    }));

    api.delete('/tasks/:id', { schema: { tags: ['Intention and tasks'], summary: 'Delete a task', params: Id, response: { 204: Empty, ...errors } } },
      async (req, reply) => {
        if (!await db.user(uid(req), (tx) => one(tx, 'delete from public.tasks where id = $1 returning id', [req.params.id]))) throw notFound('task');
        return reply.status(204).send(null);
      });

    api.post('/items/:id/suggestions', {
      schema: { tags: ['Intention and tasks'], summary: 'Ask for task ideas', description: 'Needs a stated intention. Ideas appear in the item as task_suggestions and are not tasks until approved.', params: Id, response: { 202: Empty, ...errors } },
    }, async (req, reply) => {
      await db.user(uid(req), (tx) => items.requestSuggestions(tx, uid(req), req.params.id));
      return reply.status(202).send(null);
    });

    api.post('/suggestions/:id/approve', { schema: { tags: ['Intention and tasks'], summary: 'Turn an idea into a task', params: Id, response: { 201: S.Task, ...errors } } },
      async (req, reply) => reply.status(201).send(await db.user(uid(req), (tx) => items.decideSuggestion(tx, uid(req), req.params.id, true)) as never));

    api.post('/suggestions/:id/reject', { schema: { tags: ['Intention and tasks'], summary: 'Decline an idea', params: Id, response: { 204: Empty, ...errors } } },
      async (req, reply) => {
        await db.user(uid(req), (tx) => items.decideSuggestion(tx, uid(req), req.params.id, false));
        return reply.status(204).send(null);
      });

    // ------------------------------------------------------------ reminders
    api.put('/items/:id/reminder', {
      schema: { tags: ['Reminders'], summary: 'Set or change the reminder', params: Id, body: S.ReminderInput, response: { 200: S.ItemSummary, ...errors } },
    }, (req) => db.user(uid(req), async (tx) => {
      const item = await items.getItem(tx, req.params.id);
      if (item.status !== 'active') throw new ApiError(409, 'item_not_active', 'Reopen this item to set a reminder.');
      await elevate(tx);
      await setReminder(tx, uid(req), req.params.id, req.body, now());
      await logActivity(tx, uid(req), req.params.id, 'reminder_changed');
      return items.getItem(tx, req.params.id);
    }));

    api.delete('/items/:id/reminder', { schema: { tags: ['Reminders'], summary: 'Turn the reminder off', params: Id, response: { 204: Empty, ...errors } } },
      async (req, reply) => {
        await db.user(uid(req), async (tx) => {
          await items.getItem(tx, req.params.id);
          await elevate(tx);
          await turnOffReminder(tx, uid(req), req.params.id);
          await logActivity(tx, uid(req), req.params.id, 'reminder_turned_off');
        });
        return reply.status(204).send(null);
      });

    api.post('/items/:id/snooze', {
      schema: { tags: ['Reminders'], summary: 'Snooze', params: Id, body: S.SnoozeInput, response: { 200: S.ItemSummary, ...errors } },
    }, (req) => db.user(uid(req), async (tx) => {
      await items.getItem(tx, req.params.id);
      await elevate(tx);
      await snooze(tx, uid(req), req.params.id, req.body, now());
      return items.getItem(tx, req.params.id);
    }));

    api.post('/notifications/:id/interaction', {
      schema: { tags: ['Reminders'], summary: 'Report what the user did with a notification', description: 'Opening or dismissing never completes the item.', params: Id, body: S.InteractionInput, response: { 204: Empty, ...errors } },
    }, async (req, reply) => {
      await db.user(uid(req), (tx) => items.interact(tx, uid(req), req.params.id, req.body, now()));
      return reply.status(204).send(null);
    });

    // ------------------------------------------------------------ account
    const readPreferences = (userId: string) => db.user(userId, (tx) => one(tx,
      `select *, ai_processing_consent_at is not null as ai_processing_allowed, to_char(default_local_time, 'HH24:MI') as default_local_time,
         to_char(quiet_hours_start, 'HH24:MI') as quiet_hours_start, to_char(quiet_hours_end, 'HH24:MI') as quiet_hours_end
       from public.user_preferences where user_id = $1`, [userId]));
    api.get('/preferences', { schema: { tags: ['Account'], summary: 'Preferences', response: { 200: S.Preferences, ...errors } } },
      async (req) => await readPreferences(uid(req)) as never);
    api.patch('/preferences', { schema: { tags: ['Account'], summary: 'Change preferences', body: S.PreferencesPatch, response: { 200: S.Preferences, ...errors } } },
      async (req) => {
        await db.user(uid(req), (tx) => items.patchPreferences(tx, uid(req), req.body, now()));
        return await readPreferences(uid(req)) as never;
      });

    const DeviceParams = z.object({ identifier: S.DeviceIdentifier });
    api.put('/devices/:identifier', {
      schema: { tags: ['Account'], summary: 'Register this device', description: 'Call on every app start and whenever the push token or permission changes.', params: DeviceParams, body: S.DeviceInput, response: { 204: Empty, ...errors } },
    }, async (req, reply) => {
      const { platform, push_token, notification_permission_status } = req.body;
      await db.server(async (tx) => {
        // A phone that changes hands must stop receiving the previous person's reminders.
        if (push_token) await tx.query('update public.devices set push_token = null where push_token = $1 and (user_id, device_identifier) <> ($2, $3)', [push_token, uid(req), req.params.identifier]);
        await tx.query(`insert into public.devices (user_id, platform, device_identifier, push_token, notification_permission_status)
          values ($1, $2, $3, $4, $5) on conflict (user_id, device_identifier) do update set platform = excluded.platform,
            push_token = excluded.push_token, notification_permission_status = excluded.notification_permission_status, last_active_at = now()`,
          [uid(req), platform, req.params.identifier, push_token, notification_permission_status]);
      });
      return reply.status(204).send(null);
    });
    api.delete('/devices/:identifier', { schema: { tags: ['Account'], summary: 'Remove this device (sign-out)', params: DeviceParams, response: { 204: Empty, ...errors } } },
      async (req, reply) => {
        await db.server((tx) => tx.query('delete from public.devices where user_id = $1 and device_identifier = $2', [uid(req), req.params.identifier]));
        return reply.status(204).send(null);
      });
    api.post('/devices/:identifier/capture-token', {
      schema: { tags: ['Account'], summary: 'Issue the Share Extension token', description: 'Replaces any earlier token for this device. Shown once.', params: DeviceParams, response: { 201: z.object({ capture_token: z.string() }), ...errors } },
    }, async (req, reply) => {
      const token = await issueCaptureToken(db, uid(req), req.params.identifier);
      if (!token) throw notFound('device');
      return reply.status(201).send({ capture_token: token });
    });

    api.delete('/account', {
      schema: { tags: ['Account'], summary: 'Delete the account and everything in it', description: 'Access ends at once. Erasing normally finishes within minutes and cannot be undone.', response: { 202: Empty, ...errors } },
    }, async (req, reply) => {
      await db.server(async (tx) => {
        await tx.query(`update public.profiles set account_status = 'pending_deletion' where id = $1`, [uid(req)]);
        await tx.query('delete from public.devices where user_id = $1', [uid(req)]);
      });
      return reply.status(202).send(null);
    });
  }, { prefix: '/api/v1' });

  return app;
}

async function readUpload<T extends z.ZodType>(req: FastifyRequest, schema: T): Promise<{ details: z.output<T>; file: ReceivedFile | null }> {
  const parse = (value: unknown) => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    throw new ApiError(422, 'invalid_request', result.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; '));
  };
  if (!req.isMultipart()) return { details: parse(req.body), file: null };

  let details: { value: z.output<T> } | undefined;
  let file: ReceivedFile | null = null;
  try {
    for await (const part of req.parts()) {
      if (part.type === 'field' && part.fieldname === 'details') {
        let json: unknown;
        try { json = typeof part.value === 'string' ? JSON.parse(part.value) : part.value; } catch { json = undefined; }
        details = { value: parse(json) };
      } else if (part.type === 'file' && part.fieldname === 'file') {
        // Checking the details first avoids receiving 25 MB for a request that will be refused.
        if (!details) throw new ApiError(422, 'invalid_request', 'Send the "details" part before the file.');
        file = await receiveFile(part.file);
      } else throw new ApiError(422, 'invalid_request', `Unexpected part "${part.fieldname}".`);
    }
    if (!details) throw new ApiError(422, 'invalid_request', 'The "details" part is missing.');
    return { details: details.value, file };
  } catch (error) {
    await file?.discard();
    throw error;
  }
}
