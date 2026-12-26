// Host entry for 端口管家 (Port Master). One controller/store/scanner per apply;
// every registration is owned by this plugin's effect scope, so unloading the
// row removes the HTTP route, prompt and both read-only tools, then disposes
// the controller (which cleans up only processes Port Master itself started).

import os from 'node:os';

import { normalizeConfig } from './src/config.js';
import { createController } from './src/controller.js';
import { createWebRoute } from './src/http.js';
import { createRecipeStore } from './src/recipe-store.js';
import {
  readProfileContext,
  resolveRecipeStorePath,
  runtimeProtectionForContext,
} from './src/runtime.js';
import { createMacScanner } from './src/scanner/macos.js';
import { createToolDefinitions, PROMPT_SECTION } from './src/tools.js';

export const name = 'dsh-port-master';
export const inject = ['tools', 'webServer', 'systemPrompt'];

function warnConfig(ctx, warnings) {
  for (const warning of warnings) {
    const line = `[port-master] ${warning.field}: ${warning.message}`;
    try {
      if (ctx?.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(line);
      } else if (
        typeof console !== 'undefined' &&
        typeof console.warn === 'function'
      ) {
        console.warn(line);
      }
    } catch {
      // A logger failure must never stop the Host row from loading.
    }
  }
}

export function apply(ctx, rawConfig = {}) {
  const { config, warnings } = normalizeConfig(rawConfig);
  warnConfig(ctx, warnings);

  let homedir = '';
  try {
    homedir = os.homedir();
  } catch {
    homedir = '';
  }

  const profileContext = readProfileContext(ctx);
  const runtime = runtimeProtectionForContext(ctx, {
    env: process.env,
    homedir,
    execPath: process.execPath,
    pid: process.pid,
    profileContext,
  });
  const filePath = resolveRecipeStorePath({
    env: process.env,
    homedir,
    dataDir: config.dataDir,
    recipesPath: config.recipesPath,
    profileContext,
  });
  const store = createRecipeStore({
    filePath,
    maxEntries: config.recentLimit,
  });
  const scanner = createMacScanner();
  const controller = createController({
    scanner,
    store,
    config,
    runtime,
    logger:
      ctx?.logger && typeof ctx.logger.warn === 'function'
        ? ctx.logger
        : console,
  });

  // Registered first so a later teardown removes the public entry points
  // before the controller that owns any managed children is disposed.
  ctx.effect(() => () => controller.dispose(), 'port-master-dispose');

  for (const tool of createToolDefinitions(controller)) {
    ctx.effect(
      () => ctx.tools.register(tool),
      `port-master: tool ${tool.name}`,
    );
  }

  ctx.effect(
    () => ctx.systemPrompt.section(PROMPT_SECTION),
    'port-master: system prompt section',
  );

  ctx.effect(
    () => ctx.webServer.register(createWebRoute(controller)),
    'port-master: HTTP API',
  );
}
