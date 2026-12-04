const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../vscode/node_modules/typescript");
const root = path.join(__dirname, "../src/stable/src/vs/workbench/contrib/codexConductor");
function load(file) {
    const context = { exports: {}, require: id => load(path.resolve(path.dirname(file), id.replace(/\.js$/, ".ts"))) };
    vm.runInNewContext(
        ts.transpileModule(fs.readFileSync(file, "utf8"), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText,
        context,
    );
    return context.exports;
}
const { PinPolicyState, validatePinMap } = load(path.join(root, "common/pinPolicy.ts"));
const pin = { editor: { version: "1.0.0", url: "https://example.invalid/editor.vsix" } };
const snapshot = (pins) => ({
    origin: "https://example.invalid/project.git",
    branch: "main",
    commit: "a".repeat(40),
    pins,
});
function accept(state, pins) {
    const remote = snapshot(pins);
    state.acceptRemote(state.beginRemote(remote.origin, remote.branch), remote);
    state.select(pin);
}
test("explicit remote unpin survives persistence and offline startup", () => {
    const state = new PinPolicyState("enforce");
    accept(state, {});
    const restarted = new PinPolicyState("enforce", state.state);
    restarted.select(pin);
    assert.equal(Object.keys(restarted.state.pins).length, 0);
});
test("offline discovery makes no decision and preserves accepted pins", () => {
    const state = new PinPolicyState("enforce");
    accept(state, pin);
    state.beginRemote(snapshot(pin).origin, "main"); // request fails; do not accept an empty response
    state.select({});
    assert.equal(state.state.pins.editor.version, "1.0.0");
});
test("out-of-order responses and wrong repositories cannot overwrite state", () => {
    const state = new PinPolicyState("enforce");
    const a = state.beginRemote("repo", "main");
    const b = state.beginRemote("repo", "main");
    assert.equal(state.acceptRemote(a, { ...snapshot(pin), origin: "repo" }), false);
    assert.equal(state.acceptRemote(b, snapshot(pin)), false);
    assert.equal(state.acceptRemote(b, { ...snapshot({}), origin: "repo" }), true);
});
test("invalid maps are not interpreted as unpins", () => {
    for (const pins of [
        null,
        [],
        { editor: { version: "", url: "" } },
        { editor: { version: "1" } },
    ])
        assert.throws(() => validatePinMap(pins));
});
test("ignore mode ignores pins offline and rollback drops previous remote authority", () => {
    const state = new PinPolicyState("ignore");
    accept(state, pin);
    assert.equal(Object.keys(state.state.pins).length, 0);
    const rollback = new PinPolicyState("enforce", state.state);
    rollback.select({});
    assert.equal(rollback.state.remote, undefined);
});
test("failure persists, same state does not retry, explicit retry advances generation", () => {
    const state = new PinPolicyState("enforce");
    state.select(pin);
    state.block(state.state.generation, "offline");
    const restarted = new PinPolicyState("enforce", state.state);
    restarted.select(pin);
    assert.equal(restarted.state.phase, "blocked");
    const generation = restarted.state.generation;
    restarted.retry();
    assert.equal(restarted.state.phase, "resolving");
    assert.ok(restarted.state.generation > generation);
});
// Exercise the real orchestration method with controlled package/host services.
const file = path.join(root, "browser/codexConductor.ts");
const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
);
const cls = source.statements.find((s) => ts.isClassDeclaration(s));
const method = cls.members
    .find((m) => m.name?.getText(source) === "reconcilePolicy")
    .getText(source);
const ctx = { isEqual: (a, b) => a === b, activePins: value => load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/pinDecisions.ts")).activePins(value), CONDUCTOR_PROFILE_ICON: "repo-pinned" };
vm.runInNewContext(
    ts.transpileModule(`class Harness {${method} ${cls.members.find(m => m.name?.getText(source) === "canLeaveLegacyEditor").getText(source)}};globalThis.Harness=Harness;`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    ctx,
);
function harness(state) {
    const h = new ctx.Harness();
    h.policy = state;
    h.arbiter = { call: async () => true };
    h.workspaceContextService = { getWorkspace: () => ({ id: "project" }) };
    h.persistPolicy = () => {};
    h.storageService = { flush: async () => {} };
    const normal = { id: "default", name: "Default", isDefault: true };
    const pinned = { id: "pinned", name: "Pinned", icon: "repo-pinned" };
    h.userDataProfileService = { currentProfile: normal };
    h.userDataProfilesService = { defaultProfile: normal, profiles: [normal, pinned] };
    h.removeCurrentProjectFromAssociations = () => {};
    h.addProfileAssociation = () => {};
    h.resolveProfileName = () => pinned.name;
    h.getCoreExtensionEntries = () => [];
    h.extensionManagementService = { getInstalled: async () => [] };
    h.extensionService = { whenInstalledExtensionsRegistered: async () => {}, extensions: [] };
    h.validateProfileExtensions = async () => true;
    h.installPinnedExtensions = async () => {};
    h.backfillCoreExtensions = async () => {};
    h.switches = [];
    h.switchProfileAndReload = async (target) => h.switches.push(target.id);
    h.notificationService = { warn() {} };
    return h;
}
test("in-flight installation cannot switch after remote unpin", async () => {
    const state = new PinPolicyState("enforce");
    state.select(pin);
    const h = harness(state);
    h.validateProfileExtensions = async () => false;
    let release, entered;
    const started = new Promise((r) => (entered = r));
    const gate = new Promise((r) => (release = r));
    h.installPinnedExtensions = async () => {
        entered();
        await gate;
    };
    const work = h.reconcilePolicy();
    await started;
    accept(state, {});
    release();
    await work;
    assert.equal(h.switches.length, 0);
});
test("pending transition that failed across restart blocks instead of reloading again", async () => {
    const state = new PinPolicyState("enforce");
    state.select(pin);
    state.switching(state.state.generation, "Pinned");
    const h = harness(new PinPolicyState("enforce", state.state));
    await h.reconcilePolicy();
    await h.reconcilePolicy();
    assert.equal(h.policy.state.phase, "blocked");
    assert.equal(h.switches.length, 0);
});
test("already-running unpinned state needs no reload", async () => {
    const h = harness(new PinPolicyState("enforce"));
    await h.reconcilePolicy();
    await h.reconcilePolicy();
    assert.equal(h.policy.state.phase, "ready");
    assert.equal(h.switches.length, 0);
});
test("offline missing package enters stable failure and does not repeat installation", async () => {
    const state = new PinPolicyState("enforce");
    state.select(pin);
    const h = harness(state);
    let attempts = 0;
    h.validateProfileExtensions = async () => false;
    h.installPinnedExtensions = async () => {
        attempts++;
        throw Error("offline");
    };
    await h.reconcilePolicy();
    await h.reconcilePolicy();
    assert.equal(attempts, 1);
    assert.equal(h.switches.length, 0);
    assert.equal(state.state.phase, "blocked");
});

const { PinPolicyArbiter, EDITOR_WRITER_UNAVAILABLE } = load(
    path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/pinPolicyArbiter.ts"),
);
test("two windows cannot own the same workspace transition", () => {
    const arbiter = new PinPolicyArbiter();
    const epoch = arbiter.acquire("workspace", "window-a");
    assert.equal(arbiter.acquire("workspace", "window-b"), undefined);
    const ticket = arbiter.begin("workspace");
    assert.equal(arbiter.accept("workspace", ticket), true);
    assert.equal(arbiter.valid("workspace", "window-a", epoch), false);
    assert.equal(arbiter.acquire("workspace", "window-b"), undefined);
    arbiter.release("workspace", "window-a");
    assert.notEqual(arbiter.acquire("workspace", "window-b"), undefined);
    assert.equal(arbiter.acquire("workspace", "window-c"), undefined);
});
test("cross-window discovery rejects old responses and repeated snapshots keep leases", () => {
    const arbiter = new PinPolicyArbiter();
    const a = arbiter.begin("workspace");
    const b = arbiter.begin("workspace");
    assert.equal(arbiter.accept("workspace", a), false);
    assert.equal(arbiter.accept("workspace", b), true);
    const lease = arbiter.acquire("workspace", "window");
    const c = arbiter.begin("workspace");
    assert.equal(arbiter.accept("workspace", c, false), true);
    assert.equal(arbiter.valid("workspace", "window", lease), true);
    assert.equal(arbiter.accept("workspace", c), false);
});

const discoveryMethod = cls.members
    .find((m) => m.name?.getText(source) === "awaitDiscovery")
    .getText(source);
const discoveryContext = { timeout: () => new Promise(() => {}) };
vm.runInNewContext(
    ts.transpileModule(
        `class DiscoveryHarness {fileService={exists:async()=>true}; ${discoveryMethod}};globalThis.DiscoveryHarness=DiscoveryHarness;`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    discoveryContext,
);
test("normal startup waits for discovery before profile recovery", async () => {
    const h = new discoveryContext.DiscoveryHarness();
    h.metadataUri = {};
    h.ignorePins = false;
    h.discoveryFinished = false;
    let finish;
    h.discovery = new Promise((resolve) => {
        finish = resolve;
    });
    let completed = false;
    const waiting = h.awaitDiscovery().then(() => {
        completed = true;
    });
    await Promise.resolve();
    assert.equal(completed, false);
    h.discoveryFinished = true;
    finish();
    await waiting;
    assert.equal(completed, true);
});
test("ignore policy does not depend on network discovery", async () => {
    const h = new discoveryContext.DiscoveryHarness();
    h.metadataUri = {};
    h.ignorePins = true;
    await h.awaitDiscovery();
});
test("same-version legacy running packages are not accepted as coordinated packages", async () => {
    const state = new PinPolicyState("ignore");
    const h = harness(state);
    h.ignorePins = true;
    const id = "project-accelerate.codex-editor-extension";
    h.getCoreExtensionEntries = () => [id];
    h.extensionManagementService.getInstalled = async () => [
        { identifier: { id }, manifest: { version: "1", codexProjectPinPolicyVersion: 2 } },
    ];
    h.extensionService.extensions = [{ identifier: { value: id }, version: "1" }];
    await h.reconcilePolicy();
    assert.equal(h.switches.length, 1);
    assert.equal(state.state.phase, "switching");
});

test("offline branch change cannot reuse another branch pin snapshot", () => {
    const state = new PinPolicyState("enforce");
    accept(state, pin);
    state.beginRemote(snapshot(pin).origin, "other");
    state.select({});
    assert.equal(state.state.remote, undefined);
    assert.equal(Object.keys(state.state.pins).length, 0);
});
test("failed startup discovery never releases recovery with a false empty decision", async () => {
    const h = new discoveryContext.DiscoveryHarness();
    h.metadataUri = {};
    h.ignorePins = false;
    h.discoveryFinished = true;
    h.discoveryError = "invalid remote metadata";
    await assert.rejects(h.awaitDiscovery(), /invalid remote metadata/);
});
test("remote change while recovery state is flushing prevents the old reload", async () => {
    const state = new PinPolicyState("enforce");
    state.select(pin);
    const h = harness(state);
    h.storageService.flush = async () => accept(state, {});
    await h.reconcilePolicy();
    assert.equal(h.switches.length, 0);
});

// Regression tests for the cross-repository review findings.
test("healthy packages recover from a persisted temporary block without reloading", async () => {
    const state = new PinPolicyState("enforce");
    accept(state, {});
    state.block(state.state.generation, "startup timeout");
    const restarted = new PinPolicyState("enforce", state.state);
    accept(restarted, {});
    const h = harness(restarted);
    await h.reconcilePolicy();
    assert.equal(restarted.state.phase, "ready");
    assert.equal(h.switches.length, 0);
});
test("a source change immediately fences a paused installation", async () => {
    const state = new PinPolicyState("enforce");
    accept(state, pin);
    const h = harness(state);
    h.validateProfileExtensions = async () => false;
    let entered, release;
    const started = new Promise((r) => (entered = r));
    const gate = new Promise((r) => (release = r));
    h.installPinnedExtensions = async () => {
        entered();
        await gate;
    };
    const work = h.reconcilePolicy();
    await started;
    state.beginRemote("new-origin", "other-branch");
    release();
    await work;
    assert.equal(h.switches.length, 0);
});
test("accepted remote policy preserves explicit unpublished admin intent", () => {
    const state = new PinPolicyState("enforce");
    accept(state, {});
    state.state.localIntent = { editor: { ...pin.editor, timestamp: 20 } };
    accept(state, {});
    assert.equal(state.state.pins.editor.version, "1.0.0");
    state.state.localIntent = { editor: { timestamp: 30 } };
    accept(state, pin);
    assert.equal(state.state.pins.editor.timestamp, 30);
    assert.equal(state.state.pins.editor.version, undefined);
});
test("source changes discard admin intent from the previous repository", () => {
    const state = new PinPolicyState("enforce");
    accept(state, {});
    state.state.localIntent = { editor: { ...pin.editor, timestamp: 20 } };
    state.beginRemote("other", "main");
    state.select({});
    assert.equal(state.state.localIntent, undefined);
    assert.equal(Object.keys(state.state.pins).length, 0);
});
test("non-project folders do not wait for Frontier", async () => {
    const h = new discoveryContext.DiscoveryHarness();
    h.metadataUri = {};
    h.fileService = { exists: async () => false };
    await h.awaitDiscovery();
});
test("a discovery deadline falls back without persisting a block", async () => {
    const h = new discoveryContext.DiscoveryHarness();
    h.metadataUri = {};
    h.discovery = new Promise(() => {});
    h.logService = { warn() {} };
    discoveryContext.timeout = async () => {};
    await h.awaitDiscovery();
    assert.equal(h.discoveryFinished, true);
    discoveryContext.timeout = () => new Promise(() => {});
});

function channelFixture(io = {}, delegate = false) {
    const helper = load(
        path.join(
            __dirname,
            "../src/stable/src/vs/platform/codexPinPolicy/common/metadataPinTextEdit.ts",
        ),
    );
    const context = {
        exports: {},
        require(id) {
            if (id.includes("pinDecisions")) { return load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/pinDecisions.ts")); }
            if (id === "fs") {
                return { promises: io };
            }
            if (id.includes("pinPolicyArbiter")) {
                return { PinPolicyArbiter, EDITOR_WRITER_UNAVAILABLE };
            }
            if (id.includes("metadataPinTextEdit")) {
                return helper;
            }
            if (id.includes("event")) {
                return {
                    Event: { filter: (event, predicate) => listener => event(value => predicate(value) && listener(value)), map: (event, transform) => listener => event(value => listener(transform(value))) },
                    Emitter: class {
                        listeners = [];
                        event = (listener) => {
                            this.listeners.push(listener);
                            return { dispose() {} };
                        };
                        fire(event) {
                            this.listeners.forEach((listener) => listener(event));
                        }
                    },
                };
            }
            throw Error(id);
        },
    };
    vm.runInNewContext(
        ts.transpileModule(
            fs.readFileSync(
                path.join(
                    __dirname,
                    "../src/stable/src/vs/platform/codexPinPolicy/node/pinPolicyChannel.ts",
                ),
                "utf8",
            ),
            { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
        ).outputText,
        context,
    );
    const channel = new context.exports.PinPolicyChannel();
    if (!delegate) channel.requestEditorWrite = async (_context, path, _expected, pins) => io.writeFile(path, helper.replaceMetadataPinsInText(await io.readFile(path), pins), "utf8");
    return channel;
}
async function channelAccept(channel, pins) {
    const source = { origin: "repo", branch: "main" };
    const request = await channel.call("window", "begin", { workspace: "project", source });
    const remote = { ...snapshot(pins), ...source };
    assert.equal(
        await channel.call("window", "accept", { workspace: "project", request, snapshot: remote }),
        true,
    );
    return remote;
}
test("shared-process persistence rejects a superseded remote write", async () => {
    let writes = 0;
    const channel = channelFixture({ readFile: async () => "{}", writeFile: async () => writes++ });
    const old = await channelAccept(channel, pin);
    await channelAccept(channel, {});
    await assert.rejects(
        channel.call("window", "writePins", {
            workspace: "project",
            snapshot: old,
            pins: pin,
            filePath: "/metadata.json",
        }),
        /superseded/,
    );
    assert.equal(writes, 0);
});
test("acceptance cannot overtake an in-flight metadata read and write", async () => {
    let contents = '{"meta":{"other":1e2,"pinnedExtensions":{}}}';
    let entered, release;
    const started = new Promise((r) => (entered = r));
    const gate = new Promise((r) => (release = r));
    const channel = channelFixture({
        readFile: async () => {
            entered();
            await gate;
            return contents;
        },
        writeFile: async (_path, text) => {
            contents = text;
        },
    });
    const old = await channelAccept(channel, pin);
    const write = channel.call("window", "writePins", {
        workspace: "project",
        snapshot: old,
        pins: pin,
        filePath: "/metadata.json",
    });
    await started;
    let accepted = false;
    const newer = channelAccept(channel, { editor: { timestamp: 1 } }).then((remote) => {
        accepted = true;
        return remote;
    });
    await Promise.resolve();
    assert.equal(accepted, false);
    release();
    await write;
    const remote = await newer;
    await channel.call("window", "writePins", {
        workspace: "project",
        snapshot: remote,
        pins: {},
        filePath: "/metadata.json",
    });
    assert.equal(contents, '{"meta":{"other":1e2,"pinnedExtensions":{"editor":{"timestamp":1}}}}');
});
test("renderer disconnect releases transition ownership without an explicit retry", async () => {
    const channel = channelFixture();
    await channel.call("old-window", "acquire", { workspace: "project", owner: "old-session" });
    channel.disconnect("old-window");
    const lease = await channel.call("new-window", "acquire", {
        workspace: "project",
        owner: "new-session",
    });
    assert.equal(typeof lease, "number");
    assert.equal(
        await channel.call("old-window", "valid", {
            workspace: "project",
            owner: "old-session",
            epoch: lease,
        }),
        false,
    );
});

test("pending admin removal is protected from another window remote write until publication", async () => {
    let contents = JSON.stringify({ meta: { pinnedExtensions: pin }, other: 42 });
    const channel = channelFixture({
        readFile: async () => contents,
        writeFile: async (_path, text) => {
            contents = text;
        },
    });
    const remote = await channelAccept(channel, pin);
    await channel.call("admin", "setIntent", {
        workspace: "project",
        filePath: "/metadata.json",
        pins: {},
    });
    await channel.call("other-window", "writePins", {
        workspace: "project",
        filePath: "/metadata.json",
        snapshot: remote,
        pins: pin,
    });
    assert.equal(Object.keys(load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/pinDecisions.ts")).activePins(JSON.parse(contents).meta.pinnedExtensions)).length, 0);
    assert.equal(await channel.call("admin", "clearIntent", { workspace: "project" }), false);
    await channelAccept(channel, JSON.parse(contents).meta.pinnedExtensions);
    assert.equal(await channel.call("admin", "clearIntent", { workspace: "project" }), true);
});
test("disconnect rejects queued work from the old renderer", async () => {
    let entered, release;
    const started = new Promise((r) => (entered = r));
    const gate = new Promise((r) => (release = r));
    const channel = channelFixture({
        readFile: async () => {
            entered();
            await gate;
            return "{}";
        },
        writeFile: async () => {},
    });
    const remote = await channelAccept(channel, pin);
    const writing = channel.call("other", "writePins", {
        workspace: "project",
        snapshot: remote,
        pins: pin,
        filePath: "/metadata.json",
    });
    await started;
    const queued = channel.call("closing", "acquire", { workspace: "project", owner: "old" });
    const rejection = assert.rejects(queued, /disconnected/);
    channel.disconnect("closing");
    release();
    await writing;
    await rejection;
    assert.equal(
        typeof (await channel.call("new", "acquire", { workspace: "project", owner: "new" })),
        "number",
    );
});
test("ignore-mode acceptance normalizes malformed remote pins before validation", async () => {
    const constructor = cls.members.find((m) => ts.isConstructorDeclaration(m));
    let handler;
    function visit(node) {
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(source).endsWith("registerCommand") &&
            node.arguments[0]?.text === "codex.conductor.acceptRemotePinSnapshot"
        ) {
            handler = node.arguments[1].getText(source);
        }
        ts.forEachChild(node, visit);
    }
    visit(constructor);
    const context = { validatePinMap };
    vm.runInNewContext(
        ts.transpileModule(
            "class Acceptance {accept=" + handler + "};globalThis.Acceptance=Acceptance;",
            { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
        ).outputText,
        context,
    );
    const h = new context.Acceptance();
    h.ignorePins = true;
    h.policySession = "session";
    h.remoteCheck = { request: 1, origin: "repo", branch: "main" };
    h.policy = new PinPolicyState("ignore");
    h.persistPolicy = () => {};
    h.policyStatus = () => h.policy.state;
    h.workspaceContextService = { getWorkspace: () => ({ id: "project" }) };
    h.arbiter = {
        call: async (_command, arg) => {
            h.policy.acceptRemote(
                h.policy.beginRemote(arg.snapshot.origin, arg.snapshot.branch),
                arg.snapshot,
            );
            h.policy.select({});
            return true;
        },
    };
    const result = await h.accept(null, {
        session: "session",
        request: 1,
        snapshot: {
            origin: "repo",
            branch: "main",
            commit: "a".repeat(40),
            pins: { editor: { version: "", url: "" } },
        },
    });
    assert.equal(result.accepted, true);
    assert.equal(Object.keys(result.pins).length, 0);
});

test("reconnecting the coordinator does not reset an interrupted transition into another install", () => {
    const eventMethod = cls.members
        .find((m) => m.name?.getText(source) === "onPinPolicyEvent")
        .getText(source);
    const context = {};
    vm.runInNewContext(
        ts.transpileModule(`class Events {${eventMethod}};globalThis.Events=Events;`, {
            compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).outputText,
        context,
    );
    const h = new context.Events();
    h.policy = new PinPolicyState("enforce");
    accept(h.policy, pin);
    const generation = h.policy.state.generation;
    h.policy.preparing(generation, "Pinned");
    h.workspaceContextService = { getWorkspace: () => ({ id: "project" }) };
    h.persistPolicy = () => {};
    h.arbitrationEpoch = 0;
    h.onPinPolicyEvent({ workspace: "project", invalidate: true, snapshot: snapshot(pin) });
    assert.equal(h.policy.state.phase, "preparing");
    assert.equal(h.policy.state.generation, generation);
    h.activeRecoveryGeneration = generation;
    h.onPinPolicyEvent({ workspace: "project", invalidate: true, snapshot: snapshot(pin) });
    assert.equal(h.policy.state.phase, "resolving");
    assert.ok(h.policy.state.generation > generation);
});
test("a late IPC acknowledgement cannot replay pins over a newer unpin event", async () => {
    let handler;
    function visit(node) {
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(source).endsWith("registerCommand") &&
            node.arguments[0]?.text === "codex.conductor.acceptRemotePinSnapshot"
        ) {
            handler = node.arguments[1].getText(source);
        }
        ts.forEachChild(node, visit);
    }
    visit(cls.members.find((m) => ts.isConstructorDeclaration(m)));
    const context = { validatePinMap };
    vm.runInNewContext(
        ts.transpileModule("class Accept {invoke=" + handler + "};globalThis.Accept=Accept;", {
            compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).outputText,
        context,
    );
    const h = new context.Accept();
    h.policy = new PinPolicyState("enforce");
    h.policySession = "session";
    h.remoteCheck = { origin: snapshot(pin).origin, branch: "main", request: 1 };
    h.workspaceContextService = { getWorkspace: () => ({ id: "project" }) };
    h.policyStatus = () => h.policy.state;
    h.arbiter = {
        call: async () => {
            accept(h.policy, {});
            return true;
        },
    };
    const result = await h.invoke(null, {
        session: "session",
        request: 1,
        snapshot: snapshot(pin),
    });
    assert.equal(result.accepted, false);
    assert.equal(Object.keys(h.policy.state.remote.pins).length, 0);
});
test("resetting intent does not erase newer timestamped decisions on disk", async () => {
    let contents = "{}";
    const channel = channelFixture({
        readFile: async () => contents,
        writeFile: async (_path, text) => {
            contents = text;
        },
    });
    const remote = await channelAccept(channel, {});
    await channel.call("admin", "setIntent", {
        workspace: "project",
        filePath: "/metadata.json",
        pins: pin,
    });
    await channel.call("updated-project", "resetIntent", { workspace: "project" });
    await channelAccept(channel, {});
    await channel.call("updated-project", "writePins", {
        workspace: "project",
        filePath: "/metadata.json",
        snapshot: remote,
        pins: {},
    });
    assert.equal(JSON.parse(contents).meta.pinnedExtensions.editor.version, "1.0.0");
});

test("Project Update can stage ignored malformed pins without blocking open", async () => {
    let handler;
    function visit(node) {
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(source).endsWith("registerCommand") &&
            node.arguments[0]?.text === "codex.conductor.stageProjectPinSnapshot"
        ) {
            handler = node.arguments[1].getText(source);
        }
        ts.forEachChild(node, visit);
    }
    visit(cls.members.find((m) => ts.isConstructorDeclaration(m)));
    const context = {
        PinPolicyState,
        URI: { parse: () => ({ scheme: "file", toString: () => "/project" }) },
        StorageScope: { APPLICATION: 0 },
        StorageTarget: { MACHINE: 0 },
    };
    vm.runInNewContext(
        ts.transpileModule("class Stage {invoke=" + handler + "};globalThis.Stage=Stage;", {
            compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).outputText,
        context,
    );
    const h = new context.Stage();
    h.ignorePins = true;
    let staged;
    h.storageService = {
        store: (_key, value) => {
            staged = JSON.parse(value);
        },
        flush: async () => {},
    };
    await h.invoke(null, {
        workspace: "file:///project",
        snapshot: snapshot({ editor: { version: "", url: "" } }),
    });
    assert.equal(Object.keys(staged.pins).length, 0);
});

test("profile recovery waits until accepted metadata is actually saved", async () => {
    const state = new PinPolicyState("enforce");
    accept(state, pin);
    const h = harness(state);
    h.arbiter = { call: async () => false };
    await h.reconcilePolicy();
    assert.equal(state.state.phase, "blocked");
    assert.match(state.state.error, /must be saved/);
    assert.equal(h.switches.length, 0);
    h.arbiter = { call: async () => true };
    await h.reconcilePolicy();
    assert.equal(h.switches.length, 1);
});
test("offline cached snapshots can finish persistence after a shared-process restart", async () => {
    let contents = JSON.stringify({ meta: { pinnedExtensions: pin } });
    const channel = channelFixture({
        readFile: async () => contents,
        writeFile: async (_path, text) => {
            contents = text;
        },
    });
    await channel.call("window", "begin", {
        workspace: "project",
        source: { branch: "main", origin: "repo" },
    });
    const remote = { ...snapshot({}), origin: "repo" };
    await channel.call("window", "writePins", {
        workspace: "project",
        filePath: "/metadata.json",
        snapshot: remote,
        pins: {},
    });
    assert.equal(Object.keys(JSON.parse(contents).meta.pinnedExtensions).length, 0);
    assert.equal(
        await channel.call("window", "isSaved", { workspace: "project", snapshot: remote }),
        true,
    );
});

for (const [indent, newline] of [["    ", "\n"], ["  ", "\r\n"], ["\t", "\n"]]) {
    test(`targeted pin writes preserve indentation ${JSON.stringify(indent)} and line endings ${JSON.stringify(newline)}`, () => {
        const { replaceMetadataPinsInText } = load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/metadataPinTextEdit.ts"));
        const pins = { editor: { version: "1", url: "https://example.invalid/editor.vsix" } };
        const original = JSON.stringify({ meta: { keep: "unchanged", pinnedExtensions: {} }, other: 100 }, null, indent).replace(/\n/g, newline).replace('100', '1e2');
        const expected = JSON.stringify({ meta: { keep: "unchanged", pinnedExtensions: pins }, other: 100 }, null, indent).replace(/\n/g, newline).replace('100', '1e2');
        assert.equal(replaceMetadataPinsInText(original, pins), expected);
        assert.equal(replaceMetadataPinsInText(expected, {}), original);
        assert.equal(replaceMetadataPinsInText(expected, pins), expected);
        const missing = JSON.stringify({ meta: {} }, null, indent).replace(/\n/g, newline);
        assert.equal(replaceMetadataPinsInText(missing, pins), JSON.stringify({ meta: { pinnedExtensions: pins } }, null, indent).replace(/\n/g, newline));
    });
}

const decisions = load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/pinDecisions.ts"));

test("timestamp decisions merge independently and removals survive stale pins", () => {
    const { mergePinDecisions, activePins } = decisions;
    const old = { version: "1", url: "https://example.invalid/1.vsix" };
    const next = { version: "2", url: "https://example.invalid/2.vsix" };
    const merged = mergePinDecisions({ editor: { timestamp: 20 }, frontier: { ...old, timestamp: 10 } }, { editor: { ...old, timestamp: 10 }, frontier: { ...next, timestamp: 30 } });
    assert.equal(merged.editor.timestamp, 20);
    assert.equal(merged.editor.version, undefined);
    assert.equal(merged.frontier.version, "2");
    assert.deepEqual(Object.keys(activePins(merged)), ["frontier"]);
    assert.equal(JSON.stringify(mergePinDecisions(merged, { editor: old })), JSON.stringify(merged));
    assert.equal(mergePinDecisions({ editor: old }, { editor: { timestamp: 0 } }).editor.timestamp, 0);
    assert.equal(mergePinDecisions({ editor: { timestamp: 0 } }, {}).editor.timestamp, 0);
    assert.equal(Object.keys(mergePinDecisions({ editor: old }, {})).length, 0);
});
test("explicit edits stamp only their extension and preserve clocks across merges", () => {
    const { editPinDecisions, mergePinDecisions } = decisions;
    const pin = { version: "1", url: "https://example.invalid/1.vsix" };
    const current = { editor: { ...pin, timestamp: 100 }, frontier: { ...pin, timestamp: 50 } };
    const removed = editPinDecisions(current, { editor: null }, 90);
    assert.equal(removed.editor.timestamp, 101);
    assert.deepEqual(Object.keys(removed.editor), ["timestamp"]);
    assert.equal(removed.frontier.timestamp, 50);
    const repinned = editPinDecisions(removed, { editor: pin }, 102);
    assert.equal(repinned.editor.timestamp, 102);
    assert.equal(repinned.editor.version, "1");
    assert.equal(mergePinDecisions(repinned, removed).editor.timestamp, 102);
});
test("invalid timestamps and incomplete pins fail closed", () => {
    for (const entry of [{ timestamp: -1 }, { timestamp: "1" }, { timestamp: NaN }, { timestamp: Infinity }, { timestamp: 1.5 }, { timestamp: Number.MAX_SAFE_INTEGER + 1 }, {}, { timestamp: 1, version: "1" }, { timestamp: 1, version: "", url: "" }]) {
        assert.throws(() => decisions.validatePinDecisions({ editor: entry }));
    }
});

test("timestamp-only changes do not reset a completed recovery or trigger reloads", async () => {
    const state = new PinPolicyState("enforce");
    const first = { editor: { ...pin.editor, timestamp: 10 } };
    accept(state, first);
    state.ready(state.state.generation);
    const generation = state.state.generation;
    accept(state, { editor: { ...pin.editor, timestamp: 20 } });
    assert.equal(state.state.generation, generation);
    assert.equal(state.state.phase, "ready");
    accept(state, { editor: { timestamp: 30 } });
    const restarted = new PinPolicyState("enforce", state.state);
    restarted.select(first); // offline, stale disk cannot revive an accepted removal
    assert.equal(restarted.state.pins.editor.timestamp, 30);
    const h = harness(restarted);
    await h.reconcilePolicy();
    assert.equal(h.switches.length, 0);
    assert.equal(restarted.state.phase, "ready");
});
test("queued admin edits preserve other extensions and a newer remote edit beats pending intent", async () => {
    let contents = JSON.stringify({ meta: { pinnedExtensions: { editor: { ...pin.editor, timestamp: 10 }, frontier: { ...pin.editor, timestamp: 10 } } }, keep: "yes" }, null, 4);
    const channel = channelFixture({ readFile: async () => contents, writeFile: async (_path, text) => { contents = text; } });
    await channelAccept(channel, {});
    await Promise.all([
        channel.call("one", "setIntent", { workspace: "project", filePath: "/metadata.json", edits: { editor: null } }),
        channel.call("two", "setIntent", { workspace: "project", filePath: "/metadata.json", edits: { frontier: { ...pin.editor, version: "2" } } }),
    ]);
    const saved = JSON.parse(contents).meta.pinnedExtensions;
    assert.equal(saved.editor.version, undefined);
    assert.equal(saved.frontier.version, "2");
    assert.ok(saved.editor.timestamp > 10);
    assert.ok(saved.frontier.timestamp > 10);
    assert.ok(contents.includes('\n        "pinnedExtensions": {\n            "editor": {\n                "timestamp":'));
    const remotePins = { editor: { ...pin.editor, timestamp: saved.editor.timestamp + 1 }, frontier: saved.frontier };
    const remote = await channelAccept(channel, remotePins);
    await channel.call("two", "writePins", { workspace: "project", filePath: "/metadata.json", pins: remotePins, snapshot: remote });
    assert.equal(JSON.parse(contents).meta.pinnedExtensions.editor.version, "1.0.0");
    assert.equal(JSON.parse(contents).keep, "yes");
    assert.equal(await channel.call("one", "clearIntent", { workspace: "project" }), true);
});

test("ignore policy clears legacy malformed pin entries without interpreting them", async () => {
    let contents = '{"meta":{"pinnedExtensions":{"editor":{"version":"","url":""}}}}';
    const channel = channelFixture({ readFile: async () => contents, writeFile: async (_path, text) => { contents = text; } });
    const remote = await channelAccept(channel, {});
    await channel.call("window", "writePins", { workspace: "project", filePath: "/metadata.json", pins: {}, snapshot: remote, ignorePins: true });
    assert.equal(contents, '{"meta":{"pinnedExtensions":{}}}');
});
test("restoring an intent after restart preserves its original timestamp", async () => {
    const removal = { editor: { timestamp: 20 } };
    let contents = JSON.stringify({ meta: { pinnedExtensions: removal } });
    const channel = channelFixture({ readFile: async () => contents, writeFile: async (_path, text) => { contents = text; } });
    await channelAccept(channel, { editor: { ...pin.editor, timestamp: 10 } });
    await channel.call("window", "setIntent", { workspace: "project", filePath: "/metadata.json", pins: removal, restoreIntent: true });
    assert.deepEqual(JSON.parse(contents).meta.pinnedExtensions, removal);
});

test("clearing superseded intent cannot certify an unsaved remote decision", async () => {
    let contents = JSON.stringify({ meta: { pinnedExtensions: {} } });
    const channel = channelFixture({ readFile: async () => contents, writeFile: async (_path, text) => { contents = text; } });
    await channelAccept(channel, {});
    await channel.call("window", "setIntent", { workspace: "project", filePath: "/metadata.json", edits: { editor: null } });
    const timestamp = JSON.parse(contents).meta.pinnedExtensions.editor.timestamp;
    const remote = await channelAccept(channel, { editor: { timestamp: timestamp + 1, ...pin.editor } });
    assert.equal(await channel.call("window", "clearIntent", { workspace: "project" }), true);
    assert.equal(await channel.call("window", "isSaved", { workspace: "project", snapshot: remote }), false);
});

test("native pin writes refuse dirty metadata before sending IPC", async () => {
    for (const command of ["codex.conductor.setAdminPinIntent", "codex.conductor.writeProjectPins"]) {
        let handler;
        function visit(node) {
            if (ts.isCallExpression(node) && node.expression.getText(source).endsWith("registerCommand") && node.arguments[0]?.text === command) { handler = node.arguments[1].getText(source); }
            ts.forEachChild(node, visit);
        }
        visit(cls.members.find(m => ts.isConstructorDeclaration(m)));
        const context = { validatePinMap };
        vm.runInNewContext(ts.transpileModule("class Writer {invoke=" + handler + "};globalThis.Writer=Writer;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
        const h = new context.Writer(); h.metadataUri = { fsPath: "/metadata.json" };
        h.policy = new PinPolicyState("enforce"); accept(h.policy, {});
        h.textFileService = { isDirty: () => true };
        h.arbiter = { call: () => { throw Error("Unexpected write"); } };
        await assert.rejects(h.invoke(null, command.endsWith("writeProjectPins") ? { generation: h.policy.state.generation } : {}), /Save metadata.json/);
    }
});

test("profile validation requires a usable Frontier package for both pinned and unpinned projects", async () => {
    const id = "frontier-rnd.frontier-authentication";
    const validate = cls.members.find(m => m.name?.getText(source) === "validateProfileExtensions");
    const code = ts.transpileModule(`class Validator { ${validate.getText(source)} }`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const validator = vm.runInNewContext(code + "\nnew Validator()");
    const frontier = { identifier: { id }, manifest: { version: "0.11.0" }, isValid: false };
    validator.extensionManagementService = { getInstalled: async () => [frontier] };
    validator.getCoreExtensionEntries = () => [id];
    for (const pins of [{}, { [id]: { version: frontier.manifest.version } }]) {
        frontier.isValid = false;
        assert.equal(await validator.validateProfileExtensions({}, pins), false);
        frontier.isValid = true;
        assert.equal(await validator.validateProfileExtensions({}, pins), true);
    }
});

for (const scenario of ["stale path", "same-version drift", "scanner already repaired disk"]) {
    test(`offline Editor pin uses Default Frontier after ${scenario} and reloads only once`, async () => {
        const frontier = "frontier-rnd.frontier-authentication";
        const editor = "project-accelerate.codex-editor-extension";
        const version = "0.11.0";
        const healthy = { identifier: { id: frontier }, manifest: { version }, location: frontier + "-" + version, isValid: true };
        const stale = { ...healthy, location: healthy.location + "-universal", isValid: scenario === "same-version drift" };
        const pinnedEditor = { identifier: { id: editor }, manifest: { version: "0.32.0" }, isValid: true };
        const state = new PinPolicyState("enforce");
        state.select({ [editor]: { version: "0.32.0", url: "https://example.invalid/editor.vsix" } });
        state.block(state.state.generation, "Previous profile transition did not complete.");
        let targetFrontier = scenario === "scanner already repaired disk" ? healthy : stale;
        let copies = 0;
        function windowFor(policy, running) {
            const h = harness(policy);
            const [normal, pinned] = h.userDataProfilesService.profiles;
            normal.extensionsResource = "default/extensions.json";
            pinned.extensionsResource = "pinned/extensions.json";
            h.userDataProfileService.currentProfile = pinned;
            h.getCoreExtensionEntries = () => [frontier, editor];
            h.extensionService.extensions = [running, pinnedEditor].map(e => ({
                identifier: { value: e.identifier.id }, version: e.manifest.version, extensionLocation: e.location,
            }));
            const local = {
                getInstalled: async (_, profile) => profile === normal.extensionsResource ? [healthy] : [targetFrontier, pinnedEditor],
                installExtensionsFromProfile: async (ids, from, to) => {
                    assert.equal(ids.length, 1);
                    assert.equal(ids[0].id, frontier);
                    assert.equal(from, normal.extensionsResource);
                    assert.equal(to, pinned.extensionsResource);
                    targetFrontier = healthy;
                    copies++;
                },
            };
            h.extensionManagementService = local;
            h.extensionServers = { localExtensionManagementServer: { extensionManagementService: local } };
            for (const name of ["validateProfileExtensions", "backfillCoreExtensions"]) {
                const member = cls.members.find(m => m.name?.getText(source) === name);
                const js = ts.transpileModule(`class Probe { ${member.getText(source)} }`, {
                    compilerOptions: { target: ts.ScriptTarget.ES2022 },
                }).outputText;
                h[name] = vm.runInNewContext(js + "; Probe.prototype." + name);
            }
            return h;
        }
        const first = windowFor(state, stale);
        await first.reconcilePolicy();
        assert.deepEqual(first.switches, ["pinned"]);
        const saved = JSON.parse(JSON.stringify(state.state));
        const restarted = windowFor(new PinPolicyState("enforce", saved), healthy);
        await restarted.reconcilePolicy();
        assert.equal(restarted.policy.state.phase, "ready");
        assert.deepEqual(restarted.switches, []);
        const incompleteRestart = windowFor(new PinPolicyState("enforce", saved), stale);
        const warnings = [];
        incompleteRestart.notificationService.warn = message => warnings.push(message);
        await incompleteRestart.reconcilePolicy();
        assert.equal(incompleteRestart.policy.state.phase, "blocked");
        assert.deepEqual(incompleteRestart.switches, []);
        await incompleteRestart.reconcilePolicy();
        assert.deepEqual(incompleteRestart.switches, []);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /Retry Project Extension Recovery/);
        assert.equal(copies, scenario === "scanner already repaired disk" ? 0 : 1);
        const offline = windowFor(new PinPolicyState("enforce", saved), healthy);
        offline.logService = { warn() {} };
        offline.extensionServers.localExtensionManagementServer.extensionManagementService = {
            getInstalled: async () => { throw Error("Default unreadable"); },
        };
        await offline.reconcilePolicy();
        assert.equal(offline.policy.state.phase, "ready");
        assert.deepEqual(offline.switches, []);
        offline.extensionService.extensions[0].extensionLocation = stale.location;
        await assert.rejects(offline.reconcilePolicy(), /Default unreadable/);
    });
}

test("only the requesting Editor may acknowledge a pin save; disconnect releases the queue", async () => {
    const channel = channelFixture({ readFile: async () => '{"meta":{}}' }, true);
    const remote = await channelAccept(channel, pin);
    const request = new Promise(resolve => channel.listen("window", "editorWrite")(resolve));
    const write = channel.call("window", "writePins", { workspace: "project", filePath: "/metadata.json", pins: pin, snapshot: remote });
    const edit = await request;
    assert.equal(edit.pins.editor.version, "1.0.0");
    await channel.call("other", "finishEditorWrite", { writeId: edit.id });
    const rejected = assert.rejects(write, /disconnected/);
    channel.disconnect("window");
    await rejected;
    assert.equal(await channel.call("other", "isSaved", { workspace: "project", snapshot: remote }), false);
});

test("pin persistence completes only after Editor saves and acknowledges", async () => {
    const channel = channelFixture({ readFile: async () => '{"meta":{}}' }, true);
    const remote = await channelAccept(channel, pin);
    const request = new Promise(resolve => channel.listen("window", "editorWrite")(resolve));
    const pending = channel.call("window", "writePins", { workspace: "project", filePath: "/metadata.json", pins: pin, snapshot: remote });
    const edit = await request;
    assert.deepEqual(Object.keys(edit.expected), []);
    assert.equal(edit.pins.editor.version, remote.pins.editor.version);
    await channel.call("window", "finishEditorWrite", { writeId: edit.id });
    await pending;
    assert.equal(await channel.call("window", "isSaved", { workspace: "project", snapshot: remote }), true);
});

test("only a verified Editor removal can leave a legacy profile before its replacement saves", async () => {
    const editor = "project-accelerate.codex-editor-extension";
    const state = new PinPolicyState("enforce");
    const unpin = snapshot({ [editor]: { timestamp: 42 } });
    state.acceptRemote(state.beginRemote(unpin.origin, unpin.branch), unpin);
    state.select({});
    const h = harness(state);
    h.userDataProfileService.currentProfile = h.userDataProfilesService.profiles[1];
    h.arbiter.call = async command => command !== "isSaved";
    assert.equal(h.canLeaveLegacyEditor(snapshot({}), {}), true); // Legacy remote removal
    assert.equal(h.canLeaveLegacyEditor(snapshot({ [editor]: pin.editor }), {}), false);
    assert.equal(h.canLeaveLegacyEditor(unpin, { [editor]: pin.editor }), false);
    await h.reconcilePolicy();
    assert.deepEqual(h.switches, []);
    h.deferredEditorUnpin = state.state.remote;
    await h.reconcilePolicy();
    assert.deepEqual(h.switches, ["default"]);
    h.userDataProfileService.currentProfile = h.userDataProfilesService.defaultProfile;
    await h.reconcilePolicy();
    assert.equal(state.state.phase, "blocked");
    assert.deepEqual(h.switches, ["default"]);
    h.arbiter.call = async () => true;
    await h.reconcilePolicy();
    assert.equal(state.state.phase, "ready");
});

test("legacy writer absence permits discovery to restore existing intent but cannot acknowledge a new admin edit", async () => {
    const channel = channelFixture({ readFile: async () => '{"meta":{}}' }, true);
    channel.listen("window", "editorWrite")(edit => channel.call("window", "finishEditorWrite", { writeId: edit.id, failure: EDITOR_WRITER_UNAVAILABLE }));
    const input = { workspace: "project", filePath: "/metadata.json", pins: pin };
    await channel.call("window", "setIntent", { ...input, restoreIntent: true });
    await assert.rejects(channel.call("window", "setIntent", { ...input, edits: { editor: null } }), /no metadata writer/);
});

function legacyWriterFixture() {
    const id = "project-accelerate.codex-editor-extension";
    const writer = "codex.saveProjectPinEdit";
    const expected = { [id]: { ...pin.editor, timestamp: 10 } };
    const pins = { [id]: { timestamp: 20 } };
    const f = { activated: true, registered: false, dirty: false, reads: 0, writes: 0,
        text: JSON.stringify({ meta: { pinnedExtensions: expected }, other: true }),
        command: async () => { throw Error(`command '${writer}' not found`); },
        onRead: () => {} };
    const member = cls.members.find(m => m.name?.getText(source) === "saveRequestedPins");
    const context = { Error, EDITOR_WRITE_COMMAND: writer, EDITOR_WRITER_UNAVAILABLE,
        equals: require("node:util").isDeepStrictEqual, JSON, VSBuffer: { fromString: Buffer.from },
        CommandsRegistry: { getCommand: () => f.registered },
        ...load(path.join(__dirname, "../src/stable/src/vs/platform/codexPinPolicy/common/metadataPinTextEdit.ts")) };
    vm.runInNewContext(ts.transpileModule(`class Harness { ${member.getText(source)} }; globalThis.h = new Harness()`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
    const h = context.h;
    h.productService = { version: "1.108.18126" };
    h.metadataUri = { fsPath: "/project/metadata.json" };
    h.commands = { executeCommand: () => f.command() };
    h.extensionService = { extensions: [{ identifier: { value: id } }], getExtensionsStatus: () => ({ [id]: { activationTimes: f.activated } }) };
    h.textFileService = { isDirty: () => f.dirty };
    h.fileService = {
        readFile: async () => { f.onRead(++f.reads); return { value: Buffer.from(f.text), mtime: 10, etag: "read-token" }; },
        writeFile: async (_uri, content, options) => {
            assert.equal(options.etag, "read-token"); assert.equal(options.mtime, 10);
            f.writes++; f.text = content.toString();
        },
    };
    f.floor = () => h.saveRequestedPins(h.metadataUri.fsPath, {}, {}, true);
    f.run = () => h.saveRequestedPins(h.metadataUri.fsPath, expected, pins);
    return f;
}

test("legacy binary fallback rebases unrelated edits and verifies a timestamp-only removal", async () => {
    const f = legacyWriterFixture();
    f.onRead = n => { if (n === 2) f.text = f.text.replace('"other":true', '"other":  42'); };
    await f.run();
    assert.match(f.text, /"other":  42/);
    assert.equal(JSON.parse(f.text).meta.pinnedExtensions["project-accelerate.codex-editor-extension"].timestamp, 20);
    assert.equal(f.writes, 1);
    assert.equal(f.reads, 5);
});

test("writer success, pending commands, activation, and save failures cannot trigger a second writer", async () => {
    const f = legacyWriterFixture();
    let finish;
    f.command = () => new Promise(resolve => { finish = resolve; });
    const pending = f.run();
    await Promise.resolve();
    assert.equal(f.reads, 0);
    finish(); await pending;
    assert.equal(f.writes, 0);
    for (const setup of [
        f => { f.activated = false; }, f => { f.registered = true; }, f => { f.dirty = true; },
        f => { f.command = async () => { throw Error("writer failed"); }; },
        f => { f.onRead = n => { if (n === 2) f.text = f.text.replace('"timestamp":10', '"timestamp":30'); }; },
        f => { f.onRead = n => { if (n === 2) f.dirty = true; }; },
    ]) {
        const f = legacyWriterFixture(); setup(f); await assert.rejects(f.run()); assert.equal(f.writes, 0);
    }
    const raced = legacyWriterFixture();
    raced.onRead = n => { if (n === 3) raced.text = '{"meta":{}}'; };
    await assert.rejects(raced.run(), /verified/);
    assert.equal(raced.writes, 1);
});

test("legacy floor and pin removal survive either write order", async () => {
    for (const floorFirst of [true, false]) {
        const f = legacyWriterFixture();
        if (floorFirst) { await f.floor(); await f.run(); }
        else { await f.run(); await f.floor(); }
        const { meta } = JSON.parse(f.text);
        assert.equal(meta.requiredBinary.codexBinary, "1.108.18126");
        assert.deepEqual(Object.values(meta.pinnedExtensions), [{ timestamp: 20 }]);
        await f.floor();
        assert.equal(f.writes, 2);
    }
});

test("legacy floor preserves a concurrent higher version and defers to the Editor", async () => {
    const f = legacyWriterFixture();
    f.onRead = n => { if (n === 2) f.text = f.text.replace('"meta":{', '"meta":{"requiredBinary":{"codexBinary":"1.109.1"},'); };
    await f.floor();
    assert.equal(f.writes, 0);
    for (const key of ["registered", "dirty", "activated"]) {
        const fixture = legacyWriterFixture();
        fixture[key] = key !== "activated";
        if (key === "registered") { await fixture.floor(); }
        else { await assert.rejects(fixture.floor()); }
        assert.equal(fixture.writes, 0);
    }
});
