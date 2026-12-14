// The Settings -> Models card reads live services off the client context.
//
// A cordis service that a plugin never declared in its `inject` list is served
// as a guarded proxy: reading it throws
//   cannot get property "<path>" without inject
// That is exactly how the first shipped version of this card died — it was
// dispatched into `settings.models.provider-card`, threw on `remote.llm` during
// render, and the Models page silently fell back to its generic
// "other fields live in cordis.patch.yml" editor with Apply disabled. Green CI
// could not see it: the existing style test asserted `inject` was exactly
// `['slots']`, which encoded the bug instead of the rule.
//
// This test drives the card through a strict context that enforces the real
// rule — only declared services (and declared dotted sub-services) may be read
// — so touching an undeclared service fails here instead of in the browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../client/client.js", import.meta.url), "utf8");

let registration;
const sandbox = {
	window: { __ModuleLoader__: { load: (reg) => (registration = reg) } },
	document: {
		querySelector: () => null,
		createElement: () => ({ dataset: {}, textContent: "" }),
		head: { appendChild: () => {} },
		body: {},
		addEventListener: () => {},
		querySelectorAll: () => [],
	},
	Element: class {},
	WeakMap,
	MutationObserver: class {
		observe() {}
	},
	requestAnimationFrame: () => {},
};
vm.runInNewContext(source, sandbox, { filename: "client/client.js" });
assert.ok(registration, "bundle must register through __ModuleLoader__.load");

// React stand-in: the card is a function component, so hooks run synchronously
// and effects fire on the spot. That is what makes a render-time service read
// reachable from a plain unit test.
const cleanups = [];
const fakeReact = {
	createElement: (type, props, ...children) => ({ type, props, children }),
	useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
	useEffect: (effect) => {
		const cleanup = effect();
		if (typeof cleanup === "function") cleanups.push(cleanup);
	},
	useRef: (initial) => ({ current: initial }),
	useCallback: (fn) => fn,
	Fragment: "Fragment",
};
const exportsObj = registration.factory((id) => {
	assert.ok(id === "react" || id === "react-dom", "client bundle may only require react and react-dom");
	return fakeReact;
});
assert.equal(typeof exportsObj.apply, "function", "factory must return a cordis plugin");

// --- the dependency contract this card has to declare -----------------------
assert.ok(Array.isArray(exportsObj.inject), "the client plugin must declare its services");
const declared = new Set(exportsObj.inject);
for (const service of ["slots", "remote", "remote.llm", "configForms"]) {
	assert.ok(
		declared.has(service),
		`the Models card reads ${service}, so inject must declare it (declared: ${exportsObj.inject.join(", ")})`,
	);
}

// --- a context that enforces cordis's guard --------------------------------
// cordis guards dotted SERVICE ids: `remote` is a service, `remote.llm` is
// another one, and reading a service the plugin never declared throws. Plain
// members of a declared service (`configForms.get`, `slots.register`) are not
// services and stay reachable.
const KNOWN_SERVICES = new Set(["slots", "remote", "remote.llm", "configForms"]);
const reads = [];
function strictContext() {
	const guard = (path) => {
		reads.push(path);
		if (!declared.has(path)) throw new Error(`cannot get property "${path}" without inject`);
	};
	const serviceView = (name) =>
		new Proxy(
			{},
			{
				get: (_target, key) => {
					if (typeof key !== "string") return undefined;
					const child = `${name}.${key}`;
					if (!KNOWN_SERVICES.has(child)) return undefined;
					guard(child);
					return serviceView(child);
				},
			},
		);
	const slots = {
		calls: [],
		inject: (name, build) => slots.calls.push({ name, build }),
		register: (reg, Component) => ({ reg, Component }),
	};
	return new Proxy(
		{},
		{
			get: (_target, prop) => {
				if (typeof prop !== "string") return undefined;
				if (prop === "slots") {
					guard("slots");
					return slots;
				}
				// Internal cordis plumbing is always present, never a guarded service.
				if (prop === "effect") return () => {};
				if (prop === "on") return () => () => {};
				if (prop === "logger") return { info: () => {}, warn: () => {} };
				// `ctx.get(name)` hands back the same guarded view, which is why
				// reading `.llm` off it threw even though the plugin asked for it.
				if (prop === "get")
					return (name) => {
						guard(name);
						return serviceView(name);
					};
				if (!KNOWN_SERVICES.has(prop)) return undefined;
				guard(prop);
				if (prop === "configForms") return { get: () => null };
				return serviceView(prop);
			},
		},
	);
}

const applied = strictContext();
assert.doesNotThrow(() => exportsObj.apply(applied), "mounting the plugin must not read an undeclared service");
const modelsCall = applied.slots.calls.find((call) => call.name === "settings.models.provider-card");
assert.ok(modelsCall, "the Models page must get a provider card");
const entry = modelsCall.build();
assert.equal(typeof entry.Component, "function", "the card must render a component");

// Render it once: this is the step that crashed in the browser.
assert.doesNotThrow(
	() => entry.Component({ provider: { id: "claude-code", displayName: "Claude Code" }, configured: true }),
	"rendering the Models card must not read an undeclared service",
);
for (const cleanup of cleanups) cleanup();

// Guard against the other direction: declaring a service the card never reads
// would make the plugin wait for a service it does not need.
assert.ok(
	reads.includes("remote.llm"),
	"the card must read the model directory through the declared remote.llm service",
);
