// Pure parsers for macOS `lsof` / `ps` output. No OS calls and no I/O.

const MAX_COMMAND_LENGTH = 4096;
const DIGITS_RE = /^\d+$/;
const PORT_RE = /^\d{1,5}$/;

const C_MONTHS = new Map([
  ['Jan', 0],
  ['Feb', 1],
  ['Mar', 2],
  ['Apr', 3],
  ['May', 4],
  ['Jun', 5],
  ['Jul', 6],
  ['Aug', 7],
  ['Sep', 8],
  ['Oct', 9],
  ['Nov', 10],
  ['Dec', 11],
]);

// LC_ALL=C `lstart`, e.g. "Fri Dec 25 17:10:22 2026". The weekday is
// redundant with the date, so it is matched but not used for the epoch.
const C_LSTART_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\S+)\s+(\d+)(?:\s+(.*))?$/;

// Fallback for a structurally five-token but unparseable lstart. Fields stay
// aligned, and startedAt is reported as null rather than fabricated.
const FALLBACK_PS_RE =
  /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)(?:\s+(.*))?$/;

const PS_HEAD_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;

function stripCr(rawLine) {
  return rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
}

function toSafeInteger(text) {
  if (typeof text !== 'string' || !DIGITS_RE.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function parsePositivePid(text) {
  const pid = toSafeInteger(text);
  return pid !== null && pid > 0 ? pid : null;
}

function parseHostPort(name) {
  if (typeof name !== 'string') return null;
  const text = name.trim();
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return null;

  let host = text.slice(0, colon);
  const portText = text.slice(colon + 1);
  if (!PORT_RE.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  if (host.startsWith('[')) {
    if (!host.endsWith(']')) return null;
    host = host.slice(1, -1);
    if (host.includes('[') || host.includes(']')) return null;
  } else if (host.includes(':')) {
    // Unbracketed IPv6 cannot be split safely from the port.
    return null;
  }

  if (host.length === 0 || /\s/.test(host)) return null;
  return { host, port };
}

/**
 * Parse `lsof -nP -iTCP -sTCP:LISTEN -FpcnPTL` output.
 * Returns listeners in first-seen order with exact repeated sockets collapsed
 * to one entry. IPv6 hosts are returned without their surrounding brackets.
 */
export function parseLsofListeners(stdout) {
  const listeners = [];
  if (typeof stdout !== 'string' || stdout.length === 0) return listeners;

  const seen = new Set();
  let process = null;
  let file = null;

  const flushFile = () => {
    if (!process || !file) return;
    if (file.protocol !== 'TCP' && file.protocol !== 'TCP6') return;
    if (file.state !== 'LISTEN' || file.name === null) return;
    const address = parseHostPort(file.name);
    if (!address) return;
    const key = `${process.pid}\0${address.host}\0${address.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    listeners.push({
      pid: process.pid,
      command: process.command,
      user: process.user,
      host: address.host,
      port: address.port,
    });
  };

  for (const rawLine of stdout.split('\n')) {
    const line = stripCr(rawLine);
    if (line.length === 0) continue;
    const field = line[0];
    const value = line.slice(1);

    if (field === 'p') {
      flushFile();
      file = null;
      const pid = parsePositivePid(value);
      process = pid === null ? null : { pid, command: '', user: '' };
      continue;
    }
    if (!process) continue;

    if (field === 'c') {
      process.command = value;
      continue;
    }
    if (field === 'L') {
      process.user = value;
      continue;
    }
    if (field === 'f') {
      flushFile();
      file = { protocol: '', name: null, state: '' };
      continue;
    }
    if (!file) continue;

    if (field === 'P') {
      file.protocol = value.trim().toUpperCase();
    } else if (field === 'n') {
      file.name = value;
    } else if (field === 'T') {
      const trimmed = value.trim();
      if (trimmed.startsWith('ST=')) file.state = trimmed.slice(3);
    }
  }
  flushFile();

  return listeners;
}

/**
 * Parse bulk `lsof -a -d cwd -Fpn ...` output.
 * Only `n<path>` records whose current fd is exactly `cwd` are kept; a
 * process with no readable cwd simply has no Map entry.
 */
export function parseLsofCwds(stdout) {
  const cwds = new Map();
  if (typeof stdout !== 'string' || stdout.length === 0) return cwds;

  let pid = null;
  let fd = null;

  for (const rawLine of stdout.split('\n')) {
    const line = stripCr(rawLine);
    if (line.length === 0) continue;
    const field = line[0];
    const value = line.slice(1);

    if (field === 'p') {
      pid = parsePositivePid(value);
      fd = null;
      continue;
    }
    if (field === 'f') {
      fd = value;
      continue;
    }
    if (field === 'n' && pid !== null && fd === 'cwd' && value.length > 0) {
      cwds.set(pid, value);
    }
  }

  return cwds;
}

function parseCStart(match) {
  const month = C_MONTHS.get(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const year = Number(match[7]);

  if (month === undefined) return null;
  if (
    !Number.isInteger(year) ||
    year < 1000 ||
    year > 9999 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  const date = new Date(year, month, day, hour, minute, second, 0);
  // Date silently normalizes impossible dates (Feb 30, 24:00, ...). Reject
  // anything that did not round-trip instead of inventing a timestamp.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  const startedAt = date.getTime();
  return Number.isFinite(startedAt) ? startedAt : null;
}

function firstToken(text) {
  const match = /^\S+/.exec(text);
  return match ? match[0] : '';
}

function isPathLike(token) {
  return token.startsWith('/') || token.startsWith('./') || token.startsWith('../') || token.startsWith('~/');
}

// `ps command=` joins argv with spaces and loses quoting. For ordinary
// commands the executable is the first token. macOS app bundles are the
// common exception (`/Applications/DeepSeek Harness.app/.../DeepSeek Harness`),
// so keep the bundle path together when the command itself starts with one.
function extractExecutable(commandLine) {
  const trimmed = commandLine.replace(/^\s+/, '');
  if (trimmed.length === 0) return '';

  const appMarker = '.app/Contents/MacOS/';
  const markerIndex = trimmed.indexOf(appMarker);
  if (markerIndex !== -1 && isPathLike(trimmed)) {
    const beforeBundle = trimmed.slice(0, markerIndex + '.app'.length);
    const leadingTokens = beforeBundle.split(/\s+/);
    let startsWithBundle = true;
    for (let index = 1; index < leadingTokens.length; index += 1) {
      const token = leadingTokens[index];
      if (isPathLike(token) || token.startsWith('-')) {
        // e.g. `node /Applications/Foo.app/Contents/MacOS/Foo`: the bundle is
        // an argument to another executable, not the executable itself.
        startsWithBundle = false;
        break;
      }
    }

    if (startsWithBundle) {
      let end = markerIndex + appMarker.length;
      const tokenRe = /\S+/g;
      tokenRe.lastIndex = end;
      let token;
      while ((token = tokenRe.exec(trimmed)) !== null) {
        const text = token[0];
        if (text.startsWith('-') || isPathLike(text)) break;
        end = token.index + text.length;
      }
      return trimmed.slice(0, end);
    }
  }

  return firstToken(trimmed);
}

/**
 * Parse `LC_ALL=C ps -axo pid=,ppid=,pgid=,uid=,lstart=,etime=,rss=,command=`.
 * startedAt is local-time epoch milliseconds derived from lstart, or null when
 * lstart cannot be validated. command is capped at 4096 UTF-16 code units.
 */
export function parsePsTable(stdout) {
  const table = new Map();
  if (typeof stdout !== 'string' || stdout.length === 0) return table;

  for (const rawLine of stdout.split('\n')) {
    const line = stripCr(rawLine);
    if (line.trim().length === 0) continue;

    const head = PS_HEAD_RE.exec(line);
    if (!head) continue;

    const pid = parsePositivePid(head[1]);
    if (pid === null) continue;
    const ppid = toSafeInteger(head[2]);
    const pgid = toSafeInteger(head[3]);
    const uid = toSafeInteger(head[4]);
    if (ppid === null || pgid === null || uid === null) continue;

    const tail = head[5];
    let startedAt = null;
    let rssText;
    let commandText;

    const cStart = C_LSTART_RE.exec(tail);
    if (cStart) {
      startedAt = parseCStart(cStart);
      rssText = cStart[9];
      commandText = cStart[10];
    } else {
      const fallback = FALLBACK_PS_RE.exec(tail);
      if (!fallback) continue;
      rssText = fallback[7];
      commandText = fallback[8];
    }

    const rssKb = toSafeInteger(rssText);
    if (rssKb === null) continue;
    if (typeof commandText !== 'string' || commandText.length === 0) continue;

    const command =
      commandText.length > MAX_COMMAND_LENGTH
        ? commandText.slice(0, MAX_COMMAND_LENGTH)
        : commandText;

    table.set(pid, {
      pid,
      ppid,
      pgid,
      uid,
      startedAt,
      rssKb,
      command,
      executable: extractExecutable(command),
    });
  }

  return table;
}
