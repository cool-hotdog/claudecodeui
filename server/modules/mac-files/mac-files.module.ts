import { createMacFilesRouter } from '@/modules/mac-files/mac-files.routes.js';
import { createDisabledMacFilesService, createMacFilesService } from '@/modules/mac-files/mac-files.service.js';
import { createMacMcpClient } from '@/modules/mac-files/mac-mcp-client.js';
import { createMacPathPolicy } from '@/modules/mac-files/mac-path-policy.js';
import type { MacFilesServices } from '@/shared/types.js';

const logger = {
  error: (message: string, error?: unknown) => console.error(message, error),
};

function readRootsFromEnvironment(): string[] {
  return (process.env.MAC_FILES_ROOTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function buildServices(): MacFilesServices {
  const url = process.env.MAC_MCP_URL?.trim();
  const key = process.env.MAC_MCP_KEY?.trim();
  const roots = readRootsFromEnvironment();
  if (!url || !key || roots.length === 0) {
    return createDisabledMacFilesService();
  }

  try {
    const services = createMacFilesService({
      // The key is accepted either as a bare token or as a full "Bearer ..." header value.
      client: createMacMcpClient({ url, apiKey: /^bearer\s/i.test(key) ? key : `Bearer ${key}` }),
      policy: createMacPathPolicy(roots),
      logger,
    });
    // Warm the directory index so the first `@` search is fast; failures are non-fatal.
    services.refreshIndex().catch((error) => logger.error('Initial Mac index build failed', error));
    return services;
  } catch (error) {
    logger.error('Mac Files is misconfigured and was disabled', error);
    return createDisabledMacFilesService();
  }
}

/**
 * Mac Files router used by the server entrypoint to mount the authenticated
 * Mac browsing, search, preview and edit API under `/api/mac-files`.
 *
 * Configuration (all required to enable the feature, otherwise every route
 * except `/status` answers 503 `MAC_DISABLED` and behavior matches upstream):
 * `MAC_MCP_URL`, `MAC_MCP_KEY` and `MAC_FILES_ROOTS` (comma-separated absolute
 * Mac directories). The key never leaves the server process.
 */
export const macFilesRoutes = createMacFilesRouter(buildServices(), logger);
