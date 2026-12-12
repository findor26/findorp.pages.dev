/**
 * WebMCP 助手 · 双后端对话代理
 *
 * POST /chat
 *   1) Gemini（服务端密钥，默认）
 *   2) DeepSeek（用户自带 Key，只随请求转发，不落库、不回显）
 *
 * 两个后端共用一份「Gemini 形状」的会话上下文：
 *   contents: [{ role: 'user' | 'model', parts: [{ text } | { functionCall } | { functionResponse }] }]
 *   tools:    [{ functionDeclarations: [{ name, description, parameters }] }]
 *   systemInstruction: string
 *
 * DeepSeek 侧使用 Anthropic Messages API（https://api.deepseek.com/anthropic/v1/messages），
 * 由本函数把 contents/tools 转成 messages/tools 的 Anthropic 格式。
 *
 * resp: { provider, text, functionCalls: [{ name, args }], modelVersion, finishReason, usageMetadata }
 */

const GEMINI_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const DEEPSEEK_MODELS = ['deepseek-flash'];
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEEPSEEK_MESSAGES_URL = 'https://api.deepseek.com/anthropic/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_CONTENTS = 80;
const MAX_NAME = 64;
const MAX_TOKENS = 2048;
const THINKING_MAX_TOKENS = 4096;

/* 思考强度：none / low / high / max —— 与 DeepSeek 的 reasoning.effort 对齐 */
const EFFORTS = ['none', 'low', 'high', 'max'];
const GEMINI_THINKING_BUDGETS = { none: 0, low: 1024, high: 8192, max: 24576 };

function normalizeEffort(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return 'none';
  if (raw === 'off' || raw === 'disabled' || raw === 'false') return 'none';
  if (raw === 'minimal') return 'low';
  if (raw === 'medium') return 'high';
  if (raw === 'xhigh' || raw === 'ultra') return 'max';
  return EFFORTS.includes(raw) ? raw : 'none';
}


const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function fail(error, code, status = 400, extra = {}) {
  return json({ error, code, ...extra }, status);
}

/* ============================ 会话上下文归一化 ============================ */

/* 只保留可以回传给 Anthropic 的块：thinking（含 signature）、text、tool_use */
function sanitizeRawBlocks(input) {
  if (!Array.isArray(input)) return [];

  const blocks = [];
  for (const block of input) {
    if (!block || typeof block !== 'object') continue;

    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      blocks.push({
        type: 'thinking',
        thinking: block.thinking.slice(0, 20000),
        signature: typeof block.signature === 'string' ? block.signature : ''
      });
      continue;
    }

    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text.slice(0, 20000) });
      continue;
    }

    if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
      blocks.push({
        type: 'tool_use',
        id: typeof block.id === 'string' ? block.id.slice(0, MAX_NAME) : '',
        name: block.name.slice(0, MAX_NAME),
        input: block.input && typeof block.input === 'object' ? block.input : {}
      });
    }
  }

  return blocks;
}

function normalizeContents(input) {
  if (!Array.isArray(input)) return [];

  const contents = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    if (item.role !== 'user' && item.role !== 'model') continue;

    /* DeepSeek 思考模式要求原样回传上一轮的 thinking 块 */
    const raw = item.role === 'model' ? sanitizeRawBlocks(item.raw) : [];
    if (!Array.isArray(item.parts) && !raw.length) continue;

    const parts = [];
    for (const part of Array.isArray(item.parts) ? item.parts : []) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') {
        if (part.text.length) parts.push({ text: part.text });
        continue;
      }
      if (part.functionCall && typeof part.functionCall.name === 'string') {
        parts.push({
          functionCall: {
            name: part.functionCall.name.slice(0, MAX_NAME),
            args: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {}
          }
        });
        continue;
      }
      if (part.functionResponse && typeof part.functionResponse.name === 'string') {
        parts.push({
          functionResponse: {
            name: part.functionResponse.name.slice(0, MAX_NAME),
            response: part.functionResponse.response && typeof part.functionResponse.response === 'object'
              ? part.functionResponse.response
              : { result: String(part.functionResponse.response ?? '') }
          }
        });
      }
    }

    if (!parts.length && !raw.length) continue;
    const entry = { role: item.role, parts };
    if (raw.length) entry.raw = raw;
    contents.push(entry);
  }

  return contents.slice(-MAX_CONTENTS);
}

function normalizeFunctionDeclarations(input) {
  if (!Array.isArray(input)) return [];

  const declarations = [];
  for (const group of input) {
    const list = group && Array.isArray(group.functionDeclarations) ? group.functionDeclarations : [];
    for (const fn of list) {
      if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
      const declaration = {
        name: fn.name.slice(0, MAX_NAME),
        description: typeof fn.description === 'string' ? fn.description.slice(0, 1024) : ''
      };
      if (fn.parameters && typeof fn.parameters === 'object') declaration.parameters = fn.parameters;
      declarations.push(declaration);
    }
  }

  return declarations;
}

/* ============================ Gemini ============================ */

async function callGemini(body, contents, declarations, env) {
  const apiKey = env && env.GEMINI_API_KEY;
  if (!apiKey) return fail('服务端未配置 GEMINI_API_KEY', 'NO_API_KEY', 500);

  const model = typeof body.model === 'string' ? body.model : GEMINI_MODELS[1];
  if (!GEMINI_MODELS.includes(model)) {
    return fail('不支持的模型', 'INVALID_MODEL', 400, { allowedModels: GEMINI_MODELS });
  }

  const effort = normalizeEffort(body.reasoningEffort);
  const thinkingBudget = GEMINI_THINKING_BUDGETS[effort];

  const generationConfig = {
    temperature: 0.7,
    maxOutputTokens: effort === 'none' ? MAX_TOKENS : THINKING_MAX_TOKENS
  };

  /* 只有开启思考才带 thinkingConfig，避免 lite 模型因为不支持该字段报错 */
  if (effort !== 'none') {
    generationConfig.thinkingConfig = { thinkingBudget, includeThoughts: true };
  }

  const payload = {
    /* raw 只给 DeepSeek 用，Gemini 不认识这个字段 */
    contents: contents.map((item) => ({ role: item.role, parts: item.parts })),
    generationConfig
  };

  if (typeof body.systemInstruction === 'string' && body.systemInstruction.trim()) {
    payload.systemInstruction = { role: 'system', parts: [{ text: body.systemInstruction.trim().slice(0, 20000) }] };
  }

  if (declarations.length) payload.tools = [{ functionDeclarations: declarations }];

  const endpoint = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    return fail('无法连接 Gemini 服务', 'UPSTREAM_UNREACHABLE', 502, { detail: String(error && error.message) });
  }

  if (!upstream.ok) {
    const detail = await readUpstreamError(upstream);
    const status = upstream.status === 429 ? 429 : upstream.status >= 500 ? 502 : 400;
    return fail('Gemini 返回错误', upstream.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', status, {
      detail,
      upstreamStatus: upstream.status
    });
  }

  const data = await upstream.json();
  const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
  const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];

  const text = parts.filter((part) => part && typeof part.text === 'string' && part.thought !== true).map((part) => part.text).join('');
  const thinking = parts
    .filter((part) => part && part.thought === true && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  const functionCalls = parts
    .filter((part) => part && part.functionCall && typeof part.functionCall.name === 'string')
    .map((part) => ({ name: part.functionCall.name, args: part.functionCall.args || {} }));

  return json({
    provider: 'gemini',
    text,
    thinking,
    functionCalls,
    modelVersion: data && data.modelVersion ? String(data.modelVersion).replace('models/', '') : '',
    finishReason: candidate && candidate.finishReason ? candidate.finishReason : '',
    usageMetadata: data && data.usageMetadata ? data.usageMetadata : null
  });
}

/* ============================ DeepSeek（Anthropic Messages） ============================ */

function toAnthropicMessages(contents) {
  const messages = [];
  const pendingToolIds = [];
  let toolSeq = 0;

  const push = (role, block) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(block);
      return;
    }
    messages.push({ role, content: [block] });
  };

  for (const content of contents) {
    /* 有原始块（DeepSeek 的 thinking / tool_use）就整段原样回传，id 也沿用上游的 */
    if (content.role === 'model' && Array.isArray(content.raw) && content.raw.length) {
      for (const block of content.raw) {
        push('assistant', block);
        if (block.type === 'tool_use' && block.id) pendingToolIds.push(block.id);
      }
      continue;
    }

    for (const part of content.parts || []) {
      if (typeof part.text === 'string') {
        if (content.role === 'user') push('user', { type: 'text', text: part.text });
        else push('assistant', { type: 'text', text: part.text });
        continue;
      }

      if (part.functionCall) {
        toolSeq += 1;
        const id = `toolu_${toolSeq}`;
        pendingToolIds.push(id);
        push('assistant', {
          type: 'tool_use',
          id,
          name: part.functionCall.name,
          input: part.functionCall.args || {}
        });
        continue;
      }

      if (part.functionResponse) {
        const id = pendingToolIds.shift();
        const response = part.functionResponse.response || {};
        const keys = Object.keys(response);
        const content = keys.length === 1 && typeof response.result === 'string'
          ? response.result
          : JSON.stringify(response);
        push('user', {
          type: 'tool_result',
          tool_use_id: id || `toolu_missing_${toolSeq}`,
          content
        });
      }
    }
  }

  const cleaned = messages.filter((message) => message.content.length);
  if (cleaned.length && cleaned[0].role === 'assistant') {
    cleaned.unshift({ role: 'user', content: [{ type: 'text', text: '继续。' }] });
  }
  return cleaned;
}

function toAnthropicTools(declarations) {
  return declarations.map((declaration) => {
    const tool = { name: declaration.name, description: declaration.description };
    tool.input_schema = declaration.parameters && typeof declaration.parameters === 'object'
      ? declaration.parameters
      : { type: 'object', properties: {} };
    return tool;
  });
}

async function callDeepSeek(body, contents, declarations) {
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!apiKey) return fail('请先填写 DeepSeek API Key', 'MISSING_USER_KEY', 400);
  if (apiKey.length > 200) return fail('API Key 格式不正确', 'INVALID_USER_KEY', 400);

  const model = typeof body.model === 'string' ? body.model : DEEPSEEK_MODELS[0];
  if (!DEEPSEEK_MODELS.includes(model)) {
    return fail('不支持的模型', 'INVALID_MODEL', 400, { allowedModels: DEEPSEEK_MODELS });
  }

  const messages = toAnthropicMessages(contents);
  if (!messages.length) return fail('contents 不能为空', 'NO_CONTENT', 400);

  const effort = normalizeEffort(body.reasoningEffort);
  const withThinking = effort !== 'none';

  const payload = {
    model,
    max_tokens: withThinking ? THINKING_MAX_TOKENS : MAX_TOKENS,
    messages
  };

  /* Anthropic 格式用 reasoning.effort 控制思考：none 关闭，low/high/max 越大越想
     （deepseek-flash 默认开启思考模式；开启时每轮的 thinking 都必须原样回传） */
  payload.reasoning = { effort };

  /* DeepSeek 扩展字段：首轮请求带 title: { enabled: true } 才会返回会话标题，后续轮不请求 */
  if (body.withTitle === true) payload.title = { enabled: true };

  if (typeof body.systemInstruction === 'string' && body.systemInstruction.trim()) {
    payload.system = body.systemInstruction.trim().slice(0, 20000);
  }

  if (declarations.length) payload.tools = toAnthropicTools(declarations);

  let upstream;
  try {
    upstream = await fetch(DEEPSEEK_MESSAGES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        Authorization: `Bearer ${apiKey}`,
        'anthropic-version': ANTHROPIC_VERSION
      },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    return fail('无法连接 DeepSeek 服务', 'UPSTREAM_UNREACHABLE', 502, { detail: String(error && error.message) });
  }

  if (!upstream.ok) {
    const detail = await readUpstreamError(upstream);
    if (upstream.status === 401) {
      return fail('DeepSeek API Key 无效或已失效', 'INVALID_API_KEY', 401, { detail });
    }
    if (upstream.status === 402 || upstream.status === 429) {
      return fail('DeepSeek 额度不足或请求过于频繁', 'RATE_LIMITED', 429, { detail });
    }
    return fail('DeepSeek 返回错误', 'UPSTREAM_ERROR', upstream.status >= 500 ? 502 : 400, {
      detail,
      upstreamStatus: upstream.status
    });
  }

  const data = await upstream.json();
  const blocks = data && Array.isArray(data.content) ? data.content : [];

  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');

  const thinking = blocks
    .filter((block) => block && (block.type === 'thinking' || block.type === 'redacted_thinking'))
    .map((block) => (typeof block.thinking === 'string' ? block.thinking : ''))
    .join('\n')
    .trim();

  const functionCalls = blocks
    .filter((block) => block && block.type === 'tool_use' && typeof block.name === 'string')
    .map((block) => ({ name: block.name, args: block.input && typeof block.input === 'object' ? block.input : {} }));

  return json({
    provider: 'deepseek',
    text,
    thinking,
    /* 请求了 title.enabled 才可能出现的会话标题；未生成时为空字符串 */
    title: data && typeof data.title === 'string' ? data.title.trim() : '',
    functionCalls,
    modelVersion: data && data.model ? String(data.model) : '',
    finishReason: data && data.stop_reason ? data.stop_reason : '',
    usageMetadata: data && data.usage ? data.usage : null,
    /* 原样块，客户端存起来下一轮回传（思考模式下必须） */
    rawContent: sanitizeRawBlocks(blocks)
  });
}

async function readUpstreamError(response) {
  try {
    const data = await response.json();
    return (data && data.error && (data.error.message || data.error.type)) || '';
  } catch (error) {
    try { return (await response.text()).slice(0, 300); } catch (error2) { return ''; }
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') return onRequestOptions();
  if (request.method !== 'POST') return fail('仅支持 POST 请求', 'METHOD_NOT_ALLOWED', 405);

  let body;
  try {
    body = await request.json();
  } catch (error) {
    return fail('请求体不是合法的 JSON', 'INVALID_JSON', 400);
  }

  const contents = normalizeContents(body.contents);
  if (!contents.length) return fail('contents 不能为空', 'NO_CONTENT', 400);

  const declarations = normalizeFunctionDeclarations(body.tools);
  const provider = body.provider === 'deepseek' ? 'deepseek' : 'gemini';

  return provider === 'deepseek'
    ? callDeepSeek(body, contents, declarations)
    : callGemini(body, contents, declarations, env);
}
