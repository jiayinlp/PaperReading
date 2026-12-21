import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestLocale, translate } from '../public/localization.js';
import { readCitation, readCitations } from './citations.js';
import { localizeDiagnostic } from './diagnostics.js';
import { Discovery } from './discovery.js';
import { Importer } from './importer.js';
import { Library } from './library.js';
import { createModelProvider } from './model-provider.js';
import { saveProfile, savedProfile, signals, snapshot } from './profile.js';
import { recommendations } from './recommendations.js';
import { Research } from './research.js';
import { AppError, cleanError, paperTitleKey, requireValue } from './util.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/localization.js', ['localization.js', 'text/javascript; charset=utf-8']],
  ['/locales/en.js', ['locales/en.js', 'text/javascript; charset=utf-8']],
  ['/locales/zh-CN.js', ['locales/zh-CN.js', 'text/javascript; charset=utf-8']],
  ['/locales/pdfjs.json', ['locales/pdfjs.json', 'application/json; charset=utf-8']],
  ['/locales/pdfjs.zh-CN.ftl', ['locales/pdfjs.zh-CN.ftl', 'text/plain; charset=utf-8']],
  ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
  ['/rich-text.js', ['rich-text.js', 'text/javascript; charset=utf-8']],
  ['/node_modules/marked/lib/marked.esm.js', ['marked/lib/marked.esm.js', 'text/javascript', 'node_modules']],
  ['/node_modules/katex/dist/katex.mjs', ['katex/dist/katex.mjs', 'text/javascript', 'node_modules']],
  ['/katex/katex.min.css', ['katex.min.css', 'text/css', 'node_modules/katex/dist']],
  ['/calendar.js', ['calendar.js', 'text/javascript; charset=utf-8']],
  ['/personal.js', ['personal.js', 'text/javascript; charset=utf-8']],
  ['/chat-history.js', ['chat-history.js', 'text/javascript; charset=utf-8']],
  ['/review.js', ['review.js', 'text/javascript; charset=utf-8']],
  ['/summary-board.js', ['summary-board.js', 'text/javascript; charset=utf-8']],
  ['/daily-discovery.js', ['daily-discovery.js', 'text/javascript; charset=utf-8']],
  ['/pdf-reader.js', ['pdf-reader.js', 'text/javascript; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);
const mathFont = /^\/katex\/(fonts\/KaTeX_[\w-]+\.(woff2?|ttf))$/;
const pdfVendor = /^\/pdfjs\/((?:build|web|web\/images|cmaps|standard_fonts|wasm|iccs)\/[\w.-]+\.(mjs|js|css|ttf|pfb|bcmap|wasm|svg|png|gif|icc))$/;
const pdfVendorTypes = {
  mjs: 'text/javascript', js: 'text/javascript', css: 'text/css', wasm: 'application/wasm',
  svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', ttf: 'font/ttf',
};

function translateDiagnostics(key, value) {
  if ((key === 'error' || key === 'summaryError') && typeof value === 'string') return localizeDiagnostic(value);
  if (key === 'warnings' && Array.isArray(value)) return value.map(item => typeof item === 'string' ? localizeDiagnostic(item) : item);
  return value;
}

function send(res, language, value, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Language': language,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value, language === 'en' ? translateDiagnostics : null));
}

async function body(req) {
  requireValue(String(req.headers['content-type'] || '').split(';')[0].toLowerCase() === 'application/json', '请使用 JSON 请求。', 415);
  const pieces = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireValue(size <= 1024 ** 2, '请求内容太大。', 413);
    pieces.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(pieces).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new AppError('请求格式有误。');
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function id(value) {
  requireValue(typeof value === 'string' && uuid.test(value), '标识格式有误。');
  return value;
}
function optionalId(value) { return value == null || value === '' ? null : id(value); }

function selected(value) {
  requireValue(Array.isArray(value) && value.length > 0 && value.length <= 10_000, '请选择要操作的论文。');
  return [...new Set(value.map(id))];
}

function choiceParams({ model, fast, effort }) {
  requireValue(model == null || typeof model === 'string', '模型选择有误。');
  requireValue(fast == null || typeof fast === 'boolean', 'Fast 设置有误。');
  requireValue(effort == null || (typeof effort === 'string' && effort.length > 0 && effort.length <= 64), '思考强度设置有误。');
  return { model, fast, effort };
}

function optionalText(value, limit, message) {
  requireValue(value == null || (typeof value === 'string' && value.length <= limit), message);
  return value?.trim() || '';
}

function discoverySettings({ topic, target = 5, insights = false, ...settings }, language) {
  requireValue(typeof insights === 'boolean', '请求格式有误。');
  requireValue(Number.isInteger(target) && target >= 1 && target <= 10, '每次请选择收录 1 至 10 篇。');
  return { insights, topic: optionalText(topic, 300, '调研主题最多 300 字。'), target, language, ...choiceParams(settings) };
}

function localRequest(req) {
  const port = req.socket.localPort;
  const origins = ['127.0.0.1', 'localhost'].map(host => port === 80 ? host : host + ':' + port);
  requireValue(origins.includes(req.headers.host), '请通过本地应用地址访问。', 403);
  requireValue(!req.headers.origin || req.headers.origin === 'http://' + req.headers.host, '请通过本地应用发送请求。', 403);
  const site = req.headers['sec-fetch-site'];
  requireValue(!site || site === 'none' || site === 'same-origin', '请通过本地应用发送请求。', 403);
}

async function serveAsset(req, res, file, contentType, directory = 'public') {
  const content = await readFile(join(root, directory, file)).catch(error => {
    if (error.code === 'ENOENT') throw new AppError('找不到请求的文件。', 404);
    throw error;
  });
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; font-src 'self' data: blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  res.end(req.method === 'HEAD' ? undefined : content);
}

async function servePdf(req, res, { path, title }, download) {
  const { size } = await stat(path).catch(() => { throw new AppError('本地 PDF 文件找不到了。', 404); });
  const name = encodeURIComponent(title.slice(0, 110) + '.pdf').replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
  const headers = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="paper.pdf"; filename*=UTF-8\'\'' + name,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0, end = size - 1;
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
  }
  if (req.headers.range && (!range || !(range[1] || range[2]) || start > end || start >= size)) {
    res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
    res.end();
    return;
  }
  if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') res.end();
  else {
    const stream = createReadStream(path, { start, end });
    stream.on('error', error => res.destroy(error));
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}

export function makeApp({ directory = resolve(process.env.PAPERREADING_DATA || join(root, '.paperreading')),
  timezone = process.env.PAPERREADING_TIMEZONE || 'Asia/Shanghai',
  generationConcurrency = Number(process.env.PAPERREADING_GENERATION_CONCURRENCY ?? 2),
  provider: suppliedProvider, codex: suppliedCodex, importer: importOptions, discovery: discoveryOptions } = {}) {
  // Check the configured timezone before starting the server.
  new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  requireValue(generationConcurrency === 1 || generationConcurrency === 2, '生成并发数需要是 1 或 2。');
  const provider = suppliedProvider || suppliedCodex || createModelProvider(directory);
  const library = new Library(directory);
  const research = new Research(library, provider, generationConcurrency);
  const importer = new Importer(library, importOptions);
  const discovery = new Discovery(library, importer, research, timezone, discoveryOptions);
  research.initialize();

  const server = createServer(async (req, res) => {
    const language = requestLocale(req.headers['accept-language']);
    const respond = (value, status) => send(res, language, value, status);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      localRequest(req);
      const url = new URL(req.url, 'http://' + req.headers.host);
      const route = url.pathname;
      const read = req.method === 'GET' || req.method === 'HEAD';
      const post = req.method === 'POST';
      const patch = req.method === 'PATCH';
      const parts = route.split('/').slice(2);

      if (read && assets.has(route)) return await serveAsset(req, res, ...assets.get(route));
      const font = read && route.match(mathFont);
      if (font) return await serveAsset(req, res, font[1], 'font/' + font[2], 'node_modules/katex/dist');
      const vendor = read && route.match(pdfVendor);
      if (vendor) return await serveAsset(req, res, vendor[1], pdfVendorTypes[vendor[2]] || 'application/octet-stream', 'node_modules/pdfjs-dist');
      if (read && route === '/api/library') return respond({ timezone, ...library.list() });
      if (read && route === '/api/profile') {
        const { counts, suggestions } = signals(library);
        const profile = savedProfile(library);
        return respond({ ...profile, key: snapshot(profile)?.key ?? null, counts, suggestions, draft: library.latestDraft() });
      }
      if (patch && route === '/api/profile') return respond(saveProfile(library, await body(req)));
      if (post && route === '/api/profile/draft') {
        const { includeNotes = false, ...settings } = await body(req);
        requireValue(typeof includeNotes === 'boolean', '请求格式有误。');
        return respond(await research.draftProfile({ ...choiceParams(settings), language }, includeNotes), 202);
      }
      if (read && route === '/api/recommendations') return respond(recommendations(library));
      if (post && route === '/api/insights') {
        const { ids, profileKey, ...settings } = await body(req);
        return respond(await research.interpret(selected(ids), { ...choiceParams(settings), language }, profileKey), 202);
      }
      if (read && route === '/api/models') return respond(await research.catalog(url.searchParams.get('refresh') === '1'));
      if (read && route === '/api/discoveries') return respond(discovery.dashboard());
      if (post && route === '/api/discoveries') {
        return respond(await discovery.start(discoverySettings(await body(req), language)), 202);
      }
      if (patch && route === '/api/discoveries/schedule') {
        const { enabled, time, ...settings } = await body(req);
        requireValue(typeof enabled === 'boolean', '请选择开启或暂停定时调研。');
        return respond(await discovery.saveSchedule(enabled ? { enabled, time, ...discoverySettings(settings, language) } : { enabled }));
      }
      if (parts[0] === 'discoveries' && parts[1]) {
        const runId = id(parts[1]);
        if (read && parts.length === 2) return respond(discovery.run(runId));
        if (post && parts.length === 3 && parts[2] === 'resume') return respond(discovery.resume(runId), 202);
      }
      if (post && route === '/api/papers/import') {
        const { link, folderId, expectedTitle } = await body(req);
        requireValue(expectedTitle == null || (paperTitleKey(expectedTitle) && expectedTitle.length <= 600), '论文标题格式有误。');
        const result = await importer.add(link, optionalId(folderId), expectedTitle);
        return respond(result, result.existing ? 200 : 201);
      }
      if (post && route === '/api/papers/place') {
        const { ids, mode, folderId, source = 'all' } = await body(req);
        return respond(library.place(selected(ids), mode, optionalId(folderId), ['all', 'unfiled'].includes(source) ? source : id(source)));
      }
      if (parts[0] === 'papers' && parts[1]) {
        const paperId = id(parts[1]);
        if (read && parts.length === 2) return respond(library.paper(paperId));
        if (patch && parts.length === 2) return respond(library.editPaper(paperId, await body(req)));
        if (patch && parts[2] === 'reaction' && parts.length === 3) {
          const { reaction, note } = await body(req);
          return respond(library.setReaction(paperId, reaction, note));
        }
        if (read && parts[2] === 'pdf' && parts.length === 3) {
          return await servePdf(req, res, library.pdf(paperId), url.searchParams.has('download'));
        }
        if (parts[2] === 'annotations') {
          if (read && parts.length === 3) return respond(library.annotations(paperId));
          if (post && parts.length === 3) return respond(library.saveAnnotation(paperId, readCitation(await body(req))), 201);
          if (patch && parts.length === 4) {
            const { note } = await body(req);
            requireValue(typeof note === 'string' && note.length <= 4000, '每条批注最多 4,000 字。');
            return respond(library.editAnnotation(paperId, id(parts[3]), note.trim()));
          }
          if (req.method === 'DELETE' && parts.length === 4) {
            library.removeAnnotation(paperId, id(parts[3]));
            return respond({ removed: true });
          }
        }
        if (parts[2] === 'sessions' && parts.length === 3) {
          library.paper(paperId);
          if (read) return respond(library.sessions(paperId).map(({ threadId, contextKey, ...session }) => session));
          if (post) return respond(research.conversation(library.saveSession(paperId, translate(language, 'chat.newSession')).id), 201);
        }
      }
      if (post && route === '/api/folders') {
        const { name, parentId } = await body(req);
        return respond(library.saveFolder({ name, parentId: optionalId(parentId) }), 201);
      }
      if (patch && parts[0] === 'folders' && parts.length === 2) {
        return respond(library.saveFolder(await body(req), id(parts[1])));
      }
      if (post && route === '/api/summaries') {
        const { ids: values, regenerate, profileKey, ...settings } = await body(req);
        const options = { ...choiceParams(settings), language };
        const ids = selected(values);
        const expected = Object.create(null);
        if (regenerate != null) {
          requireValue(regenerate.confirmed === true && ids.length === 1, '请明确确认重新生成这篇论文的总结。');
          expected[ids[0]] = id(regenerate.summaryId);
        }
        const comment = optionalText(regenerate?.comment, 4000, '重跑评语最多 4,000 字。');
        return respond(await research.summarize(ids, options, expected, comment, profileKey), 202);
      }
      if (patch && route === '/api/summaries/speed') {
        const { ids, fast } = await body(req);
        requireValue(typeof fast === 'boolean', '请选择标准或 Fast。');
        return respond(await research.setSummarySpeed(selected(ids), fast));
      }
      if (post && route === '/api/summaries/status') {
        return respond(library.summaryStatuses(selected((await body(req)).ids)));
      }
      if (read && route === '/api/summary-board') {
        const status = url.searchParams.get('status') || 'all';
        const kind = url.searchParams.get('kind') || 'all';
        const page = Number(url.searchParams.get('page') || 1);
        requireValue(['all', 'active', 'queued', 'running', 'completed', 'failed'].includes(status), '任务状态有误。');
        requireValue(['all', 'paper', 'synthesis', 'personal'].includes(kind) && Number.isInteger(page) && page >= 1 && page <= 100_000,
          '任务筛选参数有误。');
        return respond(library.summaryBoard({ status, kind, page, language }));
      }
      if (post && parts[0] === 'summary-jobs' && parts.length === 3 && ['retry', 'rerun'].includes(parts[2])) {
        const action = parts[2];
        const jobId = id(parts[1]);
        if (action === 'retry') return respond(await research.repeatSummary(jobId, action, {}), 202);
        const { confirmed, resultId, comment, ...settings } = await body(req);
        requireValue(confirmed === true, '请确认重跑这个总结任务。');
        return respond(await research.repeatSummary(jobId, action, { expected: id(resultId), language,
          settings: choiceParams(settings), comment: optionalText(comment, 4000, '重跑评语最多 4,000 字。') }), 202);
      }
      if (post && route === '/api/syntheses') {
        const { ids: values, focus, mode = 'overview', screenId, screenResultId, profileKey, ...settings } = await body(req);
        const ids = selected(values);
        requireValue(['overview', 'screen', 'deep'].includes(mode), '归纳方式有误。');
        requireValue(ids.length >= 2 && ids.length <= 80, '每次请选择 2 至 80 篇论文。');
        return respond(await research.synthesize(ids, optionalText(focus, 1000, '归纳重点最多 1,000 字。'),
          { ...choiceParams(settings), language }, { mode, profileKey, screenId: mode === 'deep' ? id(screenId) : null,
            screenResultId: mode === 'deep' ? id(screenResultId) : null }), 202);
      }
      if (read && parts[0] === 'syntheses' && parts.length === 2) return respond(library.synthesis(id(parts[1])));
      if (read && route === '/api/sessions') {
        const page = Number(url.searchParams.get('page') || 1);
        requireValue(Number.isInteger(page) && page >= 1 && page <= 100_000, '请求格式有误。');
        const query = optionalText(url.searchParams.get('q'), 200, '搜索词最多 200 字。');
        return respond(library.chatHistory({ query, page, paperId: optionalId(url.searchParams.get('paperId')) }));
      }
      if (parts[0] === 'sessions' && parts[1]) {
        const sessionId = id(parts[1]);
        if (read && parts.length === 2) return respond(research.conversation(sessionId));
        if (patch && parts.length === 2) {
          const { title } = await body(req);
          library.renameSession(sessionId, title);
          return respond(research.conversation(sessionId));
        }
        if (post && parts.length === 3) {
          if (parts[2] === 'reload') return respond(await research.reloadSession(sessionId));
          if (parts[2] === 'stop') return respond(await research.stopChat(sessionId));
          if (parts[2] === 'fork') {
            const { through } = await body(req);
            const session = await research.forkSession(sessionId, optionalId(through), language);
            return respond(research.conversation(session.id), 201);
          }
          if (parts[2] === 'turns') {
            const { requestId, question = '', citations: values, ...settings } = await body(req);
            const options = choiceParams(settings);
            const citations = readCitations(values);
            requireValue(typeof question === 'string' && question.length <= 16_000 && (question.trim() || citations.length),
              '请输入问题或附上 PDF 引用。');
            const quoteQuestion = language === 'en' ? 'Explain each quoted passage and respond to the questions in the notes.' :
              '请逐条解读这些引用，并回应批注里的问题。';
            return respond(await research.chat(sessionId, { id: id(requestId),
              question: question.trim() || quoteQuestion, citations, ...options }), 202);
          }
        }
      }
      throw new AppError('找不到请求的页面。', 404);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (!(error instanceof AppError) && !error.code) console.error(error);
      respond({ error: cleanError(error) }, error.status || 500);
    }
  });

  async function close() {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await discovery.close();
    await research.close();
    library.close();
  }
  return { server, library, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PAPERREADING_PORT || 4317);
  requireValue(Number.isInteger(port) && port > 0 && port < 65536, 'PAPERREADING_PORT 需要是有效端口。');
  const app = makeApp();
  app.server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? '端口 ' + port + ' 已被占用。可用 PAPERREADING_PORT 指定另一端口。' : error.message);
    process.exit(1);
  });
  app.server.listen(port, '127.0.0.1', () => console.log('PaperReading is ready at http://127.0.0.1:' + port));
  const stop = () => app.close().finally(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
