import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Codex } from './codex.js';
import { AppError, json, label, requireValue } from './util.js';

const apiProviders = {
  openai: { url: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY' },
  anthropic: { url: 'https://api.anthropic.com/v1', key: 'ANTHROPIC_API_KEY' },
};
const effortLevels = {
  openai: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
};

export function modelSource(model) {
  return /^(openai|anthropic|claude):/.exec(model)?.[1] || 'codex';
}

function readModels(source, value) {
  const input = value?.trim() || (source === 'claude' ? 'sonnet' : '');
  const specs = input.startsWith('[') ? json(input, null) : input.split(',').map(id => ({ id: id.trim() }));
  requireValue(Array.isArray(specs) && specs.length > 0 && specs.length <= 50, '请在 PAPERREADING_MODELS 设置模型列表。');
  const models = specs.map((spec, index) => {
    const { id, name, efforts = [], defaultEffort = null, fastTier = null } = spec ?? {};
    requireValue(typeof id === 'string' && /^[a-z0-9][\w./:@+-]{0,191}$/i.test(id),
      'PAPERREADING_MODELS 中有无效模型编号。');
    requireValue(Array.isArray(efforts) && efforts.every(effort => effortLevels[source].includes(effort)) &&
      (defaultEffort === null || efforts.includes(defaultEffort)), 'PAPERREADING_MODELS 中有无效思考强度。');
    const tiers = source === 'openai' ? ['fast', 'priority'] : ['fast'];
    requireValue(fastTier === null || tiers.includes(fastTier), 'PAPERREADING_MODELS 中有无效 Fast 设置。');
    return { id: source + ':' + id, name: label(name) || id, default: index === 0,
      supportedReasoningEfforts: [...new Set(efforts)].map(reasoningEffort => ({ reasoningEffort })),
      defaultReasoningEffort: defaultEffort, fastTier };
  });
  requireValue(new Set(models.map(model => model.id)).size === models.length, 'PAPERREADING_MODELS 中有重复编号。');
  return models;
}

class TextProvider {
  constructor(id, models, request, check) {
    this.id = id;
    this.models = models;
    this.stateless = true;
    this.request = request;
    this.check = check;
    this.requests = new Map();
  }

  async catalog() {
    await this.check?.();
    return { models: this.models, auth: this.id === 'claude' ? 'available' : 'configured', syncedAt: new Date().toISOString() };
  }

  async generate(_threadId, input, choice, { requestId, schema, instructions, history = [], onStart }) {
    const model = this.models.find(item => item.id === choice.model);
    requireValue(model, '该模型已从 PAPERREADING_MODELS 移除。', 409);
    requireValue(!choice.effort || model.supportedReasoningEfforts.some(item => item.reasoningEffort === choice.effort),
      '该模型的思考强度配置已更改。', 409);
    requireValue(choice.tier === 'default' || model.fastTier === choice.tier, '该模型的 Fast 配置已更改。', 409);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]);
    this.requests.set(requestId, controller);
    try {
      onStart?.(requestId);
      const messages = history.length
        ? [{ role: 'user', content: input[0] }, ...history, { role: 'user', content: input.at(-1) }]
        : [{ role: 'user', content: input.join('\n\n') }];
      const answer = await this.request({ model: model.id.slice(this.id.length + 1), fastTier: model.fastTier,
        effort: choice.effort, tier: choice.tier, instructions, messages, schema, signal });
      signal.throwIfAborted();
      requireValue(typeof answer === 'string' && answer.trim(), '模型没有返回可保存的答案。', 502);
      return answer.trim();
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (signal.aborted) throw new AppError('模型生成超时。', 504);
      throw error;
    } finally { this.requests.delete(requestId); }
  }

  async interrupt(_threadId, requestId) {
    const request = this.requests.get(requestId);
    request?.abort(new AppError('生成已停止。', 502));
    return Boolean(request);
  }

  close() {
    for (const request of this.requests.values()) request.abort();
  }
}

function apiRequest(source, env) {
  const settings = apiProviders[source];
  let base;
  try { base = new URL(env.PAPERREADING_API_BASE_URL?.trim() || settings.url); }
  catch { throw new AppError('PAPERREADING_API_BASE_URL 需要是有效的 API 地址。'); }
  requireValue(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash,
    'PAPERREADING_API_BASE_URL 需要是无查询参数和账户信息的 HTTP(S) 地址。');
  const official = base.origin === new URL(settings.url).origin;
  const key = env.PAPERREADING_API_KEY?.trim() || (official ? env[settings.key]?.trim() : '');
  requireValue(!official || key, '请为模型 API 设置 PAPERREADING_API_KEY。');
  const anthropic = source === 'anthropic';
  const url = base.href.replace(/\/+$/, '') + (anthropic ? '/messages' : '/chat/completions');
  const headers = { 'content-type': 'application/json' };
  if (anthropic) {
    headers['anthropic-version'] = '2023-06-01';
    if (key) headers['x-api-key'] = key;
  } else if (key) headers.authorization = 'Bearer ' + key;

  return async ({ model, fastTier, effort, tier, instructions, messages, schema, signal }) => {
    const system = schema ? instructions + '\n只输出符合以下 JSON Schema 的 JSON 对象。\n' + JSON.stringify(schema) : instructions;
    const body = anthropic
      ? { model, system, messages, max_tokens: ['xhigh', 'max'].includes(effort) ? 32_768 : 8192,
        ...(effort ? { output_config: { effort } } : {}), ...(tier === 'fast' ? { speed: 'fast' } : {}) }
      : { model, stream: false, messages: [{ role: 'system', content: system }, ...messages],
        ...(effort ? { reasoning_effort: effort } : {}), ...(fastTier ? { service_tier: tier } : {}) };
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
    } catch { throw new AppError('无法连接到模型 API，请检查服务和 API 地址。', 502); }
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) throw new AppError('模型 API 未通过身份验证，请检查密钥和访问权限。', response.status);
      if (response.status === 404) throw new AppError('模型 API 找不到接口或模型，请检查 API 地址和模型编号。', 404);
      const capacity = response.status === 429 || response.status === 529;
      throw new AppError('模型 API 返回错误（HTTP ' + response.status + '）。', capacity ? 429 : 502);
    }
    const value = await response.json().catch(() => null);
    requireValue(value && typeof value === 'object', '模型 API 返回了无法读取的数据。', 502);
    const choice = value.choices?.[0];
    requireValue(value.stop_reason !== 'max_tokens' && choice?.finish_reason !== 'length', '模型输出达到长度上限。', 502);
    return anthropic
      ? value.content?.filter(item => item.type === 'text').map(item => item.text).join('\n')
      : choice?.message?.content;
  };
}

function claudeCommand(binary, args, options, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { encoding: 'utf8', maxBuffer: 4 * 1024 ** 2, windowsHide: true, ...options },
      (error, stdout, stderr) => {
        if (error?.code === 'ENOENT') return reject(new AppError('未找到 Claude Code CLI，请安装 Claude Code 或设置 CLAUDE_BIN。', 503));
        if (error) {
          const output = stdout + '\n' + stderr;
          if (/please run \/login|not logged in|not authenticated|invalid api key/i.test(output)) {
            return reject(new AppError('Claude Code 未登录，请运行 claude auth login。', 503));
          }
          if (/rate.limit|usage limit|overloaded/i.test(output)) return reject(new AppError('Claude Code 暂时限流。', 429));
          return reject(new AppError('Claude Code 请求失败。请检查 CLI 版本、登录状态与所选模型。', 502));
        }
        resolve(stdout);
      });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function claudeProvider(directory, models, env) {
  const binary = env.CLAUDE_BIN || 'claude';
  const cwd = join(directory, 'claude-workspace');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const run = ({ model, effort, fastTier, tier, instructions, messages, schema, signal }) => {
    const args = ['--print', '--output-format', 'json', '--model', model, '--safe-mode', '--tools', '',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disallowedTools', 'mcp__*',
      '--no-chrome', '--no-session-persistence', '--system-prompt', instructions];
    if (effort) args.push('--effort', effort);
    if (fastTier) args.push('--settings', JSON.stringify({ fastMode: tier === 'fast' }));
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    const prompt = messages.length === 1 ? messages[0].content :
      '以下是论文资料和已完成对话。请回答最后一个用户提问。\n' + JSON.stringify(messages);
    return claudeCommand(binary, args, { cwd, signal }, prompt).then(stdout => {
      const answer = json(stdout, null);
      requireValue(answer && !answer.is_error, 'Claude Code 没有返回可保存的答案。', 502);
      return schema && answer.structured_output ? JSON.stringify(answer.structured_output) : answer.result;
    });
  };
  return new TextProvider('claude', models, run, () => claudeCommand(binary, ['--version'], { cwd, timeout: 5000 }));
}

export function createModelProvider(directory, env = process.env) {
  const source = env.PAPERREADING_PROVIDER?.trim().toLowerCase() || 'codex';
  if (source === 'codex') return new Codex(join(directory, 'codex-workspace'), env.CODEX_BIN || undefined);
  requireValue(Object.hasOwn(effortLevels, source), 'PAPERREADING_PROVIDER 需要是 codex、claude、openai 或 anthropic。');
  const models = readModels(source, env.PAPERREADING_MODELS);
  return source === 'claude' ? claudeProvider(directory, models, env) : new TextProvider(source, models, apiRequest(source, env));
}
