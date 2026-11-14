// AutoX Rhino bootstrap. User source is never wrapped/evaluated here.
// Public storage is a trusted-local-app transport, not an authentication boundary.
(function () {
    var c = /*PHONECTL_SCRIPT_CONFIG*/null;
    var File = java.io.File;
    var lock = new java.util.concurrent.locks.ReentrantLock();
    var result = c.expected;
    var terminal = false;
    var succeeded = false;
    var execution = null;
    var submissionAttempted = false;
    var claim = new File(c.dir, 'claim');
    // A duplicate Intent cannot submit the same script again, even after timeout.
    if (!claim.createNewFile()) return;
    function save() {
        var temp = new File(c.dir, 'receipt.tmp');
        files.write(temp.getPath(), JSON.stringify(result));
        if (!temp.renameTo(new File(c.dir, 'receipt.json'))) throw new Error('Cannot publish script receipt');
    }
    function update(fn) {
        lock.lock();
        try { fn(); save(); } finally { lock.unlock(); }
    }
    function identity(ex) {
        var engine = ex.getEngine();
        result.engineId = Number(ex.getId());
        if (engine) {
            var name = String(engine.getClass().getName());
            result.actualEngine = name === 'com.aiselp.autox.engine.NodeScriptEngine' ? 'node' :
                (name === 'com.stardust.autojs.engine.LoopBasedJavaScriptEngine' || name === 'com.stardust.autojs.engine.RhinoJavaScriptEngine') ? 'rhino' : null;
        }
    }
    function fail(code, message) {
        succeeded = false;
        result.state = 'failed';
        result.error = {code: code, message: String(message).slice(0, 1024)};
        terminal = true;
    }
    function cleanup() {
        // Only after target engine destruction (or definitely before submission).
        // Keep bounded, non-source receipt/metadata for a detached client's status query.
        var source = new File(c.sourcePath);
        if (source.exists() && !source.delete()) throw new Error('Cannot remove owned source');
        ['request.json', 'launcher.js'].forEach(function (name) {
            var f = new File(c.dir, name);
            if (f.exists() && !f.delete()) throw new Error('Cannot remove owned script file');
        });
        update(function () { result.cleanup = 'complete'; });
    }
    try {
        if (Date.now() > c.deadline) {
            update(function () { fail('REQUEST_EXPIRED', 'Request expired before script submission'); });
            cleanup(); return;
        }
        var source = new File(c.sourcePath);
        var digest = java.security.MessageDigest.getInstance('SHA-256');
        var stream = new java.io.FileInputStream(source);
        var bytes = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        try { var count; while ((count = stream.read(bytes)) !== -1) digest.update(bytes, 0, count); }
        finally { stream.close(); }
        var hex = new java.math.BigInteger(1, digest.digest()).toString(16);
        hex = String(hex); while (hex.length < 64) hex = '0' + hex;
        if (hex !== result.sourceHash || Number(source.length()) !== result.sourceBytes) {
            update(function () { fail('SOURCE_CHANGED', 'Public source changed before submission'); });
            cleanup(); return;
        }
        var service = com.stardust.autojs.ScriptEngineService.getInstance();
        var listener = new JavaAdapter(com.stardust.autojs.execution.ScriptExecutionListener, {
            onStart: function (ex) {
                update(function () {
                    identity(ex);
                    if (result.actualEngine !== result.engine) fail('ENGINE_MISMATCH', 'Unexpected native script engine');
                    else result.state = 'started';
                });
            },
            onSuccess: function (ex, value) {
                update(function () { identity(ex); if (!terminal) { succeeded = true; terminal = true; } });
            },
            onException: function (ex, error) {
                update(function () { identity(ex); fail('SCRIPT_EXCEPTION', error); });
            }
        });
        var config = new com.stardust.autojs.execution.ExecutionConfig();
        config.setWorkingDirectory(c.dir);
        // The explicit CLI engine selected source.js vs source.mjs, independent of input suffix.
        // Native ScriptFile preserves Rhino directives/UI and Node ESM/top-level await.
        submissionAttempted = true;
        execution = service.execute(new com.stardust.autojs.script.ScriptFile(c.sourcePath).toSource(), listener, config);
        new File(c.dir, 'request.json').delete();
        // A long-running user script deliberately retains source + one monitor.
        // Client timeout does not cancel either engine and never resubmits.
        while (true) {
            var engine = execution.getEngine();
            if (engine && engine.isDestroyed()) break;
            sleep(100);
        }
        update(function () {
            identity(execution);
            if (succeeded) result.state = 'completed';
            if (!terminal) {
                result.state = 'failed';
                result.error = {code:'SCRIPT_LAUNCH_FAILED', message:'Engine ended without a terminal execution callback'};
            }
        });
        cleanup();
    } catch (error) {
        // Never delete a source whose target may still be running.
        if (!submissionAttempted) {
            update(function () { fail('SCRIPT_LAUNCH_FAILED', 'Native script launcher unavailable: ' + String(error).slice(0, 512)); });
            cleanup();
        }
    }
})();
