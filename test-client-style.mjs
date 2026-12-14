// Offline assertions for the client half (reasoning-box height cap).
// The client bundle runs in the browser; here we pin the contract the DSH
// host actually enforces when scanning loader entries (dsh-client-modules):
//   - `dsh.client` declared with platform "web" ⇒ exports["./client"] MUST exist
//   - the bundle registers window.__ModuleLoader__.load({id: <packageName>, factory})
//   - the factory returns a cordis-plugin-shaped exports ({name, apply})
//   - CSS injection happens at factory scope and targets the stable
//     `_thinkBody` class suffix (hash-proof across ui-chat builds)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// --- package wiring ---
assert.equal(pkg.dsh?.client?.platform, "web", "dsh.client.platform must be web");
assert.equal(pkg.dsh?.client?.immediately, true, "style must apply at boot, not lazily");
assert.deepEqual(pkg.dsh?.client?.inject, ["@deepseek-ai/dsh-client-ui-conversation"], "the stats dock needs the conversation client");
assert.equal(pkg.exports?.["./client"], "./client/client.js", 'exports["./client"] must point at the bundle');
assert.equal(pkg.exports?.["./cordis.patch.yml"], "./cordis.patch.yml", "adding exports must not break the bundle patch subpath");
assert.equal(pkg.exports?.["."], "./lib/index.js", "root export must keep resolving the host half");
assert.ok(pkg.files.includes("client"), "client dir must be packed into installs");

// --- bundle behaviour, executed in a minimal fake DOM ---
const source = readFileSync(new URL("./client/client.js", import.meta.url), "utf8");

const styleTags = [];
const listeners = [];
const fakeDocument = {
	querySelector: () => null,
	createElement: () => {
		const tag = { dataset: {}, textContent: "" };
		styleTags.push(tag);
		return tag;
	},
	head: { appendChild: () => {} },
	body: {},
	addEventListener: (type) => listeners.push(type),
	querySelectorAll: () => [],
};
let registration;
const sandbox = {
	window: { __ModuleLoader__: { load: (reg) => (registration = reg) } },
	document: fakeDocument,
	Element: class {},
	WeakMap,
	MutationObserver: class {
		observe() {}
	},
	requestAnimationFrame: () => {},
};
vm.runInNewContext(source, sandbox, { filename: "client/client.js" });

assert.ok(registration, "bundle must register through __ModuleLoader__.load");
assert.equal(registration.id, pkg.name, "registration id must equal the package name (host derives entry.id from it)");

const fakeRequire = (id) => {
	assert.ok(id === "react" || id === "react-dom", "client bundle may only require react and react-dom");
	return { createPortal: () => null, createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {} };
};
const exportsObj = registration.factory(fakeRequire);
assert.equal(typeof exportsObj.apply, "function", "factory must return a cordis plugin (apply)");
assert.equal(typeof exportsObj.name, "string", "factory must return a cordis plugin (name)");

const slotCalls = [];
const slotCtx = {
	slots: {
		inject: (name, build) => slotCalls.push({ name, build }),
		register: (registration, Component) => ({ registration, Component }),
	},
};
assert.equal(
	exportsObj.inject.join(","),
	"slots,remote,remote.llm,configForms",
	"the dock needs slots; the Models card also reads remote.llm and configForms",
);
exportsObj.apply(slotCtx);
assert.equal(slotCalls[0]?.name, "conversation.composer.dock", "stats line must register into the composer dock");
const dockEntry = slotCalls[0].build();
assert.equal(dockEntry.registration.name, "conversation.composer.dock");
assert.equal(typeof dockEntry.Component, "function", "dock entry must render a component");

// The Settings -> Models card: the page dispatches its per-provider extension
// slot with the settings namespace as the entry key, so the registration key
// must BE that namespace or the card never renders.
const modelsCall = slotCalls.find((call) => call.name === "settings.models.provider-card");
assert.ok(modelsCall, "the Models page must get a provider card");
const modelsEntry = modelsCall.build();
assert.equal(modelsEntry.registration.key, exportsObj.MODELS_KEY, "card must be keyed by its settings namespace");
assert.equal(modelsEntry.registration.key, "claude-driver", "the key must match the host half's Config namespace");
assert.equal(typeof modelsEntry.Component, "function", "the card must render a component");

assert.equal(styleTags.length, 1, "exactly one style tag injected at factory scope");
const css = styleTags[0].textContent;
assert.match(css, /_thinkBody/, "cap must target the stable _thinkBody suffix, not a build hash");
assert.match(css, /max-height:var\(--claude-driver-think-max-height,\s*\d+px\)/, "height must be tunable via CSS variable with a px default");
assert.match(css, /overflow-y:auto/, "capped box must scroll, not clip");
// A squeezed dock must shrink this pill (window names ellipsize first), never
// spill its nowrap text over the neighbouring pill.
assert.match(css, /\.cdb_pill\{[^}]*min-width:0[^}]*overflow:hidden/, "pill must be allowed to shrink and clip its contents");
assert.match(css, /\.cdb_seg\{[^}]*min-width:0/, "segments must be allowed to shrink below their content");
assert.match(css, /\.cdb_name\{[^}]*min-width:0[^}]*overflow:hidden[^}]*text-overflow:ellipsis/, "window names must ellipsize when squeezed");
assert.match(css, /\.cdb_pct\{[^}]*flex:none/, "percentages must stay readable while names shrink");
assert.match(css, /\.cdb_mark\{[^}]*flex:none/, "the brand mark must stay put while segments shrink");
assert.match(source, /className: "cdb_name"/, "segments must render their label with the shrinkable name class");
assert.match(source, /className: "cdb_pct"/, "segments must render their percentage with the pinned class");
assert.equal(styleTags[0].dataset.plugin, "dsh-claude-driver", "style tag must carry the plugin marker the module system claims");
assert.ok(listeners.includes("scroll"), "follow-the-tail must track user scroll to know when to unpin");

// Re-running with the style already present must not duplicate it.
styleTags.length = 0;
sandbox.document.querySelector = () => ({});
registration = void 0;
vm.runInNewContext(source, sandbox, { filename: "client/client.js" });
registration.factory(fakeRequire);
assert.equal(styleTags.length, 0, "second execution must not inject a duplicate style tag");

console.log("test-client-style: all assertions passed");
