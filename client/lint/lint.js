/*
 * FrameTrail-Conversational-UI — lint (FrameTrailConversationalUI.lint):
 * FrameTrail's checks of a hypervideo beyond its schemas (FrameTrailLint,
 * which FrameTrail loads with its serializer), run on a store. The rules,
 * their ids, severities and messages are FrameTrail's: FrameTrailLint.RULES,
 * its tests/fixtures/lint/ and the rules in its tests/README.md.
 *
 *     var result = ConversationalUI.lint.run(store);              // every rule
 *     ConversationalUI.lint.run(store, { rules: ['chapter-order'] });
 *     // → { errors, warnings, findings: [{ rule, severity, kind, ref, creator?, related?, message }] }
 *
 * It reads the store's items as stored, its chapters, its time (getInfo) and subtitles, and where the store knows them the resources (resources()), the tag definitions (tagdefinitions()) and the declared viewer variables (variables()). The editor's store knows none of them, so there the rules that need them find nothing (unknown-resource, those about tags' groups, variable-unknown). Code snippets are no kind of the edit API (FrameTrail has no editor for them), so they are read from the hypervideo's contents.
 */

(function(ConversationalUI) {

    var isObject = ConversationalUI.ops.util.isObject;

    var validatorInstance = null;


    // FrameTrail's lint, read when it is needed: FrameTrail loads it before any extension.
    function frameTrailLint() {
        if (!window.FrameTrailLint) {
            throw new Error('FrameTrail-Conversational-UI: the check of changes needs FrameTrail\'s FrameTrailLint (1.4.2 or later)');
        }
        return window.FrameTrailLint;
    }

    // The code snippets of a hypervideo.json, as stored.
    function codeSnippetsOf(hypervideo) {
        var contents = (isObject(hypervideo) && Array.isArray(hypervideo.contents)) ? hypervideo.contents : [];
        return contents.filter(function(item) { return isObject(item) && item['frametrail:type'] === 'CodeSnippet'; });
    }

    /**
     * I read what FrameTrailLint.run() reads from a store: the hypervideo,
     * its time, items, chapters (sorted), subtitles and, where the store has
     * them, the resources, tag definitions and declared variables.
     */
    function collect(store) {

        var info       = store.getInfo() || {},
            hypervideo = store.getHypervideo();

        return {
            hypervideo:   hypervideo,
            info:         { start: info.start, end: info.end },
            overlays:     store.list('overlays'),
            annotations:  store.list('annotations'),
            codeSnippets: codeSnippetsOf(hypervideo),
            chapters:     store.list('chapters'),
            subtitles:    store.list('subtitles').filter(isObject).map(function(file) {
                              var entry = store.get('subtitles', file.srclang);
                              return { lang: String(file.srclang), vtt: (entry && typeof entry.vtt === 'string') ? entry.vtt : null };
                          }),
            resources:    (typeof store.resources === 'function') ? store.resources() : null,
            tagdefinitions: (typeof store.tagdefinitions === 'function') ? store.tagdefinitions() : null,
            variables:    (typeof store.variables === 'function') ? store.variables() : null
        };

    }

    /**
     * I lint the hypervideo of a store: { errors, warnings, findings }.
     *
     * @param {Object} store a store of the operations (ops.modelStore, ops.liveStore)
     * @param {Object} [options] { rules: [ids] } to run only these
     */
    function run(store, options) {
        return frameTrailLint().run(collect(store), options);
    }

    // The errors of a lint result against FrameTrailLint.RESULT_SCHEMA.
    function validateResult(result) {
        var schema = frameTrailLint().RESULT_SCHEMA;
        if (!validatorInstance) {
            validatorInstance = window.FrameTrailSchema.create([schema]);
        }
        return validatorInstance.validate(schema.$id, result);
    }


    ConversationalUI.lint = {
        collect:        collect,
        run:            run,
        validateResult: validateResult
    };

})(window.FrameTrailConversationalUI);
