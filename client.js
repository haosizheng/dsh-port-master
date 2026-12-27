// Port Master browser panel for the DSH Web UI.
//
// This file is loaded verbatim by DSH's browser module loader; it is not
// bundled. React comes from the loader's `require('react')`; no other module
// is imported. The Host owns scanning, process control, and recipe storage.
// This page only reads the authenticated /dsh-port-master/api bridge and sends
// explicit user mutations, revalidated by the Host on every request.

window.__ModuleLoader__.load({
  id: 'dsh-port-master',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'port-master';
    const API_BASE = '/dsh-port-master/api';
    const POLL_INTERVAL_MS = 3000;
    const FOCUSABLE_SELECTOR = [
      'button:not([disabled])',
      '[href]',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      'summary',
      '[tabindex]:not([tabindex="-1"])',
    ].join(', ');

    // Runtime dictionaries: BEGIN
    const DICT_ZH = {
      'value.unknown': '—',
      'nav.label': '端口管家',
      'page.title': '本地服务',
      'header.refresh': '刷新',
      'header.refreshing': '刷新中…',
      'header.lastScanned': '上次扫描：{time}',
      'header.notScanned': '尚未扫描',
      'header.ignored.one': '另有 {count} 个本地程序未显示。',
      'header.ignored.other': '另有 {count} 个本地程序未显示。',
      'initial.loading': '正在读取本地服务…',
      'loadError.title': '无法读取本地服务',
      'loadError.background': '刷新失败，正在显示上次结果。',
      'loadError.retry': '重试',
      'section.starting': '启动中',
      'section.recent': '最近关闭',
      'section.warnings': '提示',
      'services.untitled': '未命名本地服务',
      'services.empty.title': '现在没有需要处理的本地开发服务。',
      'services.empty.hint': '只列出当前用户启动、看起来是开发服务的程序；系统服务、数据库和代理不会出现在这里。',
      'memory.approx': '约 {amount}',
      'memory.underOne': '少于 1 MB',
      'duration.lessThanMinute': '不到 1 分钟',
      'duration.minutes.one': '{minutes} 分钟',
      'duration.minutes.other': '{minutes} 分钟',
      'duration.hours.one': '约 {hours} 小时',
      'duration.hours.other': '约 {hours} 小时',
      'duration.days.one': '约 {days} 天',
      'duration.days.other': '约 {days} 天',
      'time.justNow': '刚刚',
      'time.secondsAgo.one': '{count} 秒前',
      'time.secondsAgo.other': '{count} 秒前',
      'time.minutesAgo.one': '{count} 分钟前',
      'time.minutesAgo.other': '{count} 分钟前',
      'time.hoursAgo.one': '{count} 小时前',
      'time.hoursAgo.other': '{count} 小时前',
      'time.daysAgo.one': '{count} 天前',
      'time.daysAgo.other': '{count} 天前',
      'card.memoryLabel': '内存',
      'card.uptimeLabel': '已运行',
      'card.extraPorts.one': '还占用端口：{ports}',
      'card.extraPorts.other': '还占用端口：{ports}',
      'card.details': '详情',
      'card.cwd': '工作目录',
      'card.command': '启动命令（敏感参数已遮盖）',
      'card.stop': '结束服务',
      'card.stopLabel': '结束「{project}」的服务',
      'source.managed': '由端口管家启动',
      'source.external': '其他方式启动',
      'source.unknown': '本地开发服务',
      'framework.vite': 'Vite 网站',
      'framework.next': 'Next.js 网站',
      'framework.astro': 'Astro 网站',
      'framework.nuxt': 'Nuxt 网站',
      'framework.flask': 'Flask 应用',
      'framework.fastapi': 'FastAPI 应用',
      'framework.uvicorn': 'Uvicorn 服务',
      'framework.django': 'Django 应用',
      'framework.httpserver': 'Python 静态服务器',
      'framework.generic': '本地开发服务',
      'starting.pending': '仍在启动，尚未检测到端口',
      'starting.started': '开始于 {time}',
      'starting.cancel': '停止等待',
      'starting.cancelLabel': '停止等待「{project}」',
      'logs.show': '查看日志',
      'recent.empty': '还没有最近关闭的服务。',
      'recent.lastUsed': '关闭时间：{time}',
      'recent.restart': '重新启动',
      'recent.restarting': '正在重新启动…',
      'recent.restartLabel': '重新启动「{project}」',
      'recent.forget': '忘记启动方式',
      'recent.forgetting': '正在删除启动方式…',
      'recent.forgetLabel': '忘记「{project}」的启动方式',
      'modal.cancel': '取消',
      'list.separator': '、',
      'stop.title': '结束「{project}」？',
      'stop.body': '将停止 {urls}。内存：{memory}；运行时长：{uptime}。',
      'stop.note': '结束前会试着记下它是怎么启动的。有些启动方式记不下来，结束后仍会留在「最近关闭」里，但不能重新启动。',
      'stop.confirm': '结束服务',
      'stop.busy': '正在结束…',
      'stop.forceTitle': '仍在运行，强制结束？',
      'stop.forceBody': '「{project}」在等待几秒后仍未退出。强制结束会立即停止 {urls}，未保存的工作可能丢失。',
      'stop.forceConfirm': '强制结束',
      'stop.forceBusy': '正在强制结束…',
      'cancelStart.title': '停止等待「{project}」？',
      'cancelStart.body': '将停止仍在启动的服务，并保留启动方式，之后可在「最近关闭」里重新启动。',
      'cancelStart.confirm': '停止等待',
      'cancelStart.busy': '正在停止…',
      'forget.title': '忘记「{project}」的启动方式？',
      'forget.body': '将删除保存的启动方式，并从「最近关闭」里移除这个服务，之后不能在这里重新启动它。',
      'forget.confirm': '忘记启动方式',
      'forget.busy': '正在删除启动方式…',
      'status.stoppedSaved': '已结束「{project}」。已记下启动方式，可在「最近关闭」里重新启动。',
      'status.stoppedNotSaved': '已结束「{project}」，但没有保存下可用的启动方式，也没能记入「最近关闭」。',
      'status.stoppedClosed': '已结束「{project}」。它已在「最近关闭」里，但不能重新启动。',
      'status.stale': '服务状态已经变化，列表已刷新，请重新确认。',
      'status.restarted': '已重新启动：{url}',
      'status.restartedNoUrl': '服务已重新启动。',
      'status.restartedPortChanged': '端口 {port} 当时不可用，服务现在运行在 {url}。',
      'status.restartedNotSaved': '服务已重新启动，但新的启动方式和端口未能保存；下次重新启动可能仍使用旧的启动方式或端口。',
      'status.restartStarting': '服务仍在启动，但暂未检测到端口。',
      'status.cancelStartDone': '已停止等待「{project}」。',
      'status.cancelStartGone': '这个服务已不在启动中。',
      'status.forgot': '已删除「{project}」的启动方式，并从「最近关闭」里移除，之后不能在这里重新启动这项服务。',
      'status.forgetGone': '这个启动方式已经不存在了。',
      'warning.recipe-store-unavailable': '保存的启动方式暂时不可用；「最近关闭」和重新启动可能无法使用。',
      'warning.recipe-store-unreadable': '无法读取保存的启动方式。',
      'warning.recipe-store-corrupt': '保存的启动方式已损坏，无法读取。',
      'warning.recipe-store-invalid': '部分保存的启动方式无法使用。',
      'warning.recipe-store-too-large': '保存的启动方式过大，无法读取。',
      'warning.recipe-store-write-failed': '无法保存启动方式。',
      'warning.generic': '部分保存的启动方式暂时不可用。',
      'error.generic': '操作失败，请稍后重试。',
      'error.network': '无法连接到端口管家服务。请确认 DSH 仍在运行，然后重试。',
      'error.unauthorized': '没有权限访问端口管家。请确认已在 DSH 中登录后重试。',
      'error.unreadable': '端口管家返回了无法读取的结果，请重试。',
      'error.request': '请求有误，请刷新后重试。',
      'error.scan': '无法扫描本地服务，请稍后重试。',
      'error.platform': '端口管家目前只支持 macOS。',
      'error.stale': '服务状态已经变化，列表已刷新，请重新确认。',
      'error.stillRunning': '服务仍在运行，操作未生效。',
      'error.stillRunningForce': '强制结束未生效，服务仍在运行。',
      'error.stillRunningNoForce': '服务或原端口仍在运行，结束无法确认。请稍后重试。',
      'error.alreadyRunning': '这个服务已经在运行。',
      'error.notRunning': '这个服务已不在运行中。',
      'error.recipeUnavailable': '这个服务的启动方式已不可用。',
      'error.noPort': '原端口和附近端口都被占用了，没有重新启动服务。',
      'error.startupTimeout': '服务仍在启动，但暂未检测到可访问的端口。',
      'error.launchFailed': '启动失败，服务还没准备好就退出了。',
      'error.stopFailed': '无法停止服务，请重试。',
      'error.stopUnconfirmed': '结束结果未能通过扫描确认，请刷新后查看。',
      'error.recipeNotFound': '找不到这个启动方式，列表可能已经变化。',
      'error.storeUnavailable': '保存的启动方式暂时不可用，操作未完成。',
      'reason.sensitive-argv': '启动命令里可能有密码或密钥，所以没有保存，不能重新启动。',
      'reason.ambiguous-command': '看不出它原来是怎么启动的，所以不能重新启动。',
      'reason.cwd-missing': '原来启动它的文件夹已经不在了，所以不能重新启动。',
      'reason.cwd-unreadable': '现在读不到原来启动它的文件夹，所以暂时不能重新启动。',
      'reason.executable-missing': '找不到原来的启动程序，所以不能重新启动。',
      'reason.invalid-recipe': '保存的启动方式已经不能用了，所以不能重新启动。',
      'reason.no-port-available': '原端口和附近的端口都被占用了，所以不能重新启动。',
      'reason.recipe-store-unavailable': '保存的启动方式暂时读不到，所以不能重新启动。',
      'reason.recipe-store-save-failed': '启动方式没有保存成功，所以不能重新启动。',
      'reason.recipe-store-not-retained': '启动方式没有留在「最近关闭」里，所以不能重新启动。',
      'reason.recipe-unavailable': '保存的启动方式现在用不了，所以不能重新启动。',
      'reason.generic': '这个服务现在不能重新启动。',
    };
    const DICT_EN = {
      'value.unknown': '—',
      'nav.label': 'Port Master',
      'page.title': 'Local services',
      'header.refresh': 'Refresh',
      'header.refreshing': 'Refreshing…',
      'header.lastScanned': 'Last scanned: {time}',
      'header.notScanned': 'Not scanned yet',
      'header.ignored.one': '1 other local program is not shown.',
      'header.ignored.other': '{count} other local programs are not shown.',
      'initial.loading': 'Loading local services…',
      'loadError.title': 'Could not load local services',
      'loadError.background': 'Refresh failed; showing the last result.',
      'loadError.retry': 'Retry',
      'section.starting': 'Starting',
      'section.recent': 'Recently closed',
      'section.warnings': 'Notes',
      'services.untitled': 'Untitled local service',
      'services.empty.title': 'There are no local development services that need attention right now.',
      'services.empty.hint': 'Only programs started by you that look like development services are listed; system services, databases, and proxies are not shown here.',
      'memory.approx': 'about {amount}',
      'memory.underOne': 'under 1 MB',
      'duration.lessThanMinute': 'less than a minute',
      'duration.minutes.one': '1 minute',
      'duration.minutes.other': '{minutes} minutes',
      'duration.hours.one': 'about 1 hour',
      'duration.hours.other': 'about {hours} hours',
      'duration.days.one': 'about 1 day',
      'duration.days.other': 'about {days} days',
      'time.justNow': 'just now',
      'time.secondsAgo.one': '1 second ago',
      'time.secondsAgo.other': '{count} seconds ago',
      'time.minutesAgo.one': '1 minute ago',
      'time.minutesAgo.other': '{count} minutes ago',
      'time.hoursAgo.one': '1 hour ago',
      'time.hoursAgo.other': '{count} hours ago',
      'time.daysAgo.one': '1 day ago',
      'time.daysAgo.other': '{count} days ago',
      'card.memoryLabel': 'Memory',
      'card.uptimeLabel': 'Running for',
      'card.extraPorts.one': 'Also uses port {ports}',
      'card.extraPorts.other': 'Also uses ports {ports}',
      'card.details': 'Details',
      'card.cwd': 'Working directory',
      'card.command': 'Start command (sensitive values redacted)',
      'card.stop': 'Stop service',
      'card.stopLabel': 'Stop service for “{project}”',
      'source.managed': 'Started by Port Master',
      'source.external': 'Started another way',
      'source.unknown': 'Local development service',
      'framework.vite': 'Vite site',
      'framework.next': 'Next.js site',
      'framework.astro': 'Astro site',
      'framework.nuxt': 'Nuxt site',
      'framework.flask': 'Flask app',
      'framework.fastapi': 'FastAPI app',
      'framework.uvicorn': 'Uvicorn service',
      'framework.django': 'Django app',
      'framework.httpserver': 'Python static server',
      'framework.generic': 'Local development service',
      'starting.pending': 'Still starting; no port detected yet',
      'starting.started': 'Started {time}',
      'starting.cancel': 'Stop waiting',
      'starting.cancelLabel': 'Stop waiting for “{project}”',
      'logs.show': 'View log',
      'recent.empty': 'No recently closed services yet.',
      'recent.lastUsed': 'Closed: {time}',
      'recent.restart': 'Restart',
      'recent.restarting': 'Restarting…',
      'recent.restartLabel': 'Restart “{project}”',
      'recent.forget': 'Forget start method',
      'recent.forgetting': 'Forgetting start method…',
      'recent.forgetLabel': 'Forget the start method for “{project}”',
      'modal.cancel': 'Cancel',
      'list.separator': ', ',
      'stop.title': 'Stop “{project}”?',
      'stop.body': 'This will stop {urls}. Memory: {memory}; running for {uptime}.',
      'stop.note': 'Port Master will try to remember how to start this. Some start methods cannot be saved; the service will still appear in Recently closed afterward, but Restart will be unavailable.',
      'stop.confirm': 'Stop service',
      'stop.busy': 'Stopping…',
      'stop.forceTitle': 'Still running. Force stop?',
      'stop.forceBody': '“{project}” is still running after a short wait. Forcing it to stop immediately stops {urls}; unsaved work may be lost.',
      'stop.forceConfirm': 'Force stop',
      'stop.forceBusy': 'Forcing stop…',
      'cancelStart.title': 'Stop waiting for “{project}”?',
      'cancelStart.body': 'This stops the service that is still starting and keeps its start method so you can restart it later from Recently closed.',
      'cancelStart.confirm': 'Stop waiting',
      'cancelStart.busy': 'Stopping…',
      'forget.title': 'Forget the start method for “{project}”?',
      'forget.body': 'This deletes the saved start method and removes this service from Recently closed. You won’t be able to restart it here afterward.',
      'forget.confirm': 'Forget start method',
      'forget.busy': 'Forgetting start method…',
      'status.stoppedSaved': 'Stopped “{project}” and saved how to start it. You can restart it from Recently closed.',
      'status.stoppedNotSaved': 'Stopped “{project}”, but its start method and recent history could not be saved.',
      'status.stoppedClosed': 'Stopped “{project}”. It is now in Recently closed, but cannot be restarted.',
      'status.stale': 'The service state changed. The list was refreshed; please check again.',
      'status.restarted': 'Restarted: {url}',
      'status.restartedNoUrl': 'The service restarted.',
      'status.restartedPortChanged': 'Port {port} was unavailable. The service is now at {url}.',
      'status.restartedNotSaved': 'The service restarted, but the new start method and port could not be saved. Restarting it again later may use the old method or port.',
      'status.restartStarting': 'The service is still starting, and no port has been detected yet.',
      'status.cancelStartDone': 'Stopped waiting for “{project}”.',
      'status.cancelStartGone': 'This service is no longer starting.',
      'status.forgot': 'Deleted the saved start method for “{project}” and removed it from Recently closed. You can’t restart this service here afterward.',
      'status.forgetGone': 'That saved start method no longer exists.',
      'warning.recipe-store-unavailable': 'Saved start methods are unavailable; Recently closed and Restart may not work.',
      'warning.recipe-store-unreadable': 'Saved start methods could not be read.',
      'warning.recipe-store-corrupt': 'The saved start methods are damaged and could not be read.',
      'warning.recipe-store-invalid': 'Some saved start methods cannot be used.',
      'warning.recipe-store-too-large': 'The saved start methods are too large to read.',
      'warning.recipe-store-write-failed': 'Saved start methods could not be saved.',
      'warning.generic': 'Some saved start methods are not available.',
      'error.generic': 'The action failed. Try again in a moment.',
      'error.network': 'Could not reach Port Master. Make sure DSH is still running, then try again.',
      'error.unauthorized': 'Port Master cannot be accessed. Make sure you are signed in to DSH, then try again.',
      'error.unreadable': 'Port Master returned a result that could not be read. Try again.',
      'error.request': 'The request was not valid. Refresh and try again.',
      'error.scan': 'Local services could not be scanned. Try again in a moment.',
      'error.platform': 'Port Master currently supports macOS only.',
      'error.stale': 'The service state changed. The list was refreshed; please check again.',
      'error.stillRunning': 'The service is still running, so the action did not take effect.',
      'error.stillRunningForce': 'The force stop did not take effect; the service is still running.',
      'error.stillRunningNoForce': 'The service or its old port is still active, so the stop could not be confirmed. Try again shortly.',
      'error.alreadyRunning': 'This service is already running.',
      'error.notRunning': 'This service is no longer running.',
      'error.recipeUnavailable': 'The start method for this service is no longer usable.',
      'error.noPort': 'The original port and nearby ports are unavailable, so the service was not restarted.',
      'error.startupTimeout': 'The service is still starting, but no reachable port has been detected yet.',
      'error.launchFailed': 'The service failed to start or exited before it was ready.',
      'error.stopFailed': 'The service could not be stopped. Try again.',
      'error.stopUnconfirmed': 'The stop could not be confirmed by a scan. Refresh to see the current state.',
      'error.recipeNotFound': 'That saved start method was not found; the list may have changed.',
      'error.storeUnavailable': 'Saved start methods are unavailable, so the action was not completed.',
      'reason.sensitive-argv': 'The start command may contain a password or key, so it was not saved and cannot be restarted.',
      'reason.ambiguous-command': 'Port Master cannot tell how this service was started, so it cannot be restarted.',
      'reason.cwd-missing': 'The folder this service was started from no longer exists, so it cannot be restarted.',
      'reason.cwd-unreadable': 'Port Master cannot read the folder this service was started from right now.',
      'reason.executable-missing': 'The program used to start this service is missing, so it cannot be restarted.',
      'reason.invalid-recipe': 'The saved start method is no longer usable, so it cannot be restarted.',
      'reason.no-port-available': 'The original port and nearby ports are all in use, so it cannot be restarted.',
      'reason.recipe-store-unavailable': 'The saved start method is unavailable right now, so it cannot be restarted.',
      'reason.recipe-store-save-failed': 'The start method could not be saved, so it cannot be restarted.',
      'reason.recipe-store-not-retained': 'The start method was not kept in Recently closed, so it cannot be restarted.',
      'reason.recipe-unavailable': 'The saved start method is unavailable right now, so it cannot be restarted.',
      'reason.generic': 'This service cannot be restarted right now.',
    };
    // Runtime dictionaries: END

    const ERROR_COPY_KEYS = {
      'network-error': 'error.network',
      'unreadable-response': 'error.unreadable',
      unauthorized: 'error.unauthorized',
      forbidden: 'error.unauthorized',
      'scan-failed': 'error.scan',
      SCAN_UNSUPPORTED_PLATFORM: 'error.platform',
      SCAN_LSOF_FAILED: 'error.scan',
      SCAN_PS_FAILED: 'error.scan',
      SCAN_CWD_FAILED: 'error.scan',
      stale: 'error.stale',
      'still-running': 'error.stillRunning',
      'already-running': 'error.alreadyRunning',
      'not-running': 'error.notRunning',
      'recipe-unavailable': 'error.recipeUnavailable',
      'no-port-available': 'error.noPort',
      'startup-timeout': 'error.startupTimeout',
      'launch-failed': 'error.launchFailed',
      'stop-failed': 'error.stopFailed',
      'stop-unconfirmed': 'error.stopUnconfirmed',
      'recipe-not-found': 'error.recipeNotFound',
      'recipe-store-unavailable': 'error.storeUnavailable',
      'recipe-store-write-failed': 'error.storeUnavailable',
      'recipe-store-unreadable': 'error.storeUnavailable',
      'invalid-request': 'error.request',
      'invalid-json': 'error.request',
      'invalid-target': 'error.request',
      'invalid-recipe-id': 'error.request',
      'method-not-allowed': 'error.request',
      'not-found': 'error.request',
      'body-too-large': 'error.request',
      'internal-error': 'error.generic',
    };

    const REASON_COPY_KEYS = {
      'sensitive-argv': 'reason.sensitive-argv',
      'ambiguous-command': 'reason.ambiguous-command',
      'cwd-missing': 'reason.cwd-missing',
      'cwd-unreadable': 'reason.cwd-unreadable',
      'executable-missing': 'reason.executable-missing',
      'invalid-recipe': 'reason.invalid-recipe',
      'invalid-input': 'reason.invalid-recipe',
      'no-port-available': 'reason.no-port-available',
      'recipe-store-unavailable': 'reason.recipe-store-unavailable',
      'recipe-store-corrupt': 'reason.recipe-store-unavailable',
      'recipe-store-invalid': 'reason.recipe-store-unavailable',
      'recipe-store-too-large': 'reason.recipe-store-unavailable',
      'recipe-store-save-failed': 'reason.recipe-store-save-failed',
      'recipe-store-write-failed': 'reason.recipe-store-save-failed',
      'recipe-store-not-retained': 'reason.recipe-store-not-retained',
      'recipe-unavailable': 'reason.recipe-unavailable',
    };

    const WARNING_COPY_KEYS = {
      'recipe-store-unavailable': 'warning.recipe-store-unavailable',
      'recipe-store-unreadable': 'warning.recipe-store-unreadable',
      'recipe-store-corrupt': 'warning.recipe-store-corrupt',
      'recipe-store-invalid': 'warning.recipe-store-invalid',
      'recipe-store-too-large': 'warning.recipe-store-too-large',
      'recipe-store-write-failed': 'warning.recipe-store-write-failed',
    };

    const FRAMEWORK_COPY_KEYS = {
      vite: 'framework.vite',
      next: 'framework.next',
      'next.js': 'framework.next',
      astro: 'framework.astro',
      nuxt: 'framework.nuxt',
      flask: 'framework.flask',
      fastapi: 'framework.fastapi',
      uvicorn: 'framework.uvicorn',
      django: 'framework.django',
      'http.server': 'framework.httpserver',
    };

    function hasOwn(object, key) {
      return Object.prototype.hasOwnProperty.call(object, key);
    }

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function trimmedText(value) {
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    }

    function displayProject(value, t) {
      return trimmedText(value) || t('services.untitled');
    }

    function isValidPort(value) {
      return Number.isInteger(value) && value >= 1 && value <= 65535;
    }

    function errorCopyKey(code) {
      return typeof code === 'string' && hasOwn(ERROR_COPY_KEYS, code) ? ERROR_COPY_KEYS[code] : 'error.generic';
    }

    function reasonCopyKey(reason) {
      return typeof reason === 'string' && hasOwn(REASON_COPY_KEYS, reason) ? REASON_COPY_KEYS[reason] : 'reason.generic';
    }

    function warningCopyKey(code) {
      return typeof code === 'string' && hasOwn(WARNING_COPY_KEYS, code) ? WARNING_COPY_KEYS[code] : 'warning.generic';
    }

    function frameworkCopyKey(framework) {
      if (typeof framework !== 'string') return 'framework.generic';
      const normalized = framework.trim().toLowerCase();
      return hasOwn(FRAMEWORK_COPY_KEYS, normalized) ? FRAMEWORK_COPY_KEYS[normalized] : 'framework.generic';
    }

    function sourceCopyKey(source) {
      if (source === 'managed') return 'source.managed';
      if (source === 'external') return 'source.external';
      return 'source.unknown';
    }

    function safeHttpUrl(value) {
      const candidate = trimmedText(value);
      if (candidate === null) return null;
      try {
        const parsed = new URL(candidate);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : null;
      } catch {
        return null;
      }
    }

    function formatNumber(value) {
      const rounded = Math.round(value * 10) / 10;
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    }

    // Approximate service-tree RSS. Values below 1 MB never render as "0 MB".
    function formatMemory(memoryMb, t) {
      const mb = typeof memoryMb === 'number' ? memoryMb : Number(memoryMb);
      if (!Number.isFinite(mb) || mb < 0) return t('value.unknown');
      if (mb < 1) return t('memory.underOne');
      return t('memory.approx', { amount: `${formatNumber(mb)} MB` });
    }

    // English countable copy needs a singular and a plural key; Chinese uses
    // the same wording for both counts and defines the same pair of keys.
    function pluralKey(base, count) {
      return `${base}.${count === 1 ? 'one' : 'other'}`;
    }

    function formatDuration(milliseconds, t) {
      const ms = Number(milliseconds);
      if (!Number.isFinite(ms)) return t('value.unknown');
      if (ms < 60000) return t('duration.lessThanMinute');
      const minutes = Math.floor(ms / 60000);
      if (minutes < 60) return t(pluralKey('duration.minutes', minutes), { minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t(pluralKey('duration.hours', hours), { hours });
      const days = Math.floor(hours / 24);
      return t(pluralKey('duration.days', days), { days });
    }

    function timeAgo(timestamp, now, t) {
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || !Number.isFinite(now)) {
        return t('value.unknown');
      }
      const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
      if (seconds < 10) return t('time.justNow');
      if (seconds < 60) return t(pluralKey('time.secondsAgo', seconds), { count: seconds });
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return t(pluralKey('time.minutesAgo', minutes), { count: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t(pluralKey('time.hoursAgo', hours), { count: hours });
      const days = Math.floor(hours / 24);
      return t(pluralKey('time.daysAgo', days), { count: days });
    }

    function primaryPortOf(service) {
      const ports = Array.isArray(service.ports) ? service.ports.filter(isValidPort) : [];
      try {
        const parsed = new URL(service.url);
        if (parsed.port !== '') {
          const port = Number(parsed.port);
          if (isValidPort(port) && ports.includes(port)) return port;
        }
      } catch {
        // Fall through to the first observed port.
      }
      return ports.length > 0 ? ports[0] : null;
    }

    function extraPortsOf(service) {
      const ports = Array.isArray(service.ports) ? service.ports.filter(isValidPort) : [];
      if (ports.length <= 1) return [];
      const primary = primaryPortOf(service);
      return [...new Set(ports)].filter((port) => port !== primary);
    }

    // Every address the server will stop for this service: the primary URL
    // plus one address per additional observed port, on the primary URL's
    // scheme and host. A confirmation must never omit a port the server stops.
    function stopAddressesOf(service) {
      if (!isRecord(service)) return [];
      const url = trimmedText(service.url);
      const extras = extraPortsOf(service);
      const addresses = url === null ? [] : [url];
      let base = null;
      if (url !== null) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            base = `${parsed.protocol}//${parsed.hostname}`;
          }
        } catch {
          base = null;
        }
      }
      for (const port of extras) {
        addresses.push(base !== null ? `${base}:${port}` : `http://localhost:${port}`);
      }
      return addresses;
    }

    function logTailOf(value) {
      return typeof value === 'string' && value.trim().length > 0 ? value : '';
    }

    function normalizeSnapshot(raw) {
      if (!isRecord(raw)) return null;
      return {
        scannedAt:
          typeof raw.scannedAt === 'number' && Number.isFinite(raw.scannedAt) ? raw.scannedAt : null,
        services: Array.isArray(raw.services) ? raw.services.filter(isRecord) : [],
        recent: Array.isArray(raw.recent) ? raw.recent.filter(isRecord) : [],
        starting: Array.isArray(raw.starting) ? raw.starting.filter(isRecord) : [],
        warnings: Array.isArray(raw.warnings) ? raw.warnings.filter(isRecord) : [],
        ignoredCount:
          Number.isInteger(raw.ignoredCount) && raw.ignoredCount >= 0 ? raw.ignoredCount : 0,
      };
    }

    // Actual URL comes only from the mutation response's observed service or
    // actualPort. The requested port is never used to fabricate an address.
    function actualUrlFromResult(result) {
      if (isRecord(result.service)) {
        const url = safeHttpUrl(result.service.url);
        if (url !== null) return url;
      }
      const actualPort = result.actualPort;
      if (isValidPort(actualPort)) {
        const services =
          isRecord(result.snapshot) && Array.isArray(result.snapshot.services)
            ? result.snapshot.services.filter(isRecord)
            : [];
        const matched = services.find(
          (service) => Array.isArray(service.ports) && service.ports.includes(actualPort),
        );
        if (matched) {
          const url = safeHttpUrl(matched.url);
          if (url !== null) return url;
        }
        return `http://localhost:${actualPort}`;
      }
      return null;
    }

    // Only a successful restart result may turn its observed address into a
    // clickable link. Failed actions never become links just because an error
    // payload happens to carry a url-shaped field.
    function statusLinkUrl(status) {
      if (!isRecord(status) || !isRecord(status.params)) return null;
      if (status.tone !== 'success' && status.tone !== 'warning') return null;
      if (typeof status.key !== 'string' || !status.key.startsWith('status.restarted')) {
        return null;
      }
      return safeHttpUrl(status.params.url);
    }

    // An unavailable Restart stays focusable through aria-disabled instead of
    // the native disabled attribute, so keyboard and screen-reader users can
    // still discover its label and the explanation referenced by aria-describedby.
    function restartButtonState(canRestart, anyBusy, recipeId) {
      if (!canRestart) {
        return { disabled: false, ariaDisabled: true, activatable: false };
      }
      const unavailable = anyBusy || recipeId === null;
      return {
        disabled: unavailable,
        ariaDisabled: false,
        activatable: !unavailable,
      };
    }

    // The port the user expected: the saved start method's port (from the
    // Recently closed entry they clicked) when known, otherwise the launch
    // target the controller reports. The address shown always comes from
    // actualUrlFromResult, never from this expected port.
    function restartExpectedPort(result, savedPort) {
      if (isValidPort(savedPort)) return savedPort;
      return isValidPort(result.requestedPort) ? result.requestedPort : null;
    }

    // A successful restart stays a success even when persisting the updated
    // start method failed or the service came up on another port. Each fact
    // is attached as a visible detail line, and both survive together.
    function restartSuccessStatus(result, savedPort) {
      const actualUrl = actualUrlFromResult(result);
      const base = actualUrl
        ? { key: 'status.restarted', params: { url: actualUrl } }
        : { key: 'status.restartedNoUrl' };
      const details = [];
      const actualPort = result.actualPort;
      const expectedPort = restartExpectedPort(result, savedPort);
      if (
        actualUrl !== null &&
        isValidPort(actualPort) &&
        expectedPort !== null &&
        expectedPort !== actualPort
      ) {
        details.push({
          key: 'status.restartedPortChanged',
          params: { port: expectedPort, url: actualUrl },
        });
      }
      const saveFailed = isRecord(result.recipeSaveWarning);
      if (saveFailed) details.push({ key: 'status.restartedNotSaved' });
      if (details.length === 0) return { tone: 'success', ...base };
      return { tone: saveFailed ? 'warning' : 'success', ...base, details };
    }

    // JSON is parsed on every HTTP status: 4xx/5xx controller results carry the
    // fields the page needs (snapshot, canForce, stillRunning, logTail).
    async function requestJson(path, options = {}) {
      const { method = 'GET', body, signal } = options;
      let response;
      try {
        response = await fetch(`${API_BASE}${path}`, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers:
            body === undefined
              ? { Accept: 'application/json' }
              : { Accept: 'application/json', 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
        });
      } catch (error) {
        if (error && error.name === 'AbortError') return { ok: false, code: 'aborted' };
        return { ok: false, code: 'network-error' };
      }
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!isRecord(payload) || typeof payload.ok !== 'boolean') {
        if (response.status === 401 || response.status === 403) {
          return { ok: false, code: 'unauthorized' };
        }
        return { ok: false, code: 'unreadable-response' };
      }
      if (!response.ok && payload.ok === true) {
        return { ok: false, code: 'unreadable-response' };
      }
      if (response.ok && payload.ok === true) return payload;
      return { ...payload, ok: false };
    }

    let domIdCounter = 0;

    function useDomId(prefix) {
      const ref = React.useRef(null);
      if (ref.current === null) {
        domIdCounter += 1;
        ref.current = `${prefix}-${domIdCounter}`;
      }
      return ref.current;
    }

    // ---------------------------------------------------------------------
    // Scoped styles. Every selector is rooted at .port-master, and every
    // color comes from the live DSH theme tokens (plus transparent /
    // currentColor / color-mix over those tokens).
    // ---------------------------------------------------------------------
    const PAGE_CSS = `
.port-master {
  box-sizing: border-box;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 14px;
  line-height: 1.5;
}
.port-master *,
.port-master *::before,
.port-master *::after {
  box-sizing: border-box;
}
.port-master .pm-shell {
  width: 100%;
  max-width: 960px;
  margin: 0 auto;
  padding: calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(16px, 4vw, 40px) 48px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
}
.port-master .pm-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
  flex-wrap: wrap;
}
.port-master .pm-heading {
  min-width: 0;
  flex: 1 1 220px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.port-master .pm-title {
  margin: 0;
  font-size: 24px;
  font-weight: 650;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.port-master .pm-scan {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.port-master .pm-refresh {
  flex: none;
}
.port-master .pm-button {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  min-height: 36px;
  padding: 7px 14px;
  font: inherit;
  font-size: 13px;
  font-weight: 550;
  line-height: 1.3;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
}
.port-master .pm-button:hover:not(:disabled):not([aria-disabled="true"]) {
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}
.port-master .pm-button:active:not(:disabled):not([aria-disabled="true"]) {
  background: var(--dsw-alias-bg-overlay);
}
.port-master .pm-button:focus-visible,
.port-master .pm-details-summary:focus-visible,
.port-master .pm-log-summary:focus-visible,
.port-master .pm-log:focus-visible,
.port-master .pm-url:focus-visible,
.port-master .pm-status-link:focus-visible,
.port-master .pm-status:focus-visible,
.port-master .pm-title:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.port-master .pm-button:disabled,
.port-master .pm-button[aria-disabled="true"] {
  opacity: 0.55;
  cursor: not-allowed;
}
.port-master .pm-button-primary {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
}
.port-master .pm-button-primary:hover:not(:disabled):not([aria-disabled="true"]) {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 86%, var(--dsw-alias-label-secondary));
}
.port-master .pm-button-secondary {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.port-master .pm-button-danger {
  border-color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-bg-base);
}
.port-master .pm-button-danger:hover:not(:disabled):not([aria-disabled="true"]) {
  border-color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 86%, var(--dsw-alias-label-primary));
}
.port-master .pm-button-danger-ghost {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1));
  background: transparent;
}
.port-master .pm-button-danger-ghost:hover:not(:disabled):not([aria-disabled="true"]) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  border-color: var(--dsw-alias-state-error-primary);
}
.port-master .pm-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.port-master .pm-section-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.port-master .pm-section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
}
.port-master .pm-count {
  min-width: 22px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 20px;
  text-align: center;
}
.port-master .pm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  gap: 12px;
  align-items: start;
}
.port-master .pm-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.port-master .pm-card {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.port-master .pm-card-starting {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1));
}
.port-master .pm-recent-card {
  gap: 8px;
}
.port-master .pm-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 10px;
  flex-wrap: wrap;
}
.port-master .pm-card-title-group {
  min-width: 0;
  flex: 1 1 180px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.port-master .pm-card-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.port-master .pm-card-kind {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
}
.port-master .pm-source {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
}
.port-master .pm-source::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
}
.port-master .pm-source-managed::before {
  background: var(--dsw-alias-state-success-primary);
}
.port-master .pm-source-starting::before {
  background: var(--dsw-alias-state-warn-primary);
}
.port-master .pm-url {
  align-self: flex-start;
  max-width: 100%;
  font-size: 14px;
  font-weight: 550;
  color: var(--dsw-alias-brand-primary);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
  overflow-wrap: anywhere;
  word-break: break-word;
  border-radius: 4px;
}
.port-master .pm-url:hover {
  text-decoration-thickness: 2px;
}
.port-master .pm-status-link {
  color: var(--dsw-alias-brand-primary);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
  overflow-wrap: anywhere;
  word-break: break-word;
  border-radius: 4px;
}
.port-master .pm-status-link:hover {
  text-decoration-thickness: 2px;
}
.port-master .pm-url-unknown {
  text-decoration: none;
  color: var(--dsw-alias-label-secondary);
}
.port-master .pm-extra-ports,
.port-master .pm-card-sub,
.port-master .pm-recent-url,
.port-master .pm-ignored {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.port-master .pm-facts {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
}
.port-master .pm-fact {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.port-master .pm-fact dt {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.port-master .pm-fact dd {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}
.port-master .pm-details,
.port-master .pm-log-details {
  min-width: 0;
}
.port-master .pm-details-summary,
.port-master .pm-log-summary {
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  width: fit-content;
  max-width: 100%;
  border-radius: 4px;
  min-height: 36px;
  padding: 8px 2px;
  user-select: none;
}
.port-master .pm-details-summary:hover,
.port-master .pm-log-summary:hover {
  color: var(--dsw-alias-label-primary);
}
.port-master .pm-detail-list {
  margin: 8px 0 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
}
.port-master .pm-detail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.port-master .pm-detail dt {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.port-master .pm-detail dd {
  margin: 0;
  min-width: 0;
}
.port-master .pm-code {
  display: block;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.port-master .pm-log {
  margin: 8px 0 0;
  padding: 10px 12px;
  max-height: 180px;
  overflow: auto;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.port-master .pm-card-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.port-master .pm-restart-wrap {
  position: relative;
  display: inline-flex;
  border-radius: 9px;
}
.port-master .pm-tooltip {
  position: absolute;
  z-index: 30;
  right: 0;
  bottom: calc(100% + 8px);
  width: max-content;
  max-width: min(280px, calc(100vw - 48px));
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  white-space: normal;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(2px);
  transition: opacity 120ms ease, transform 120ms ease, visibility 120ms ease;
}
.port-master .pm-restart-wrap:hover .pm-tooltip {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}
.port-master .pm-restart-wrap:focus-within .pm-tooltip {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}
.port-master .pm-starting-note {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
}
.port-master .pm-ignored {
  font-size: 12px;
}
.port-master .pm-status {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left-width: 3px;
  background: var(--dsw-alias-bg-layer-1);
}
.port-master .pm-status-text {
  margin: 0;
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.port-master .pm-status-detail {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.port-master .pm-status-success {
  border-left-color: var(--dsw-alias-state-success-primary);
}
.port-master .pm-status-error {
  border-left-color: var(--dsw-alias-state-error-primary);
}
.port-master .pm-status-info {
  border-left-color: var(--dsw-alias-state-idle-primary);
}
.port-master .pm-status-warning {
  border-left-color: var(--dsw-alias-state-warn-primary);
}
.port-master .pm-state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 20px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.port-master .pm-state-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1));
}
.port-master .pm-state-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.port-master .pm-state-text {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.55;
}
.port-master .pm-state-loading {
  flex-direction: row;
  align-items: center;
  gap: 10px;
}
.port-master .pm-loading-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
  flex: none;
}
.port-master .pm-empty {
  margin: 0;
  padding: 20px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.port-master .pm-empty-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.port-master .pm-empty-hint {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 1.55;
}
.port-master .pm-empty-compact {
  padding: 12px 14px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.port-master .pm-notices {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1));
}
.port-master .pm-notice-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.port-master .pm-notice {
  position: relative;
  padding-left: 14px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.port-master .pm-notice::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 0.55em;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-warn-primary);
}
.port-master .pm-overlay {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: clamp(12px, 4vw, 32px);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 78%, transparent);
}
.port-master .pm-dialog {
  width: min(100%, 460px);
  max-height: min(90vh, 640px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent);
}
.port-master .pm-dialog:focus {
  outline: none;
}
.port-master .pm-dialog-title {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.port-master .pm-dialog-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.port-master .pm-dialog-note {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}
.port-master .pm-dialog-error {
  margin: 0;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.port-master .pm-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
}
@media (max-width: 560px) {
  .port-master .pm-shell {
    padding: 18px 12px 32px;
    gap: 16px;
  }
  .port-master .pm-title {
    font-size: 21px;
  }
  .port-master .pm-header {
    align-items: stretch;
  }
  .port-master .pm-refresh {
    align-self: flex-start;
  }
  .port-master .pm-card {
    padding: 13px;
  }
  .port-master .pm-card-actions {
    justify-content: flex-start;
  }
  .port-master .pm-tooltip {
    right: auto;
    left: 0;
  }
  .port-master .pm-dialog {
    padding: 16px;
  }
  .port-master .pm-dialog-actions {
    flex-direction: column;
  }
  .port-master .pm-dialog-actions .pm-button {
    width: 100%;
  }
}
@media (prefers-reduced-motion: reduce) {
  .port-master *,
  .port-master *::before,
  .port-master *::after {
    transition-duration: 0.001ms !important;
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    scroll-behavior: auto !important;
  }
}
`;

    // Original sidebar glyph: a shield guarding a small plug, drawn with the
    // inherited navigation-row text color so selected/resting rows both work.
    function PortMasterIcon({ size = 18 }) {
      const edge = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 18;
      return h(
        'svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
          style: { display: 'block', flex: 'none' },
        },
        h('path', { d: 'M12 2.6 19.4 5.4 V11.2 C19.4 15.9 16.2 19.6 12 21.3 C7.8 19.6 4.6 15.9 4.6 11.2 V5.4 Z' }),
        h('path', { d: 'M9.2 8.2 V10.4 M14.8 8.2 V10.4' }),
        h('rect', { x: 7.7, y: 10.2, width: 8.6, height: 6.4, rx: 2.6 }),
        h('path', { d: 'M12 16.6 V19.2' }),
      );
    }

    function LogTail({ text, t }) {
      const tail = logTailOf(text);
      if (tail === '') return null;
      return h(
        'details',
        { className: 'pm-log-details' },
        h('summary', { className: 'pm-log-summary' }, t('logs.show')),
        h('pre', { className: 'pm-log', tabIndex: 0 }, tail),
      );
    }

    function focusIfPossible(node) {
      if (typeof document === 'undefined' || !node) return false;
      if (node === document.body || node === document.documentElement) return false;
      if (node.isConnected === false || typeof node.focus !== 'function') return false;
      try {
        node.focus();
      } catch {
        return false;
      }
      return document.activeElement === node;
    }

    function Modal({ titleId, descriptionId, busy, onCancel, focusKey, fallbackFocusRefs, children }) {
      const dialogRef = React.useRef(null);
      const previousFocusRef = React.useRef(null);
      const busyRef = React.useRef(busy);
      busyRef.current = busy;
      const cancelRef = React.useRef(onCancel);
      cancelRef.current = onCancel;

      React.useEffect(() => {
        previousFocusRef.current = document.activeElement;
        return () => {
          if (focusIfPossible(previousFocusRef.current)) return;
          // The trigger may have disappeared with the snapshot that closed the
          // dialog. Move focus to a surviving status region or the page heading
          // instead of letting it fall back to <body>.
          const fallbacks = Array.isArray(fallbackFocusRefs) ? fallbackFocusRefs : [];
          for (const ref of fallbacks) {
            if (ref && focusIfPossible(ref.current)) return;
          }
        };
      }, []);

      React.useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const preferred = dialog.querySelector('[data-autofocus="true"]:not([disabled])');
        const target = preferred || dialog.querySelector(FOCUSABLE_SELECTOR) || dialog;
        try {
          target.focus();
        } catch {
          // Focus is best-effort; the dialog remains keyboard reachable by Tab.
        }
      }, [focusKey]);

      React.useEffect(() => {
        const handleKeyDown = (event) => {
          const dialog = dialogRef.current;
          if (!dialog) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!busyRef.current) cancelRef.current();
            return;
          }
          if (event.key !== 'Tab') return;
          const focusable = Array.from(dialog.querySelectorAll(FOCUSABLE_SELECTOR));
          if (focusable.length === 0) {
            event.preventDefault();
            try {
              dialog.focus();
            } catch {
              // Ignore focus errors on detached dialogs.
            }
            return;
          }
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          const active = document.activeElement;
          if (event.shiftKey) {
            if (active === first || !dialog.contains(active)) {
              event.preventDefault();
              last.focus();
            }
          } else if (active === last || !dialog.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        };
        document.addEventListener('keydown', handleKeyDown, true);
        return () => document.removeEventListener('keydown', handleKeyDown, true);
      }, []);

      const handleOverlayMouseDown = (event) => {
        if (event.target === event.currentTarget && !busyRef.current) {
          event.preventDefault();
          cancelRef.current();
        }
      };

      return h(
        'div',
        { className: 'pm-overlay', onMouseDown: handleOverlayMouseDown },
        h(
          'div',
          {
            ref: dialogRef,
            className: 'pm-dialog',
            role: 'dialog',
            'aria-modal': true,
            'aria-labelledby': titleId,
            ...(descriptionId ? { 'aria-describedby': descriptionId } : {}),
            'aria-busy': busy ? 'true' : undefined,
            tabIndex: -1,
          },
          children,
        ),
      );
    }

    function StopDialog({ t, dialog, now, busy, focusKey, fallbackFocusRefs, onCancel, onConfirm, onForce }) {
      const titleId = useDomId('pm-stop-title');
      const descriptionId = useDomId('pm-stop-description');
      const service = isRecord(dialog.service) ? dialog.service : {};
      const project = displayProject(service.projectName, t);
      const confirmStage = dialog.stage !== 'force';
      const title = confirmStage ? t('stop.title', { project }) : t('stop.forceTitle');
      const startedAt =
        typeof service.startedAt === 'number' && Number.isFinite(service.startedAt)
          ? service.startedAt
          : NaN;
      const addresses = stopAddressesOf(service);
      const urls =
        addresses.length > 0 ? addresses.join(t('list.separator')) : t('value.unknown');
      const body = confirmStage
        ? t('stop.body', {
            urls,
            memory: formatMemory(service.memoryMb, t),
            uptime: formatDuration(Number.isFinite(startedAt) ? now - startedAt : NaN, t),
          })
        : t('stop.forceBody', { project, urls });

      return h(
        Modal,
        { titleId, descriptionId, busy, onCancel, focusKey, fallbackFocusRefs },
        h('h2', { id: titleId, className: 'pm-dialog-title' }, title),
        h('p', { id: descriptionId, className: 'pm-dialog-text' }, body),
        h('p', { className: 'pm-dialog-note' }, t('stop.note')),
        dialog.errorKey
          ? h('p', { className: 'pm-dialog-error', role: 'alert' }, t(dialog.errorKey))
          : null,
        h(
          'div',
          { className: 'pm-dialog-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-secondary',
              onClick: onCancel,
              disabled: busy,
              'data-autofocus': 'true',
            },
            t('modal.cancel'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-danger',
              onClick: confirmStage ? onConfirm : onForce,
              disabled: busy,
              'aria-busy': busy ? 'true' : undefined,
            },
            busy
              ? confirmStage
                ? t('stop.busy')
                : t('stop.forceBusy')
              : confirmStage
                ? t('stop.confirm')
                : t('stop.forceConfirm'),
          ),
        ),
      );
    }

    function ConfirmDialog({
      t,
      kind,
      title,
      body,
      confirmLabel,
      busyLabel,
      busy,
      errorKey,
      focusKey,
      fallbackFocusRefs,
      onCancel,
      onConfirm,
    }) {
      const titleId = useDomId(`pm-${kind}-title`);
      const descriptionId = useDomId(`pm-${kind}-description`);
      return h(
        Modal,
        { titleId, descriptionId, busy, onCancel, focusKey, fallbackFocusRefs },
        h('h2', { id: titleId, className: 'pm-dialog-title' }, title),
        h('p', { id: descriptionId, className: 'pm-dialog-text' }, body),
        errorKey ? h('p', { className: 'pm-dialog-error', role: 'alert' }, t(errorKey)) : null,
        h(
          'div',
          { className: 'pm-dialog-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-secondary',
              onClick: onCancel,
              disabled: busy,
              'data-autofocus': 'true',
            },
            t('modal.cancel'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-danger',
              onClick: onConfirm,
              disabled: busy,
              'aria-busy': busy ? 'true' : undefined,
            },
            busy ? busyLabel : confirmLabel,
          ),
        ),
      );
    }

    function ServiceCard({ t, service, now, disabled, onStop }) {
      const titleId = useDomId('pm-service-title');
      const project = displayProject(service.projectName, t);
      const url = trimmedText(service.url);
      const href = safeHttpUrl(url);
      const extraPorts = extraPortsOf(service);
      const startedAt =
        typeof service.startedAt === 'number' && Number.isFinite(service.startedAt)
          ? service.startedAt
          : NaN;
      const memory = formatMemory(service.memoryMb, t);
      const uptime = formatDuration(Number.isFinite(startedAt) ? now - startedAt : NaN, t);
      const detail = isRecord(service.detail) ? service.detail : {};
      const cwd = trimmedText(detail.cwd) || t('value.unknown');
      const command = trimmedText(detail.command) || t('value.unknown');
      const framework = t(frameworkCopyKey(service.framework));
      const sourceKey = sourceCopyKey(service.source);
      const source = t(sourceKey);
      const sourceClass =
        sourceKey === 'source.managed' ? 'pm-source pm-source-managed' : 'pm-source pm-source-external';

      return h(
        'article',
        { className: 'pm-card', 'aria-labelledby': titleId },
        h(
          'div',
          { className: 'pm-card-head' },
          h(
            'div',
            { className: 'pm-card-title-group' },
            h('h3', { id: titleId, className: 'pm-card-title' }, project),
            h('p', { className: 'pm-card-kind' }, framework),
          ),
          h('span', { className: sourceClass }, source),
        ),
        url
          ? href
            ? h(
                'a',
                {
                  className: 'pm-url',
                  href,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                },
                url,
              )
            : h('span', { className: 'pm-url pm-url-unknown' }, url)
          : h('p', { className: 'pm-url pm-url-unknown' }, t('value.unknown')),
        extraPorts.length > 0
          ? h(
              'p',
              { className: 'pm-extra-ports' },
              t(pluralKey('card.extraPorts', extraPorts.length), {
                ports: extraPorts.join(' · '),
              }),
            )
          : null,
        h(
          'dl',
          { className: 'pm-facts' },
          h(
            'div',
            { className: 'pm-fact' },
            h('dt', null, t('card.memoryLabel')),
            h('dd', null, memory),
          ),
          h(
            'div',
            { className: 'pm-fact' },
            h('dt', null, t('card.uptimeLabel')),
            h('dd', null, uptime),
          ),
        ),
        h(
          'details',
          { className: 'pm-details' },
          h('summary', { className: 'pm-details-summary' }, t('card.details')),
          h(
            'dl',
            { className: 'pm-detail-list' },
            h(
              'div',
              { className: 'pm-detail' },
              h('dt', null, t('card.cwd')),
              h('dd', null, h('code', { className: 'pm-code' }, cwd)),
            ),
            h(
              'div',
              { className: 'pm-detail' },
              h('dt', null, t('card.command')),
              h('dd', null, h('code', { className: 'pm-code' }, command)),
            ),
          ),
        ),
        h(
          'div',
          { className: 'pm-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-danger-ghost',
              onClick: () => onStop(service),
              disabled,
              'aria-haspopup': 'dialog',
              'aria-label': t('card.stopLabel', { project }),
            },
            t('card.stop'),
          ),
        ),
      );
    }

    function StartingCard({ t, entry, now, disabled, onCancelStart }) {
      const titleId = useDomId('pm-starting-title');
      const project = displayProject(entry.projectName, t);
      const startedAt =
        typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt)
          ? entry.startedAt
          : NaN;
      const logTail = logTailOf(entry.logTail);

      return h(
        'article',
        { className: 'pm-card pm-card-starting', 'aria-labelledby': titleId },
        h(
          'div',
          { className: 'pm-card-head' },
          h(
            'div',
            { className: 'pm-card-title-group' },
            h('h3', { id: titleId, className: 'pm-card-title' }, project),
            h(
              'p',
              { className: 'pm-card-sub' },
              t('starting.started', { time: timeAgo(startedAt, now, t) }),
            ),
          ),
          h('span', { className: 'pm-source pm-source-starting' }, t('section.starting')),
        ),
        h('p', { className: 'pm-starting-note' }, t('starting.pending')),
        logTail ? h(LogTail, { text: logTail, t }) : null,
        h(
          'div',
          { className: 'pm-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-button pm-button-danger-ghost',
              onClick: () => onCancelStart(entry),
              disabled,
              'aria-haspopup': 'dialog',
              'aria-label': t('starting.cancelLabel', { project }),
            },
            t('starting.cancel'),
          ),
        ),
      );
    }

    function RecentCard({ t, entry, now, busy, onRestart, onForget }) {
      const titleId = useDomId('pm-recent-title');
      const reasonId = useDomId('pm-recent-reason');
      const project = displayProject(entry.projectName, t);
      const url = trimmedText(entry.url) || t('value.unknown');
      const recipeId = trimmedText(entry.recipeId);
      const canRestart = entry.canRestart === true;
      const reasonText = t(reasonCopyKey(entry.reason));
      const hasRecipe = entry.hasRecipe !== false;
      const lastUsedAt =
        typeof entry.lastUsedAt === 'number' && Number.isFinite(entry.lastUsedAt)
          ? entry.lastUsedAt
          : NaN;
      const restarting = Boolean(busy && busy.kind === 'restart' && busy.id === recipeId);
      const forgetting = Boolean(busy && busy.kind === 'forget' && busy.id === recipeId);
      const anyBusy = busy !== null;
      const restartState = restartButtonState(canRestart, anyBusy, recipeId);

      const restartButton = h(
        'button',
        {
          type: 'button',
          className: 'pm-button pm-button-primary',
          onClick: () => {
            if (restartState.activatable) onRestart(entry);
          },
          disabled: restartState.disabled,
          'aria-disabled': restartState.ariaDisabled ? 'true' : undefined,
          'aria-describedby': !canRestart ? reasonId : undefined,
          'aria-busy': restarting ? 'true' : undefined,
          'aria-label': t('recent.restartLabel', { project }),
        },
        restarting ? t('recent.restarting') : t('recent.restart'),
      );
      // Keep the unavailable button focusable with aria-disabled, and wrap it
      // only to position the tooltip revealed by hover or keyboard focus.
      const restartControl = canRestart
        ? restartButton
        : h(
            'span',
            {
              className: 'pm-restart-wrap',
            },
            restartButton,
            h(
              'span',
              { id: reasonId, role: 'tooltip', className: 'pm-tooltip' },
              reasonText,
            ),
          );

      return h(
        'article',
        {
          className: 'pm-card pm-recent-card',
          'aria-labelledby': titleId,
          'aria-busy': restarting ? 'true' : undefined,
        },
        h(
          'div',
          { className: 'pm-card-head' },
          h(
            'div',
            { className: 'pm-card-title-group' },
            h('h3', { id: titleId, className: 'pm-card-title' }, project),
            h('p', { className: 'pm-recent-url' }, url),
          ),
        ),
        Number.isFinite(lastUsedAt)
          ? h(
              'p',
              { className: 'pm-card-sub' },
              t('recent.lastUsed', { time: timeAgo(lastUsedAt, now, t) }),
            )
          : null,
        h(
          'div',
          { className: 'pm-card-actions' },
          restartControl,
          hasRecipe
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-button pm-button-secondary',
                  onClick: () => onForget(entry),
                  disabled: anyBusy || recipeId === null,
                  'aria-busy': forgetting ? 'true' : undefined,
                  'aria-label': t('recent.forgetLabel', { project }),
                },
                forgetting ? t('recent.forgetting') : t('recent.forget'),
              )
            : null,
        ),
      );
    }

    function StatusNotice({ status, t, regionRef }) {
      if (!status) return null;
      const tone =
        status.tone === 'success'
          ? 'success'
          : status.tone === 'warning'
            ? 'warning'
            : status.tone === 'error'
              ? 'error'
              : 'info';
      const linkUrl = statusLinkUrl(status);
      // Render the observed URL in a successful restart message as a real
      // link, while keeping every other part of the sentence as plain text.
      const withStatusLink = (text) => {
        if (linkUrl === null) return text;
        const at = text.indexOf(linkUrl);
        if (at === -1) return text;
        return h(
          React.Fragment,
          null,
          text.slice(0, at),
          h(
            'a',
            {
              className: 'pm-status-link',
              href: linkUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
            },
            linkUrl,
          ),
          text.slice(at + linkUrl.length),
        );
      };
      return h(
        'div',
        {
          ref: regionRef,
          tabIndex: -1,
          className: `pm-status pm-status-${tone}`,
          role: tone === 'error' ? 'alert' : 'status',
        },
        h(
          'p',
          { className: 'pm-status-text' },
          withStatusLink(t(status.key, status.params)),
        ),
        (Array.isArray(status.details) ? status.details : []).map((detail, index) =>
          h(
            'p',
            { key: `detail-${index}`, className: 'pm-status-detail' },
            withStatusLink(t(detail.key, detail.params)),
          ),
        ),
        status.detailKey
          ? h('p', { className: 'pm-status-detail' }, t(status.detailKey))
          : null,
        status.logTail ? h(LogTail, { text: status.logTail, t }) : null,
      );
    }

    function PortMasterPage({ t, localeSource }) {
      // Re-render on locale changes; the injected bound `t` reads the active
      // locale at call time, so every label and dialog follows the host locale.
      React.useSyncExternalStore(
        localeSource.subscribe,
        localeSource.getSnapshot,
        localeSource.getSnapshot,
      );

      const [snapshot, setSnapshot] = React.useState(null);
      const [phase, setPhase] = React.useState('loading');
      const [refreshing, setRefreshing] = React.useState(false);
      const [loadError, setLoadError] = React.useState(null);
      const [status, setStatus] = React.useState(null);
      const [busy, setBusy] = React.useState(null);
      const [dialog, setDialog] = React.useState(null);
      const [now, setNow] = React.useState(() => Date.now());

      const mountedRef = React.useRef(false);
      const hasSnapshotRef = React.useRef(false);
      const loadSeqRef = React.useRef(0);
      const loadingRef = React.useRef(false);
      const loadControllerRef = React.useRef(null);
      const controllersRef = React.useRef(null);
      if (controllersRef.current === null) controllersRef.current = new Set();
      const busyRef = React.useRef(null);
      const refreshRef = React.useRef(null);
      const statusRef = React.useRef(null);
      const pageTitleRef = React.useRef(null);
      const dialogFocusFallbacks = [statusRef, pageTitleRef];

      const cancelSnapshotLoad = () => {
        loadSeqRef.current += 1;
        loadingRef.current = false;
        if (loadControllerRef.current) {
          const controller = loadControllerRef.current;
          loadControllerRef.current = null;
          controller.abort();
        }
        setRefreshing(false);
      };

      const storeSnapshot = (raw) => {
        const normalized = normalizeSnapshot(raw);
        if (!normalized) return false;
        hasSnapshotRef.current = true;
        setSnapshot(normalized);
        setPhase('ready');
        setNow(Date.now());
        return true;
      };

      const adoptMutationSnapshot = (raw) => {
        const normalized = normalizeSnapshot(raw);
        if (!normalized) return false;
        // A fresh mutation result supersedes any older in-flight poll.
        loadSeqRef.current += 1;
        loadingRef.current = false;
        if (loadControllerRef.current) {
          const controller = loadControllerRef.current;
          loadControllerRef.current = null;
          controller.abort();
        }
        setRefreshing(false);
        hasSnapshotRef.current = true;
        setSnapshot(normalized);
        setPhase('ready');
        setLoadError(null);
        setNow(Date.now());
        return true;
      };

      const refreshSnapshot = async () => {
        if (!mountedRef.current || loadingRef.current) return;
        loadingRef.current = true;
        const seq = loadSeqRef.current + 1;
        loadSeqRef.current = seq;
        const controller = new AbortController();
        loadControllerRef.current = controller;
        controllersRef.current.add(controller);
        setRefreshing(true);
        if (!hasSnapshotRef.current) setPhase('loading');
        const result = await requestJson('/snapshot', { signal: controller.signal });
        controllersRef.current.delete(controller);
        if (loadControllerRef.current === controller) loadControllerRef.current = null;
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        loadingRef.current = false;
        setRefreshing(false);
        setNow(Date.now());
        if (result.code === 'aborted') return;
        if (result.ok && storeSnapshot(result.snapshot)) {
          setLoadError(null);
          return;
        }
        const key = errorCopyKey(result.ok ? 'unreadable-response' : result.code);
        setLoadError(key);
        if (!hasSnapshotRef.current) setPhase('error');
      };
      refreshRef.current = refreshSnapshot;

      React.useEffect(() => {
        mountedRef.current = true;
        void refreshRef.current();
        const intervalId = window.setInterval(() => {
          if (
            document.visibilityState === 'visible' &&
            !busyRef.current &&
            !loadingRef.current
          ) {
            void refreshRef.current();
          }
        }, POLL_INTERVAL_MS);
        const onVisibilityChange = () => {
          if (
            document.visibilityState === 'visible' &&
            !busyRef.current &&
            !loadingRef.current
          ) {
            void refreshRef.current();
          }
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
          mountedRef.current = false;
          window.clearInterval(intervalId);
          document.removeEventListener('visibilitychange', onVisibilityChange);
          loadSeqRef.current += 1;
          loadingRef.current = false;
          if (loadControllerRef.current) {
            const controller = loadControllerRef.current;
            loadControllerRef.current = null;
            controller.abort();
          }
          for (const controller of controllersRef.current) controller.abort();
          controllersRef.current.clear();
          busyRef.current = null;
        };
      }, []);

      const beginBusy = (token) => {
        if (busyRef.current) return false;
        cancelSnapshotLoad();
        busyRef.current = token;
        setBusy(token);
        return true;
      };

      const endBusy = (token) => {
        if (busyRef.current !== token) return;
        busyRef.current = null;
        setBusy(null);
      };

      const openStopDialog = (service) => {
        if (busyRef.current) return;
        setStatus(null);
        setDialog({ kind: 'stop', service, stage: 'confirm', errorKey: null });
      };

      const openCancelStartDialog = (entry) => {
        if (busyRef.current) return;
        setStatus(null);
        setDialog({ kind: 'cancel-start', entry, errorKey: null });
      };

      const openForgetDialog = (entry) => {
        if (busyRef.current) return;
        setStatus(null);
        setDialog({ kind: 'forget', entry, errorKey: null });
      };

      const closeDialog = () => {
        if (busyRef.current) return;
        setDialog(null);
      };

      const handleManualRefresh = () => {
        if (busyRef.current || loadingRef.current) return;
        void refreshSnapshot();
      };

      const confirmStop = async (service, force) => {
        const targetId = trimmedText(service.targetId);
        if (targetId === null) {
          setDialog((previous) =>
            previous && previous.kind === 'stop'
              ? { ...previous, errorKey: 'error.stale' }
              : previous,
          );
          return;
        }
        const token = { kind: force ? 'force-stop' : 'stop', id: targetId };
        if (!beginBusy(token)) return;
        setDialog((previous) =>
          previous && previous.kind === 'stop'
            ? {
                ...previous,
                errorKey: null,
                ...(force ? { stage: 'force' } : {}),
              }
            : previous,
        );
        const controller = new AbortController();
        controllersRef.current.add(controller);
        const result = await requestJson('/stop', {
          method: 'POST',
          body: force ? { targetId, force: true } : { targetId },
          signal: controller.signal,
        });
        controllersRef.current.delete(controller);
        if (!mountedRef.current) return;
        if (result.code === 'aborted') {
          endBusy(token);
          return;
        }
        const adopted =
          result.snapshot !== undefined ? adoptMutationSnapshot(result.snapshot) : false;
        endBusy(token);
        const project = displayProject(service.projectName, t);

        if (result.ok) {
          setDialog((previous) =>
            previous && previous.kind === 'stop' ? null : previous,
          );
          const restartSaved = result.restartSaved === true;
          const closedSaved = restartSaved === false && result.closedSaved === true;
          setStatus({
            tone: 'success',
            key: restartSaved
              ? 'status.stoppedSaved'
              : closedSaved
                ? 'status.stoppedClosed'
                : 'status.stoppedNotSaved',
            params: { project },
            ...(restartSaved
              ? {}
              : { detailKey: reasonCopyKey(result.restartUnavailableReason) }),
          });
          void refreshSnapshot();
          return;
        }

        if (result.code === 'stale') {
          setDialog((previous) =>
            previous && previous.kind === 'stop' ? null : previous,
          );
          setStatus({ tone: 'info', key: 'status.stale' });
          void refreshSnapshot();
          return;
        }

        if (!force && result.code === 'still-running' && result.canForce === true) {
          setDialog((previous) =>
            previous && previous.kind === 'stop'
              ? { ...previous, stage: 'force', errorKey: null }
              : previous,
          );
          if (!adopted) void refreshSnapshot();
          return;
        }

        let errorKey;
        if (result.code === 'still-running') {
          errorKey = force ? 'error.stillRunningForce' : 'error.stillRunningNoForce';
        } else {
          errorKey = errorCopyKey(result.code);
        }
        setDialog((previous) =>
          previous && previous.kind === 'stop'
            ? { ...previous, errorKey }
            : previous,
        );
        if (!adopted) void refreshSnapshot();
      };

      const confirmRestart = async (entry) => {
        const recipeId = trimmedText(entry.recipeId);
        if (recipeId === null) return;
        const token = { kind: 'restart', id: recipeId };
        if (!beginBusy(token)) return;
        setStatus(null);
        const controller = new AbortController();
        controllersRef.current.add(controller);
        const result = await requestJson('/restart', {
          method: 'POST',
          body: { recipeId },
          signal: controller.signal,
        });
        controllersRef.current.delete(controller);
        if (!mountedRef.current) return;
        if (result.code === 'aborted') {
          endBusy(token);
          return;
        }
        const adopted =
          result.snapshot !== undefined ? adoptMutationSnapshot(result.snapshot) : false;
        endBusy(token);

        if (result.ok) {
          setStatus(restartSuccessStatus(result, entry.port));
          void refreshSnapshot();
          return;
        }

        if (result.code === 'stale') {
          setStatus({ tone: 'info', key: 'status.stale' });
          void refreshSnapshot();
          return;
        }

        const logTail = logTailOf(result.logTail);
        if (result.code === 'startup-timeout') {
          setStatus({ tone: 'info', key: 'status.restartStarting', logTail });
          void refreshSnapshot();
          return;
        }

        // Any other error code stays an error even when the controller marks
        // the process stillRunning (for example scan-failed). Keep its log tail.
        setStatus({
          tone: 'error',
          key: errorCopyKey(result.code),
          logTail,
        });
        if (!adopted) void refreshSnapshot();
      };

      const confirmForget = async (entry) => {
        const recipeId = trimmedText(entry.recipeId);
        if (recipeId === null) return;
        const token = { kind: 'forget', id: recipeId };
        if (!beginBusy(token)) return;
        setDialog((previous) =>
          previous && previous.kind === 'forget'
            ? { ...previous, errorKey: null }
            : previous,
        );
        const controller = new AbortController();
        controllersRef.current.add(controller);
        const result = await requestJson('/forget', {
          method: 'POST',
          body: { recipeId },
          signal: controller.signal,
        });
        controllersRef.current.delete(controller);
        if (!mountedRef.current) return;
        if (result.code === 'aborted') {
          endBusy(token);
          return;
        }
        const adopted =
          result.snapshot !== undefined ? adoptMutationSnapshot(result.snapshot) : false;
        endBusy(token);
        const project = displayProject(entry.projectName, t);

        if (result.ok) {
          setDialog((previous) =>
            previous && previous.kind === 'forget' ? null : previous,
          );
          setStatus({ tone: 'success', key: 'status.forgot', params: { project } });
          void refreshSnapshot();
          return;
        }

        if (result.code === 'stale' || result.code === 'recipe-not-found') {
          setDialog((previous) =>
            previous && previous.kind === 'forget' ? null : previous,
          );
          setStatus({
            tone: 'info',
            key: result.code === 'stale' ? 'status.stale' : 'status.forgetGone',
          });
          void refreshSnapshot();
          return;
        }

        setDialog((previous) =>
          previous && previous.kind === 'forget'
            ? { ...previous, errorKey: errorCopyKey(result.code) }
            : previous,
        );
        if (!adopted) void refreshSnapshot();
      };

      const confirmCancelStart = async (entry) => {
        const recipeId = trimmedText(entry.recipeId);
        if (recipeId === null) return;
        const token = { kind: 'cancel-start', id: recipeId };
        if (!beginBusy(token)) return;
        setDialog((previous) =>
          previous && previous.kind === 'cancel-start'
            ? { ...previous, errorKey: null }
            : previous,
        );
        const controller = new AbortController();
        controllersRef.current.add(controller);
        const result = await requestJson('/cancel-start', {
          method: 'POST',
          body: { recipeId },
          signal: controller.signal,
        });
        controllersRef.current.delete(controller);
        if (!mountedRef.current) return;
        if (result.code === 'aborted') {
          endBusy(token);
          return;
        }
        const adopted =
          result.snapshot !== undefined ? adoptMutationSnapshot(result.snapshot) : false;
        endBusy(token);
        const project = displayProject(entry.projectName, t);

        if (result.ok) {
          setDialog((previous) =>
            previous && previous.kind === 'cancel-start' ? null : previous,
          );
          setStatus({ tone: 'success', key: 'status.cancelStartDone', params: { project } });
          void refreshSnapshot();
          return;
        }

        if (result.code === 'stale') {
          setDialog((previous) =>
            previous && previous.kind === 'cancel-start' ? null : previous,
          );
          setStatus({ tone: 'info', key: 'status.stale' });
          void refreshSnapshot();
          return;
        }

        if (result.code === 'not-running') {
          setDialog((previous) =>
            previous && previous.kind === 'cancel-start' ? null : previous,
          );
          setStatus({ tone: 'info', key: 'status.cancelStartGone' });
          void refreshSnapshot();
          return;
        }

        setDialog((previous) =>
          previous && previous.kind === 'cancel-start'
            ? { ...previous, errorKey: errorCopyKey(result.code) }
            : previous,
        );
        if (!adopted) void refreshSnapshot();
      };

      const pageTitleId = useDomId('pm-page-title');
      const startingTitleId = useDomId('pm-starting-title');
      const recentTitleId = useDomId('pm-recent-title');

      const services = snapshot ? snapshot.services : [];
      const starting = snapshot ? snapshot.starting : [];
      const recent = snapshot ? snapshot.recent : [];
      const warnings = snapshot ? snapshot.warnings : [];
      const ignoredCount = snapshot ? snapshot.ignoredCount : 0;
      const scannedAt = snapshot ? snapshot.scannedAt : null;
      const scanLabel =
        scannedAt === null
          ? t('header.notScanned')
          : t('header.lastScanned', { time: timeAgo(scannedAt, now, t) });
      const anyBusy = busy !== null;
      const refreshDisabled = anyBusy || refreshing;

      let modal = null;
      if (dialog && dialog.kind === 'stop') {
        modal = h(StopDialog, {
          key: 'stop',
          t,
          dialog,
          now,
          busy: anyBusy,
          focusKey: `${dialog.stage}:${dialog.errorKey || 'idle'}`,
          fallbackFocusRefs: dialogFocusFallbacks,
          onCancel: closeDialog,
          onConfirm: () => confirmStop(dialog.service, false),
          onForce: () => confirmStop(dialog.service, true),
        });
      } else if (dialog && dialog.kind === 'cancel-start') {
        modal = h(ConfirmDialog, {
          key: 'cancel-start',
          t,
          kind: 'cancel-start',
          title: t('cancelStart.title', { project: displayProject(dialog.entry.projectName, t) }),
          body: t('cancelStart.body'),
          confirmLabel: t('cancelStart.confirm'),
          busyLabel: t('cancelStart.busy'),
          busy: anyBusy,
          errorKey: dialog.errorKey,
          focusKey: `cancel-start:${dialog.errorKey || 'idle'}`,
          fallbackFocusRefs: dialogFocusFallbacks,
          onCancel: closeDialog,
          onConfirm: () => confirmCancelStart(dialog.entry),
        });
      } else if (dialog && dialog.kind === 'forget') {
        modal = h(ConfirmDialog, {
          key: 'forget',
          t,
          kind: 'forget',
          title: t('forget.title', { project: displayProject(dialog.entry.projectName, t) }),
          body: t('forget.body'),
          confirmLabel: t('forget.confirm'),
          busyLabel: t('forget.busy'),
          busy: anyBusy,
          errorKey: dialog.errorKey,
          focusKey: `forget:${dialog.errorKey || 'idle'}`,
          fallbackFocusRefs: dialogFocusFallbacks,
          onCancel: closeDialog,
          onConfirm: () => confirmForget(dialog.entry),
        });
      }

      return h(
        'div',
        { className: 'port-master' },
        h('style', { 'data-port-master-style': '' }, PAGE_CSS),
        h(
          'div',
          { className: 'pm-shell', 'aria-hidden': dialog ? true : undefined },
          h(
            'header',
            { className: 'pm-header' },
            h(
              'div',
              { className: 'pm-heading' },
              h(
                'h1',
                { id: pageTitleId, ref: pageTitleRef, tabIndex: -1, className: 'pm-title' },
                t('page.title'),
              ),
              h('p', { className: 'pm-scan' }, scanLabel),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pm-button pm-button-secondary pm-refresh',
                onClick: handleManualRefresh,
                disabled: refreshDisabled,
                'aria-busy': refreshing ? 'true' : undefined,
              },
              refreshing ? t('header.refreshing') : t('header.refresh'),
            ),
          ),
          !snapshot
            ? phase === 'error'
              ? h(
                  'section',
                  { className: 'pm-state pm-state-error', role: 'alert' },
                  h('h2', { className: 'pm-state-title' }, t('loadError.title')),
                  h('p', { className: 'pm-state-text' }, t(loadError || 'error.generic')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-button pm-button-primary',
                      onClick: handleManualRefresh,
                      disabled: refreshing,
                      'aria-busy': refreshing ? 'true' : undefined,
                    },
                    refreshing ? t('header.refreshing') : t('loadError.retry'),
                  ),
                )
              : h(
                  'div',
                  { className: 'pm-state pm-state-loading', role: 'status', 'aria-busy': 'true' },
                  h('span', { className: 'pm-loading-dot', 'aria-hidden': true }),
                  h('p', { className: 'pm-state-text' }, t('initial.loading')),
                )
            : h(
                React.Fragment,
                null,
                loadError
                  ? h(
                      'div',
                      { className: 'pm-status pm-status-error', role: 'status' },
                      h('p', { className: 'pm-status-text' }, t('loadError.background')),
                      h('p', { className: 'pm-status-text' }, t(loadError)),
                    )
                  : null,
                h(StatusNotice, { status, t, regionRef: statusRef }),
                ignoredCount > 0
                  ? h(
                      'p',
                      { className: 'pm-ignored' },
                      t(pluralKey('header.ignored', ignoredCount), { count: ignoredCount }),
                    )
                  : null,
                warnings.length > 0
                  ? h(
                      'section',
                      { className: 'pm-notices', 'aria-label': t('section.warnings') },
                      h(
                        'ul',
                        { className: 'pm-notice-list' },
                        warnings.map((warning, index) =>
                          h(
                            'li',
                            { key: `warning-${index}`, className: 'pm-notice' },
                            t(warningCopyKey(warning.code)),
                          ),
                        ),
                      ),
                    )
                  : null,
                h(
                  'section',
                  { 'aria-labelledby': pageTitleId },
                  services.length === 0
                    ? h(
                        'div',
                        { className: 'pm-empty' },
                        h('p', { className: 'pm-empty-title' }, t('services.empty.title')),
                        h('p', { className: 'pm-empty-hint' }, t('services.empty.hint')),
                      )
                    : h(
                        'div',
                        { className: 'pm-grid' },
                        services.map((service, index) =>
                          h(ServiceCard, {
                            key: trimmedText(service.targetId) || `service-${index}`,
                            t,
                            service,
                            now,
                            disabled: anyBusy,
                            onStop: openStopDialog,
                          }),
                        ),
                      ),
                ),
                starting.length > 0
                  ? h(
                      'section',
                      { className: 'pm-section', 'aria-labelledby': startingTitleId },
                      h(
                        'div',
                        { className: 'pm-section-head' },
                        h(
                          'h2',
                          { id: startingTitleId, className: 'pm-section-title' },
                          t('section.starting'),
                        ),
                        h('span', { className: 'pm-count' }, String(starting.length)),
                      ),
                      h(
                        'div',
                        { className: 'pm-list' },
                        starting.map((entry, index) =>
                          h(StartingCard, {
                            key: trimmedText(entry.recipeId) || `starting-${index}`,
                            t,
                            entry,
                            now,
                            disabled: anyBusy,
                            onCancelStart: openCancelStartDialog,
                          }),
                        ),
                      ),
                    )
                  : null,
                h(
                  'section',
                  { className: 'pm-section', 'aria-labelledby': recentTitleId },
                  h(
                    'div',
                    { className: 'pm-section-head' },
                    h(
                      'h2',
                      { id: recentTitleId, className: 'pm-section-title' },
                      t('section.recent'),
                    ),
                    recent.length > 0
                      ? h('span', { className: 'pm-count' }, String(recent.length))
                      : null,
                  ),
                  recent.length === 0
                    ? h('p', { className: 'pm-empty pm-empty-compact' }, t('recent.empty'))
                    : h(
                        'div',
                        { className: 'pm-list' },
                        recent.map((entry, index) =>
                          h(RecentCard, {
                            key: trimmedText(entry.recipeId) || `recent-${index}`,
                            t,
                            entry,
                            now,
                            busy,
                            onRestart: confirmRestart,
                            onForget: openForgetDialog,
                          }),
                        ),
                      ),
                ),
              ),
        ),
        modal,
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposeZh = ctx.locale.register('port-master', 'zh', DICT_ZH);
          const disposeEn = ctx.locale.register('port-master', 'en', DICT_EN);
          return () => {
            disposeZh();
            disposeEn();
          };
        }, 'port-master: dictionaries');

        const t = ctx.locale.bind('port-master');
        const localeSource = {
          subscribe: (onChange) => ctx.locale.subscribe(onChange),
          getSnapshot: () => ctx.locale.getSnapshot().revision,
        };

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: 'port-master',
                  order: 40,
                  label: () => t('nav.label'),
                },
                PortMasterIcon,
              ),
            ),
          'port-master: sidebar entry',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('main', () =>
              ctx.slots.register(
                {
                  name: 'main',
                  key: 'port-master',
                  inject: () => ({ t, localeSource }),
                },
                PortMasterPage,
              ),
            ),
          'port-master: main page',
        );
      },
    };
  },
});
