/*
 * FrameTrail-Conversational-UI — the relay adapter
 * (ConversationalUI.models.relay): the model's API through the add-on's
 * server part, which holds the key (server mode). The relay passes requests
 * and answers through unchanged, so the client speaks the API of the
 * server's provider: Mistral's Chat Completions, or Claude's Messages API
 * (the wire format 'anthropic', models/anthropic.js) when the status says
 * provider "anthropic".
 *
 *     var adapter = models.relay({ url: …, post: …, models: [...], provider: 'mistral' | 'anthropic' });
 *
 * - Streaming: POST the request as JSON ("stream": true) to the route `relay`
 *   (_server/extension.php?e=conversational-ui&r=relay); the answer is the
 *   provider's stream of server-sent events, or an error with the status and
 *   body of its answer (Retry-After passed on when it gives one).
 * - Without streaming: the action conversationalUiChat with the request
 *   ("stream": false) as JSON text in `request`; it answers
 *       { status: 'success', response: <the completion> }
 *       { status: 'fail', code: <HTTP status>, string, upstream: <the provider's error body>, retryAfter? }
 * - The beta features a Messages request uses (models.anthropicBetas()) go
 *   along as the header Anthropic-Beta (the route) or the field `beta` (the
 *   action), which the relay passes on as anthropic-beta.
 * - The relay's own refusals come as { error: { code, message } } (in the
 *   action's answer as its `error`), code one of login (401), notAllowed
 *   (403: an inactive account, a personal API token), quota (429: the day's
 *   requests used up), notConfigured (503, or 502 when the provider refused the
 *   server's key) (models/chat.js). A model the server does not allow, or
 *   that its key may never use, is a 400 whose message names the model.
 */

(function(ConversationalUI) {

    var models = ConversationalUI.models;

    function isObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    // An action's answer as the part of a fetch Response that chat() reads.
    function asResponse(answer) {

        var ok     = isObject(answer) && answer.status === 'success',
            status = ok ? 200 : (isObject(answer) && typeof answer.code === 'number' && answer.code >= 400) ? answer.code : 502,
            body   = ok ? answer.response
                : (isObject(answer) && isObject(answer.error)) ? { error: answer.error }
                : (isObject(answer) && answer.upstream !== undefined) ? answer.upstream
                : { message: (isObject(answer) && typeof answer.string === 'string') ? answer.string : 'The relay did not answer' };

        return {
            ok:      ok,
            status:  status,
            headers: { get: function(name) { return (/^retry-after$/i.test(name) && isObject(answer) && answer.retryAfter !== undefined) ? String(answer.retryAfter) : null; } },
            body:    null,
            text:    function() { return Promise.resolve(JSON.stringify(body)); }
        };

    }

    /**
     * @param {Object} options
     * @param {String} options.url     the relay route's URL (StorageManager.extensionURL())
     * @param {Function} options.post  sends an action: (URLSearchParams) → promise of its answer (StorageManager.serverPost())
     * @param {Array} [options.models] the models the relay allows, as listModels() gives them
     * @param {String} [options.provider] the server's provider: 'mistral' (default) or 'anthropic'
     */
    function relay(options) {

        var provider = (options.provider === 'anthropic') ? 'anthropic' : 'mistral';

        function beta(body) {
            return (provider === 'anthropic') ? models.anthropicBetas(body).join(',') : '';
        }

        return {

            id:       'relay',
            provider: provider,
            format:   (provider === 'anthropic') ? 'anthropic' : 'chat',

            post: function(body, signal) {

                var betas = beta(body);

                if (body.stream) {
                    var headers = { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' };
                    if (betas) { headers['Anthropic-Beta'] = betas; }
                    return fetch(options.url, {
                        method:      'POST',
                        headers:     headers,
                        body:        JSON.stringify(body),
                        credentials: 'same-origin',
                        signal:      signal
                    });
                }

                var fields = { a: 'conversationalUiChat', request: JSON.stringify(body) };
                if (betas) { fields.beta = betas; }
                return Promise.resolve(options.post(new URLSearchParams(fields))).then(asResponse);

            },

            listModels: function() {
                return Promise.resolve((options.models || []).slice());
            }

        };

    }


    models.relay = relay;

})(window.FrameTrailConversationalUI);
