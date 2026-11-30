/*
 * FrameTrail-Conversational-UI — Claude's Messages API: the wire format
 * 'anthropic' (models.formats.anthropic, which models/chat.js uses for an
 * adapter whose format it is) and the direct adapter
 * (ConversationalUI.models.anthropic), Anthropic's API straight from the
 * browser with the user's own key. Anthropic answers requests from every
 * origin (also file:// pages) that carry the header
 * anthropic-dangerous-direct-browser-access, so this needs no setup.
 *
 *     var adapter = models.anthropic({ key: '…' });
 *     models.chat(adapter, { model: 'claude-opus-5-5', messages: […], tools: […] });
 *     adapter.listModels().then(function(list) { … });   // [{ id, name, maxContext, maxOutput }]
 *     adapter.test('claude-opus-5-5');                   // resolves, or rejects with a chat error
 *
 * The conversation stays in the shape of Chat Completions; the format turns
 * it into a Messages request and the answer back:
 *
 * - the first system message is `system`; tool results are tool_result
 *   blocks, and consecutive user and tool messages are one user message
 *   (the results first, then the text);
 * - an assistant message carries its content blocks as they came (blocks,
 *   thinking and its signature included) and goes back with exactly those,
 *   less what a declining model left before a fallback block; without blocks
 *   (an earlier turn, another provider's message) it goes back as its text
 *   and tool calls. The conversation keeps blocks only within the turn that
 *   produced them (agent/agent.js), where the history only grows, so thinking
 *   is never sent after something before it changed;
 * - max_tokens is set (the API needs it), prompt caching is on
 *   (cache_control), and models that have it get server-side fallback after
 *   a refusal (fallbacks: "default", a beta whose header anthropicBetas()
 *   names). No sampling parameters: the API version rejects them.
 */

(function(ConversationalUI) {

    var models = ConversationalUI.models;

    var BASE    = 'https://api.anthropic.com/v1',
        VERSION = '2026-10-21';

    // max_tokens when the request does not set it: room for thinking and a long answer; less for an
    // answer that comes in one piece (no streaming), which a proxy might otherwise time out on.
    var MAX_TOKENS        = 64000,
        MAX_TOKENS_SINGLE = 16000;

    // Models that may hand a refused request to the model Anthropic recommends (server-side fallback, beta).
    var FALLBACK_MODELS = /^claude-(fable-5|mythos-5|opus-5|sonnet-5-5)/,
        FALLBACK_BETA   = 'server-side-fallback-2026-07-01';

    // What a declining model left before a fallback block, which does not go back.
    var DECLINED = ['thinking', 'redacted_thinking', 'connector_text', 'tool_use'];

    var chatError = function() { return models.chatError.apply(null, arguments); };

    function isObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function clone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    // Text out of content: a string, or a list of parts of which the text ones count.
    function textOf(content) {
        if (typeof content === 'string') { return content; }
        if (!Array.isArray(content)) { return ''; }
        return content.map(function(part) {
            return (isObject(part) && part.type === 'text' && typeof part.text === 'string') ? part.text : '';
        }).join('');
    }

    function lastFallback(blocks) {
        for (var i = blocks.length - 1; i >= 0; i--) {
            if (isObject(blocks[i]) && blocks[i].type === 'fallback') { return i; }
        }
        return -1;
    }


    /* ------------------------------------------------------------------ */
    /*  The request                                                       */
    /* ------------------------------------------------------------------ */

    // An assistant message's blocks as they go back: as they came, less what a declining model left before the last fallback.
    function replay(blocks) {
        var last = lastFallback(blocks);
        return blocks.filter(function(block, index) {
            return isObject(block) && (index >= last || DECLINED.indexOf(block.type) < 0);
        }).map(clone);
    }

    function inputOf(text) {
        if (isObject(text)) { return text; }
        if (typeof text !== 'string' || text.trim() === '') { return {}; }
        try {
            var input = JSON.parse(text);
            return isObject(input) ? input : {};
        } catch (e) {
            return {};
        }
    }

    // An assistant message as content blocks: its own, or made of its text and tool calls.
    function assistantBlocks(message) {
        if (Array.isArray(message.blocks)) { return replay(message.blocks); }
        var blocks = [],
            text   = textOf(message.content);
        if (text.trim() !== '') { blocks.push({ type: 'text', text: text }); }
        (Array.isArray(message.tool_calls) ? message.tool_calls : []).forEach(function(call) {
            if (!isObject(call) || !isObject(call['function'])) { return; }
            blocks.push({
                type:  'tool_use',
                id:    String(call.id || ''),
                name:  String(call['function'].name || ''),
                input: inputOf(call['function'].arguments)
            });
        });
        return blocks;
    }

    // A Chat Completions tool ({ type: 'function', function: { name, description, parameters } }) as Claude takes it.
    function toolOf(tool) {
        var fn = (isObject(tool) && isObject(tool['function'])) ? tool['function'] : null;
        if (!fn || typeof fn.name !== 'string' || fn.name === '') { return null; }
        var out    = { name: fn.name },
            schema = isObject(fn.parameters) ? clone(fn.parameters) : {};
        if (typeof fn.description === 'string' && fn.description !== '') { out.description = fn.description; }
        if (schema.type === undefined) { schema.type = 'object'; }
        if (!isObject(schema.properties)) { schema.properties = {}; }
        out.input_schema = schema;
        return out;
    }

    /**
     * I turn a request in the shape of Chat Completions into a Messages
     * request (body.stream set by models.chat()).
     *
     * @param {Object} body     { model, messages, tools, tool_choice, max_tokens?, reasoning_effort?, stream }
     * @param {Object} [adapter] its maxOutput (model → the most output tokens it allows) lowers max_tokens
     * @return {Object}
     */
    function request(body, adapter) {

        var wire     = { model: body.model },
            system   = [],
            messages = [];

        function append(role, blocks) {
            var last = messages[messages.length - 1];
            if (last && last.role === role) {
                last.content = last.content.concat(blocks);
            } else {
                messages.push({ role: role, content: blocks });
            }
        }

        (Array.isArray(body.messages) ? body.messages : []).forEach(function(message) {

            if (!isObject(message)) { return; }

            if (message.role === 'system') {
                var instructions = textOf(message.content);
                if (instructions !== '') { system.push(instructions); }
                return;
            }

            if (message.role === 'assistant') {
                var blocks = assistantBlocks(message);
                if (blocks.length) { append('assistant', blocks); }
                return;
            }

            if (message.role === 'tool') {
                var result  = { type: 'tool_result', tool_use_id: String(message.tool_call_id || '') },
                    content = (typeof message.content === 'string') ? message.content : textOf(message.content);
                if (content !== '') { result.content = content; }
                append('user', [result]);
                return;
            }

            var text = textOf(message.content);
            if (text.trim() !== '') { append('user', [{ type: 'text', text: text }]); }

        });

        if (system.length) { wire.system = system.join('\n\n'); }
        wire.messages = messages;

        var tools = (Array.isArray(body.tools) ? body.tools : []).map(toolOf).filter(Boolean);
        if (tools.length) {
            wire.tools       = tools;
            wire.tool_choice = { type: (body.tool_choice === 'none') ? 'none' : 'auto' };
        }

        if (typeof body.reasoning_effort === 'string' && body.reasoning_effort !== '') {
            wire.output_config = { effort: body.reasoning_effort };
        }

        var stream = body.stream === true,
            limit  = (adapter && isObject(adapter.maxOutput)) ? adapter.maxOutput[body.model] : null;

        wire.max_tokens = (typeof body.max_tokens === 'number') ? body.max_tokens : (stream ? MAX_TOKENS : MAX_TOKENS_SINGLE);
        if (typeof limit === 'number' && limit > 0 && wire.max_tokens > limit) { wire.max_tokens = limit; }

        wire.cache_control = { type: 'ephemeral' };
        if (FALLBACK_MODELS.test(String(body.model || ''))) { wire.fallbacks = 'default'; }
        wire.stream = stream;

        return wire;

    }

    /**
     * The beta features a Messages request uses, for its anthropic-beta header.
     *
     * @param {Object} body the request as request() made it
     * @return {Array} names
     */
    function betas(body) {
        return (isObject(body) && body.fallbacks !== undefined) ? [FALLBACK_BETA] : [];
    }


    /* ------------------------------------------------------------------ */
    /*  The answer                                                        */
    /* ------------------------------------------------------------------ */

    // An error event of a stream (Anthropic's, or the relay's when the answer broke off).
    function streamError(error) {
        var type    = (isObject(error) && typeof error.type === 'string') ? error.type : '',
            message = (isObject(error) && typeof error.message === 'string') ? error.message : 'The answer broke off';
        if (type === 'overloaded_error') { return chatError('service', message, { status: 529 }); }
        if (type === 'rate_limit_error') { return chatError('rateLimit', message, { status: 429 }); }
        if (type === 'api_error') { return chatError('service', message, { status: 500 }); }
        return chatError('service', message);
    }

    function readable(json) {
        if (json === '') { return true; }
        try { JSON.parse(json); return true; } catch (e) { return false; }
    }

    // The model that wrote the answer: after a fallback, the one it went to.
    function servedBy(blocks, fallback) {
        var last = lastFallback(blocks);
        if (last >= 0 && isObject(blocks[last].to) && typeof blocks[last].to.model === 'string') { return blocks[last].to.model; }
        return fallback || null;
    }

    /**
     * I make the answer of a complete message: its text, its tool calls (those
     * after the last fallback block: the ones the answering model made) and
     * its blocks, to go back as they came.
     *
     * @param {Object} message { content, stop_reason, stop_details, usage, model }
     * @param {Object} [raws]  index → a tool call's input as it was streamed
     * @return {Object} the answer, as models.chat() gives it
     */
    function answer(message, raws) {

        var content = Array.isArray(message.content) ? message.content : [],
            last    = lastFallback(content),
            blocks  = [],
            calls   = [],
            text    = '',
            cut     = false;

        if (message.stop_reason === 'refusal') {
            var details = isObject(message.stop_details) ? message.stop_details : {};
            throw chatError('refused', (typeof details.explanation === 'string' && details.explanation) ? details.explanation : 'The model declined the request.',
                { category: (typeof details.category === 'string') ? details.category : null });
        }

        content.forEach(function(block, index) {
            if (!isObject(block)) { return; }
            blocks.push(block);
            if (block.type === 'text' && typeof block.text === 'string') { text += block.text; }
            if (block.type === 'tool_use' && index > last) {
                var raw = (raws && typeof raws[index] === 'string') ? raws[index] : null;
                if (raw !== null && !readable(raw)) { cut = true; }
                calls.push({
                    id:         String(block.id || ''),
                    type:       'function',
                    'function': {
                        name:      String(block.name || ''),
                        arguments: (raw !== null && raw !== '') ? raw : JSON.stringify(isObject(block.input) ? block.input : {})
                    }
                });
            }
        });

        if (cut && message.stop_reason === 'max_tokens') {
            throw chatError('request', 'The answer was cut off (max_tokens) before a tool call was complete');
        }

        var usage  = isObject(message.usage) ? message.usage : {},
            result = { role: 'assistant', content: text };

        if (calls.length) { result.tool_calls = calls; }
        result.blocks = blocks;

        return {
            message:      result,
            finishReason: message.stop_reason || null,
            usage:        Object.assign({}, usage, {
                prompt_tokens:     (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0),
                completion_tokens: usage.output_tokens || 0
            }),
            model:        servedBy(blocks, (typeof message.model === 'string') ? message.model : null)
        };

    }

    // The answer of a request without streaming.
    function completion(json) {
        if (!isObject(json) || !Array.isArray(json.content)) {
            throw chatError('service', 'The answer holds no message');
        }
        return answer(json, null);
    }

    /**
     * The events of a stream, read into the answer: message_start,
     * content_block_start / _delta / _stop, message_delta, message_stop,
     * ping, error. Blocks of a kind it does not know are kept as they came.
     */
    function reader() {

        var blocks  = [],
            raws    = {},
            text    = '',
            message = { model: null, usage: {}, stop_reason: null, stop_details: null },
            ended   = false;

        function at(index) {
            return (typeof index === 'number' && isObject(blocks[index])) ? blocks[index] : null;
        }

        return {

            add: function(chunk) {

                if (chunk.type === 'error' || isObject(chunk.error)) { throw streamError(chunk.error); }

                var block, delta;

                switch (chunk.type) {

                    case 'message_start':
                        if (isObject(chunk.message)) {
                            if (typeof chunk.message.model === 'string') { message.model = chunk.message.model; }
                            if (isObject(chunk.message.usage)) { Object.assign(message.usage, chunk.message.usage); }
                        }
                        return '';

                    case 'content_block_start':
                        if (typeof chunk.index !== 'number' || !isObject(chunk.content_block)) { return ''; }
                        block = blocks[chunk.index] = clone(chunk.content_block);
                        if (block.type === 'tool_use') { raws[chunk.index] = ''; }
                        if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
                            text += block.text;
                            return block.text;
                        }
                        return '';

                    case 'content_block_delta':
                        block = at(chunk.index);
                        delta = isObject(chunk.delta) ? chunk.delta : {};
                        if (!block) { return ''; }
                        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                            block.text = (block.text || '') + delta.text;
                            text += delta.text;
                            return delta.text;
                        }
                        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                            block.thinking = (block.thinking || '') + delta.thinking;
                        } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
                            block.signature = (block.signature || '') + delta.signature;
                        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                            raws[chunk.index] = (raws[chunk.index] || '') + delta.partial_json;
                        } else if (delta.type === 'citations_delta' && isObject(delta.citation)) {
                            (block.citations = Array.isArray(block.citations) ? block.citations : []).push(delta.citation);
                        }
                        return '';

                    case 'content_block_stop':
                        block = at(chunk.index);
                        if (block && block.type === 'tool_use' && typeof raws[chunk.index] === 'string' && raws[chunk.index] !== '') {
                            block.input = inputOf(raws[chunk.index]);
                        }
                        return '';

                    case 'message_delta':
                        if (isObject(chunk.delta)) {
                            if (chunk.delta.stop_reason !== undefined) { message.stop_reason = chunk.delta.stop_reason; }
                            if (chunk.delta.stop_details !== undefined) { message.stop_details = chunk.delta.stop_details; }
                        }
                        if (isObject(chunk.usage)) { Object.assign(message.usage, chunk.usage); }
                        return '';

                    case 'message_stop':
                        ended = true;
                        return '';

                    default:
                        return '';

                }

            },

            get text() { return text; },
            get done() { return ended; },

            result: function() {
                if (!ended) { throw chatError('service', 'The answer broke off'); }
                // Blocks by their index, so that the streamed inputs stay with their calls.
                var content = [],
                    byIndex = {};
                blocks.forEach(function(block, index) {
                    if (!isObject(block)) { return; }
                    if (raws[index] !== undefined) { byIndex[content.length] = raws[index]; }
                    content.push(block);
                });
                return answer(Object.assign({}, message, { content: content }), byIndex);
            }

        };

    }


    /* ------------------------------------------------------------------ */
    /*  The direct adapter                                                */
    /* ------------------------------------------------------------------ */

    /**
     * The models of a /v1/models answer, as the API lists them (newest
     * first). Every Claude model takes tools.
     *
     * @param {Object} answer { data: [{ id, display_name, max_input_tokens, max_tokens, … }] }
     * @return {Array} [{ id, name, maxContext, maxOutput }]
     */
    function claudeModels(answer) {
        var list = (isObject(answer) && Array.isArray(answer.data)) ? answer.data : [];
        return list.filter(function(entry) {
            return isObject(entry) && typeof entry.id === 'string' && entry.id !== '' && (entry.type === undefined || entry.type === 'model');
        }).map(function(entry) {
            return {
                id:         entry.id,
                name:       (typeof entry.display_name === 'string' && entry.display_name !== '') ? entry.display_name : entry.id,
                maxContext: (typeof entry.max_input_tokens === 'number') ? entry.max_input_tokens : null,
                maxOutput:  (typeof entry.max_tokens === 'number') ? entry.max_tokens : null
            };
        });
    }

    /**
     * @param {Object} options { key }
     */
    function anthropic(options) {

        var key       = String((options && options.key) || '').trim(),
            maxOutput = {};

        function headers(beta) {
            var list = {
                'x-api-key':                                 key,
                'anthropic-version':                         VERSION,
                'anthropic-dangerous-direct-browser-access': 'true'
            };
            if (beta && beta.length) { list['anthropic-beta'] = beta.join(','); }
            return list;
        }

        var adapter = {

            id:        'anthropic',
            provider:  'anthropic',
            format:    'anthropic',
            maxOutput: maxOutput,

            post: function(body, signal) {
                return fetch(BASE + '/messages', {
                    method:  'POST',
                    headers: Object.assign({ 'Content-Type': 'application/json' }, headers(betas(body))),
                    body:    JSON.stringify(body),
                    signal:  signal
                });
            },

            listModels: function(signal) {

                var all = [];

                function page(after, count) {
                    var url = BASE + '/models?limit=1000' + (after ? '&after_id=' + encodeURIComponent(after) : '');
                    return fetch(url, { headers: headers(), signal: signal }).catch(function(e) {
                        throw models.chatError('network', (e && e.message) || 'The request did not go through');
                    }).then(function(response) {
                        if (!response.ok) { return models.failure(response); }
                        return response.json().then(function(json) {
                            all = all.concat(claudeModels(json));
                            if (isObject(json) && json.has_more === true && typeof json.last_id === 'string' && count < 10) {
                                return page(json.last_id, count + 1);
                            }
                            return all;
                        });
                    });
                }

                return page(null, 1).then(function(list) {
                    list.forEach(function(model) { if (model.maxOutput) { maxOutput[model.id] = model.maxOutput; } });
                    return list;
                });

            },

            /**
             * I check key and model with a small request, and reject with the
             * chat error that tells what is wrong. Any answer will do (also one
             * cut off at max_tokens).
             */
            test: function(model, signal) {
                return models.chat({ post: adapter.post, streaming: false, format: 'anthropic', maxOutput: maxOutput }, {
                    model:      model,
                    messages:   [{ role: 'user', content: 'Reply with: OK' }],
                    max_tokens: 16
                }, { signal: signal });
            }

        };

        return adapter;

    }


    models.formats = models.formats || {};
    models.formats.anthropic = {
        request:    request,
        reader:     reader,
        completion: completion
    };

    models.anthropic      = anthropic;
    models.anthropicBetas = betas;
    models.claudeModels   = claudeModels;

})(window.FrameTrailConversationalUI);
