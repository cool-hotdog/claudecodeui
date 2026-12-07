import express from 'express';
import type { Request, RequestHandler, Response } from 'express';

import type { MacFilesServices } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type MacFilesLogger = {
  error(message: string, error?: unknown): void;
};

const DEFAULT_SEARCH_LIMIT = 30;
const MAXIMUM_SEARCH_LIMIT = 100;

function readBody(request: Request): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null
    ? request.body as Record<string, unknown>
    : {};
}

function readQueryString(request: Request, name: string): string | null {
  const value = request.query[name];
  return typeof value === 'string' ? value : null;
}

function readRequiredQueryString(request: Request, name: string): string {
  const value = readQueryString(request, name);
  if (!value) {
    throw new AppError(`${name} is required`, { code: 'MAC_REQUEST_INVALID', statusCode: 400 });
  }
  return value;
}

function readQueryNumber(request: Request, name: string): number {
  const value = Number(readQueryString(request, name));
  if (!Number.isFinite(value) || value < 0) {
    throw new AppError(`${name} must be a non-negative number`, { code: 'MAC_REQUEST_INVALID', statusCode: 400 });
  }
  return value;
}

// Aborts in-flight Mac calls (for example a superseded `@` search) when the browser disconnects.
function createRequestSignal(request: Request, response: Response): AbortSignal {
  const controller = new AbortController();
  response.on('close', () => {
    if (!response.writableEnded) {
      controller.abort();
    }
  });
  request.on('aborted', () => controller.abort());
  return controller.signal;
}

function createRouteHandler(
  operation: (request: Request, response: Response, signal: AbortSignal) => void | Promise<void>,
  logger: MacFilesLogger,
): RequestHandler {
  return async (request, response) => {
    const signal = createRequestSignal(request, response);
    try {
      await operation(request, response, signal);
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      if (error instanceof AppError) {
        response.status(error.statusCode).json({ error: error.message, code: error.code });
        return;
      }
      logger.error('Mac Files API error', error);
      response.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    }
  };
}

/**
 * Builds the Mac Files HTTP router for the server entrypoint and route tests.
 * Paths are relative to the `/api/mac-files` mount point. Routes only parse and
 * validate transport input; every path rule, symlink check and Mac call lives in
 * the service.
 */
export function createMacFilesRouter(services: MacFilesServices, logger: MacFilesLogger): express.Router {
  const router = express.Router();

  router.get('/status', createRouteHandler(async (_request, response) => {
    response.json(await services.getStatus());
  }, logger));

  router.get('/list', createRouteHandler(async (request, response, signal) => {
    response.json(await services.listDirectory(readQueryString(request, 'path') || null, signal));
  }, logger));

  router.get('/file', createRouteHandler(async (request, response, signal) => {
    response.json(await services.readTextFile(readRequiredQueryString(request, 'path'), signal));
  }, logger));

  router.get('/content', createRouteHandler(async (request, response, signal) => {
    const file = await services.readBinaryFile(readRequiredQueryString(request, 'path'), signal);
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, max-age=60');
    response.send(file.data);
  }, logger));

  router.put('/file', createRouteHandler(async (request, response) => {
    const body = readBody(request);
    if (typeof body.path !== 'string' || typeof body.content !== 'string' || typeof body.expectedModified !== 'string') {
      throw new AppError('path, content and expectedModified are required', { code: 'MAC_REQUEST_INVALID', statusCode: 400 });
    }
    response.json(await services.saveTextFile(body.path, body.content, body.expectedModified));
  }, logger));

  router.get('/search', createRouteHandler(async (request, response, signal) => {
    const requestedLimit = readQueryString(request, 'limit') === null ? DEFAULT_SEARCH_LIMIT : readQueryNumber(request, 'limit');
    const limit = Math.min(Math.max(Math.floor(requestedLimit), 1), MAXIMUM_SEARCH_LIMIT);
    response.json(await services.search(readQueryString(request, 'q') ?? '', limit, signal));
  }, logger));

  router.get('/resolve-drop', createRouteHandler(async (request, response, signal) => {
    response.json({
      matches: await services.resolveDroppedFile({
        name: readRequiredQueryString(request, 'name'),
        size: readQueryNumber(request, 'size'),
        lastModified: readQueryNumber(request, 'lastModified'),
      }, signal),
    });
  }, logger));

  router.post('/index/refresh', createRouteHandler(async (_request, response) => {
    response.json(await services.refreshIndex());
  }, logger));

  return router;
}
