import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { AppError, cleanError, requireValue } from './util.js';

const desktopCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const scope = {
  approvalPolicy: 'never',
  sandbox: 'read-only',
};

class RpcError extends Error {
  constructor(error) {
    super(error.message);
    this.code = error.code;
    this.codexErrorInfo = error.data?.codexErrorInfo;
  }
}

export function isCapacityError(error) {
  if (error?.code === -32001 || error?.code === 429 || error?.status === 429) return true;
  const info = error?.codexErrorInfo;
  if (typeof info === 'string') return ['serverOverloaded', 'rateLimitExceeded', 'usageLimitExceeded'].includes(info);
  return !!info && typeof info === 'object' && Object.values(info).some(detail => detail?.httpStatusCode === 429 || detail?.httpStatusCode === 503);
}

function visibleModel(record) {
  const advertised = record.serviceTiers || [];
  const fast = advertised.find(tier => tier.id === 'fast') ||
    advertised.find(tier => tier.id === 'priority' || tier.name?.toLowerCase() === 'fast');
  return {
    id: record.model || record.id,
    name: record.displayName || record.model || record.id,
    default: !!record.isDefault,
    fastTier: fast?.id || (record.additionalSpeedTiers?.includes('fast') ? 'fast' : null),
    supportedReasoningEfforts: record.supportedReasoningEfforts ?? [],
    defaultReasoningEffort: record.defaultReasoningEffort ?? null,
  };
}

export function turnText(items = []) {
  const answers = items.filter(item => item.type === 'agentMessage' && item.text?.trim());
  const final = answers.findLast(item => item.phase === 'final_answer') ||
    answers.findLast(item => item.phase !== 'commentary');
  return final?.text.trim() || '';
}

export class Codex extends EventEmitter {
  constructor(workspace, binary = process.env.CODEX_BIN || (existsSync(desktopCodex) ? desktopCodex : 'codex')) {
    super();
    this.id = 'codex';
    this.workspace = workspace;
    this.binary = binary;
    this.requests = new Map();
    this.turns = new Map();
    this.sequence = 0;
    this.config = {};
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
  }

  connect() {
    if (!this.connection) this.connection = this.launch();
    return this.connection;
  }

  async launch() {
    const child = spawn(this.binary, [
      'app-server', '--listen', 'stdio://',
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"',
      '-c', 'web_search="disabled"',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'shell_tool',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
      '--enable', 'skip_host_skill_discovery', '--enable', 'omit_skill_descriptions',
    ], { cwd: this.workspace, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const disconnect = error => {
      if (this.child !== child) return;
      this.child = null;
      this.connection = null;
      for (const { reject } of this.requests.values()) reject(error);
      this.requests.clear();
      this.emit('disconnect', error);
    };
    child.once('error', error => disconnect(new AppError(error.code === 'ENOENT' ?
      '未找到 Codex CLI。请安装并运行 codex login。' : '无法启动 Codex App Server。', 503)));
    child.once('exit', (code, signal) => disconnect(new AppError(
      'Codex App Server 已退出（' + (signal || code) + '）。请检查本机 Codex 配置后重试。', 503)));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try { this.receive(JSON.parse(line)); } catch {}
    });

    try {
      await this.request('initialize', {
        clientInfo: { name: 'paperreading', title: 'PaperReading', version: '1.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      }, 20_000);
      this.write({ method: 'initialized' });
      const { config } = await this.request('config/read', { cwd: this.workspace }, 20_000);
      this.config = { mcp_servers: Object.fromEntries(Object.keys(config?.mcp_servers || {}).map(name => [name, { enabled: false }])) };
    } catch (error) {
      child.kill();
      disconnect(error);
      throw error;
    }
  }

  write(message) {
    requireValue(this.child?.stdin.writable, 'Codex App Server 尚未连接。', 503);
    const line = JSON.stringify(message, (_key, value) => typeof value === 'string' ? value.toWellFormed() : value);
    this.child.stdin.write(line + '\n');
  }

  request(method, params = {}, timeout = 30_000) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new AppError('Codex 请求超时（' + method + '）。', 504));
      }, timeout);
      this.requests.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.requests.delete(id);
        reject(error);
      }
    });
  }

  receive(message) {
    if (message.id !== undefined && message.method) {
      const rejection = message.method.endsWith('/requestApproval') ? { result: { decision: 'decline' } } :
        { error: { code: -32601, message: 'PaperReading does not run external tools.' } };
      this.write({ id: message.id, ...rejection });
      return;
    }
    if (message.id !== undefined) {
      const pending = this.requests.get(message.id);
      this.requests.delete(message.id);
      if (message.error) pending?.reject(new RpcError(message.error));
      else pending?.resolve(message.result);
      return;
    }
    this.emit('notification', message.method, message.params || {});
  }

  async catalog() {
    await this.connect();
    const accountRequest = this.request('account/read', { refreshToken: false });
    const modelRequest = (async () => {
      const seen = new Set();
      const models = [];
      let cursor = null;
      do {
        const page = await this.request('model/list', { includeHidden: false, cursor, limit: 100 });
        for (const record of page.data) {
          if (record.hidden || seen.has(record.model || record.id)) continue;
          seen.add(record.model || record.id);
          models.push(visibleModel(record));
        }
        cursor = page.nextCursor;
      } while (cursor);
      return models;
    })();
    const [account, models] = await Promise.all([accountRequest, modelRequest]);
    return {
      models,
      auth: account.account?.type || (account.requiresOpenaiAuth ? 'signed-out' : 'provider'),
      syncedAt: new Date().toISOString(),
    };
  }

  async start(instructions, choice) {
    await this.connect();
    const result = await this.request('thread/start', {
      ...scope, config: this.config, cwd: this.workspace, environments: [],
      developerInstructions: instructions,
      model: choice.model, serviceTier: choice.tier,
    });
    return result.thread.id;
  }

  async resume(threadId) {
    await this.connect();
    await this.request('thread/resume', { ...scope, config: this.config, cwd: this.workspace, threadId, excludeTurns: true });
    return threadId;
  }

  async fork(threadId, lastTurnId) {
    await this.connect();
    const result = await this.request('thread/fork', {
      ...scope, config: this.config, cwd: this.workspace, threadId, lastTurnId, excludeTurns: true,
    });
    return result.thread.id;
  }

  async history(threadId, limit = 20) {
    await this.connect();
    try {
      const result = await this.request('thread/turns/list', { threadId, limit, itemsView: 'full' });
      return result.data;
    } catch (error) {
      if (error.code !== -32601) throw error;
      const result = await this.request('thread/read', { threadId, includeTurns: true });
      return result.thread.turns.slice(-limit).reverse();
    }
  }

  async recover(threadId, turnId, requestId) {
    if (!threadId || (!turnId && !requestId)) return null;
    const turn = (await this.history(threadId)).find(item => item.id === turnId ||
      (requestId && item.items?.some(part => part.type === 'userMessage' && part.clientId === requestId)));
    const answer = turn?.status === 'completed' ? turnText(turn.items) : '';
    return answer || null;
  }

  async generate(threadId, input, choice, { requestId, schema, onStart, onDelta } = {}) {
    await this.connect();
    requireValue(!this.turns.has(threadId), '该 Codex 会话正在处理一条消息。', 409);
    return new Promise((resolve, reject) => {
      const completedItems = [];
      const partials = new Map();
      const early = [];
      let timer;
      let turnId;
      let done = false;
      const finish = (error, answer) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.turns.delete(threadId);
        this.off('notification', receive);
        this.off('disconnect', finish);
        if (error) reject(error);
        else resolve(answer);
      };
      const receive = (method, params) => {
        if (params.threadId !== threadId || !['turn/started', 'item/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'].includes(method)) return;
        const eventTurn = params.turnId || params.turn?.id;
        if (method === 'turn/started' && !turnId) {
          turnId = eventTurn;
          if (turnId) onStart?.(turnId);
        }
        if (!turnId) { early.push([method, params]); return; }
        if (turnId !== eventTurn) return;
        if (method === 'item/started' && params.item.type === 'agentMessage') {
          partials.set(params.item.id, { phase: params.item.phase, text: '' });
        } else if (method === 'item/agentMessage/delta') {
          const partial = partials.get(params.itemId) || { text: '' };
          partial.text += params.delta;
          partials.set(params.itemId, partial);
          if (partial.phase !== 'commentary') onDelta?.(partial.text);
        } else if (method === 'item/completed' && params.item.type === 'agentMessage') {
          completedItems.push(params.item);
        } else if (method === 'turn/completed') {
          const turn = params.turn;
          if (turn.status !== 'completed') {
            const error = new AppError(turn.status === 'interrupted' ? '生成已停止。' : cleanError(turn.error?.message || 'Codex 生成失败。'), 502);
            error.codexErrorInfo = turn.error?.codexErrorInfo;
            finish(error);
            return;
          }
          const answer = turnText(turn.items) || turnText(completedItems) ||
            turnText([...partials.values()].map(item => ({ ...item, type: 'agentMessage' })));
          if (answer) finish(null, answer);
          else this.recover(threadId, turnId).then(recovered => {
            if (recovered) finish(null, recovered);
            else finish(new AppError('Codex 完成了请求，但没有返回可保存的答案。', 502));
          }, finish);
        }
      };
      this.turns.set(threadId, () => turnId);
      this.on('notification', receive);
      this.on('disconnect', finish);
      timer = setTimeout(async () => {
        if (turnId) await this.interrupt(threadId, turnId).catch(() => {});
        finish(new AppError('Codex 生成超时。', 504));
      }, 10 * 60_000);
      this.request('turn/start', {
        threadId, model: choice.model, serviceTier: choice.tier, clientUserMessageId: requestId,
        effort: choice.effort ?? undefined,
        input: input.map(text => ({ type: 'text', text, text_elements: [] })),
        ...(schema ? { outputSchema: schema } : {}),
        approvalPolicy: 'never', environments: [],
      }, 90_000).then(result => {
        if (done) return;
        if (!turnId) {
          turnId = result.turn.id;
          onStart?.(turnId);
        }
        for (const args of early) receive(...args);
      }, error => {
        if (!turnId) finish(error);
      }).catch(finish);
    });
  }

  async interrupt(threadId, turnId = this.turns.get(threadId)?.()) {
    if (!turnId) return false;
    await this.request('turn/interrupt', { threadId, turnId }, 10_000);
    return true;
  }

  close() { this.child?.kill(); }
}
