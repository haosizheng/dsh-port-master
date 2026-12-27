// The two model-facing, read-only tools and the short system prompt section.
// There are intentionally no stop/start/restart tools: those actions exist
// only as explicit user actions through the Host HTTP route and the page.
//
// The returned values are projections, not controller objects: target ids,
// PIDs, argv, working directories, redacted commands, raw warnings and log
// tails never reach the model.

export const SCAN_TOOL_NAME = 'port_master_scan';
export const CHECK_PORT_TOOL_NAME = 'port_master_check_port';

const SCAN_DESCRIPTION =
  'Read-only. List local development services Port Master can see on this Mac, with project, URL, ports, approximate memory, start time, framework, source, and recently closed entries, restartable or not. Never stops, starts, or signals a service.';

const CHECK_DESCRIPTION =
  'Read-only. Check whether a local TCP port is free or in use, identify the occupying project when Port Master can classify it, and suggest a next step. Never stops or starts a service.';

const PROMPT_TEXT = [
  'Before starting a local web or dev server, call port_master_check_port with the intended port. If the port is in use, tell the user which project and port are in conflict and let the user decide in 端口管家 (Port Master) whether to stop or restart that service or choose another port. Never silently switch to a different port.',
  '启动本地网页或开发服务前，先用 port_master_check_port 查询目标端口；如果端口已被占用，告诉用户占用的项目和端口，由用户在「端口管家」中决定结束、重新启动或改用其他端口，不要无提示地继续换端口。',
].join('\n');

export const PROMPT_SECTION = {
  name: 'port-master',
  order: 900,
  text: PROMPT_TEXT,
};

// DSH's enforced JSON Schema subset (all tool inputs/outputs use it) has no
// minimum/maximum keywords. The integer range is on the parameter description
// and is enforced in execute() before controller.checkPort() is called.
const SCAN_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const CHECK_PORT_PARAMETERS = {
  type: 'object',
  properties: {
    port: {
      type: 'integer',
      description: 'TCP port to check; integer from 1 through 65535.',
    },
  },
  required: ['port'],
  additionalProperties: false,
};

function nullableNumberSchema() {
  return { oneOf: [{ type: 'number' }, { type: 'null' }] };
}

function nullableStringSchema() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] };
}

const SCAN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['scannedAt', 'services', 'recent', 'starting'],
  properties: {
    scannedAt: nullableNumberSchema(),
    services: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'projectName',
          'url',
          'ports',
          'memoryMb',
          'startedAt',
          'framework',
          'source',
        ],
        properties: {
          projectName: { type: 'string' },
          url: { type: 'string' },
          ports: { type: 'array', items: { type: 'integer' } },
          memoryMb: { type: 'integer' },
          startedAt: nullableNumberSchema(),
          framework: nullableStringSchema(),
          source: { type: 'string', enum: ['managed', 'external'] },
        },
      },
    },
    recent: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['projectName', 'url', 'port', 'canRestart', 'reason'],
        properties: {
          projectName: { type: 'string' },
          url: { type: 'string' },
          port: { type: 'integer' },
          canRestart: { type: 'boolean' },
          reason: nullableStringSchema(),
        },
      },
    },
    starting: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['projectName', 'startedAt'],
        properties: {
          projectName: { type: 'string' },
          startedAt: nullableNumberSchema(),
        },
      },
    },
  },
};

const CHECK_PORT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['port', 'inUse', 'kind', 'next'],
  properties: {
    port: { type: 'integer' },
    inUse: { type: 'boolean' },
    kind: {
      type: 'string',
      enum: ['free', 'candidate', 'protected', 'other'],
    },
    service: {
      type: 'object',
      additionalProperties: false,
      required: ['projectName', 'url', 'actionable'],
      properties: {
        projectName: { type: 'string' },
        url: { type: 'string' },
        actionable: { type: 'boolean' },
      },
    },
    reason: { type: 'string' },
    next: { type: 'string' },
  },
};

const SAFE_CONTROLLER_MESSAGES = new Map([
  [
    'SCAN_UNSUPPORTED_PLATFORM',
    'Port Master is unavailable: it supports macOS (darwin) only.',
  ],
  ['SCAN_LSOF_FAILED', 'Port Master could not list local TCP listeners.'],
  ['SCAN_PS_FAILED', 'Port Master could not read the local process table.'],
  [
    'SCAN_CWD_FAILED',
    'Port Master could not read process working directories.',
  ],
  ['scan-failed', 'Port Master could not scan local services.'],
]);

const KINDS = new Set(['free', 'candidate', 'protected', 'other']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeControllerError(error, fallbackMessage) {
  const code =
    error && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : null;
  const safe = code === null ? undefined : SAFE_CONTROLLER_MESSAGES.get(code);
  const wrapped = new Error(safe ?? fallbackMessage);
  if (safe !== undefined) wrapped.code = code;
  return wrapped;
}

function normalizePorts(value) {
  const result = [];
  const seen = new Set();
  for (const entry of Array.isArray(value) ? value : []) {
    if (!isValidPort(entry) || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function modelService(raw) {
  if (!isPlainObject(raw)) return null;
  const memoryMb =
    typeof raw.memoryMb === 'number' && Number.isFinite(raw.memoryMb)
      ? Math.max(0, Math.round(raw.memoryMb))
      : 0;
  return {
    projectName: typeof raw.projectName === 'string' ? raw.projectName : '',
    url: typeof raw.url === 'string' ? raw.url : '',
    ports: normalizePorts(raw.ports),
    memoryMb,
    startedAt: finiteOrNull(raw.startedAt),
    framework: stringOrNull(raw.framework),
    source: raw.source === 'managed' ? 'managed' : 'external',
  };
}

function modelRecent(raw) {
  if (!isPlainObject(raw) || !isValidPort(raw.port)) return null;
  return {
    projectName: typeof raw.projectName === 'string' ? raw.projectName : '',
    url: typeof raw.url === 'string' ? raw.url : '',
    port: raw.port,
    canRestart: raw.canRestart === true,
    reason: stringOrNull(raw.reason),
  };
}

function modelStarting(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    projectName: typeof raw.projectName === 'string' ? raw.projectName : '',
    startedAt: finiteOrNull(raw.startedAt),
  };
}

function projectArray(value, mapper) {
  const result = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const mapped = mapper(entry);
    if (mapped !== null) result.push(mapped);
  }
  return result;
}

function modelSnapshot(snapshot) {
  if (
    !isPlainObject(snapshot) ||
    !Array.isArray(snapshot.services)
  ) {
    throw new Error('Port Master returned an unreadable scan result.');
  }
  return {
    scannedAt: finiteOrNull(snapshot.scannedAt),
    services: projectArray(snapshot.services, modelService),
    recent: projectArray(snapshot.recent, modelRecent),
    starting: projectArray(snapshot.starting, modelStarting),
  };
}

function assertNoScanArguments(args) {
  if (!isPlainObject(args) || Object.keys(args).length !== 0) {
    throw new Error('port_master_scan takes no arguments.');
  }
}

function readCheckPortArgument(args) {
  if (!isPlainObject(args)) {
    throw new Error(
      'port_master_check_port accepts only the "port" field, an integer between 1 and 65535.',
    );
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'port') {
    throw new Error(
      'port_master_check_port accepts only the "port" field, an integer between 1 and 65535.',
    );
  }
  const { port } = args;
  if (!isValidPort(port)) {
    throw new Error('port must be an integer between 1 and 65535.');
  }
  return port;
}

function nextStepFor(result) {
  const port = result.port;
  switch (result.kind) {
    case 'free':
      return `Port ${port} is free. You can start the local server on this port.`;
    case 'candidate': {
      const namedProject =
        isPlainObject(result.service) &&
        typeof result.service.projectName === 'string' &&
        result.service.projectName.trim().length > 0
          ? result.service.projectName.trim()
          : 'a local project';
      const located =
        isPlainObject(result.service) &&
        typeof result.service.url === 'string' &&
        result.service.url.trim().length > 0
          ? ` (${result.service.url.trim()})`
          : '';
      return `Port ${port} is in use by ${namedProject}${located}. Tell the user which project and port are in conflict, and let the user decide in 端口管家 (Port Master) whether to stop or restart that service or choose another port. Do not stop it yourself, and do not silently switch to another port.`;
    }
    case 'protected':
      return `Port ${port} is in use by a protected local process. Tell the user about the conflict and let the user decide; do not try to stop it and do not silently switch to another port.`;
    case 'other':
      return `Port ${port} is in use by another local process. Tell the user about the conflict and let the user decide before choosing another port. Do not try to stop it.`;
    default:
      return `Port ${port} is in an unknown state. Tell the user about the conflict and let the user decide before choosing another port.`;
  }
}

function modelPortCheck(raw, requestedPort) {
  const source = isPlainObject(raw) ? raw : {};
  const kind = KINDS.has(source.kind)
    ? source.kind
    : source.inUse === true
      ? 'other'
      : 'free';
  const result = {
    port: isValidPort(source.port) ? source.port : requestedPort,
    inUse: source.inUse === true,
    kind,
  };
  if (isPlainObject(source.service)) {
    result.service = {
      projectName:
        typeof source.service.projectName === 'string'
          ? source.service.projectName
          : '',
      url: typeof source.service.url === 'string' ? source.service.url : '',
      actionable: source.service.actionable === true,
    };
  }
  if (typeof source.reason === 'string' && source.reason.length > 0) {
    result.reason = source.reason;
  }
  result.next = nextStepFor(result);
  return result;
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/**
 * Create the two read-only ToolDefinitions bound to one controller. They never
 * call stopService/restartRecipe/forgetRecipe/cancelStart.
 *
 * @param {{getSnapshot:Function, checkPort:Function}} controller
 */
export function createToolDefinitions(controller) {
  const scanTool = {
    name: SCAN_TOOL_NAME,
    description: SCAN_DESCRIPTION,
    parameters: SCAN_PARAMETERS,
    output: {
      schema: SCAN_OUTPUT_SCHEMA,
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      assertNoScanArguments(args);
      let snapshot;
      try {
        snapshot = await controller.getSnapshot();
      } catch (error) {
        throw safeControllerError(
          error,
          'Port Master could not scan local services.',
        );
      }
      return modelSnapshot(snapshot);
    },
  };

  const checkPortTool = {
    name: CHECK_PORT_TOOL_NAME,
    description: CHECK_DESCRIPTION,
    parameters: CHECK_PORT_PARAMETERS,
    output: {
      schema: CHECK_PORT_OUTPUT_SCHEMA,
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const port = readCheckPortArgument(args);
      let result;
      try {
        result = await controller.checkPort(port);
      } catch (error) {
        throw safeControllerError(error, 'Port Master could not check that port.');
      }
      return modelPortCheck(result, port);
    },
  };

  return [scanTool, checkPortTool];
}
