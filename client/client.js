/**
 * dsh-claude-driver client half: cap the expanded reasoning ("思考") body at a
 * max height and keep it scrolled to the latest text while streaming, and show
 * one composer line for Claude Code sessions: session price plus the 5-hour and
 * weekly plan windows.
 *
 * The reasoning body is rendered by @deepseek-ai/dsh-client-ui-chat's
 * ReasoningRow component. Its CSS-module class is hash-prefixed per build
 * (e.g. `wM8ffq_thinkBody`), so we match on the stable `_thinkBody` suffix
 * instead of the hash. If a future ui-chat build renames the class outright,
 * this degrades to a no-op (unbounded box, today's stock behaviour) — it can
 * never break the chat view.
 *
 * Height is tunable without a rebuild via the CSS variable
 * `--claude-driver-think-max-height` (default 320px).
 */
window.__ModuleLoader__.load({
	id: "dsh-claude-driver",
	factory: (require) => {
		var module = { exports: {} };

		// Same metrics and DSW tokens as the OpenCode Go meter: an inline pill in the
		// dock row, and a body-portalled fixed card that cannot overlap its neighbours.
		// Squeeze contract, matching the shipped pills: the anchor may shrink, the
		// window names ellipsize, and the pill clips the rest — nowrap text must
		// never spill over a neighbouring pill on a thin window.
		const BAR_CSS = [
			".cdb_anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}",
			".cdb_pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;min-width:0;overflow:hidden;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex;cursor:pointer}",
			".cdb_pill:hover,.cdb_pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".cdb_mark{align-items:center;gap:5px;display:inline-flex;flex:none}",
			".cdb_dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);flex:none}",
			".cdb_seg{align-items:center;gap:5px;display:inline-flex;min-width:0}",
			".cdb_name{min-width:0;overflow:hidden;text-overflow:ellipsis}",
			".cdb_pct{flex:none}",
			".cdb_ring{flex:none}",
			".cdb_ring_track{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2px}",
			".cdb_ring_fill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2px;stroke-linecap:round;transition:stroke-dasharray .35s ease}",
			".cdb_ring_fill[data-tone=warn]{stroke:var(--dsw-alias-state-warn-primary)}",
			".cdb_ring_fill[data-tone=danger]{stroke:var(--dsw-alias-state-error-primary)}",
			".cdb_sep{color:var(--dsw-alias-separator-primary);margin:0 2px;flex:none}",
			".cdb_panel{position:fixed;z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);width:max-content;min-width:min(300px,100vw - 24px);max-width:min(440px,100vw - 24px);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:0;padding:16px;font-size:12px;line-height:18px;outline:none}",
			".cdb_panel_title{margin-bottom:8px;font-weight:500;color:var(--dsw-alias-label-primary)}",
			".cdb_panel_rule{border-top:1px solid var(--dsw-alias-border-l2);margin-bottom:10px}",
			".cdb_panel_details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0}",
			".cdb_panel_dt{color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".cdb_panel_dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right;min-width:0;font-weight:500}",
			".cdb_panel_dd[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}",
			".cdb_panel_dd[data-tone=danger]{color:var(--dsw-alias-state-error-primary)}",
		].join("\n");

		const css = [
			'[class*="_thinkBody"]{',
			"max-height:var(--claude-driver-think-max-height,320px);",
			"overflow-y:auto;",
			"overscroll-behavior:contain;",
			"}",
		].join("") + BAR_CSS;

		const tagId = "dsh-claude-driver/reasoning-cap.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-claude-driver";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}

		/**
		 * Follow-the-tail: while reasoning text streams into a capped body, keep
		 * it pinned to the bottom so the newest thought stays visible — unless
		 * the user has scrolled up to read something, in which case leave them
		 * alone until they return to the bottom themselves.
		 *
		 * Pinning is self-consistent without a "programmatic scroll" flag: every
		 * scroll event (ours or the user's) re-derives pinned-ness from whether
		 * the box is near the bottom. Our own pin-to-bottom therefore re-asserts
		 * pinned=true; a user scrolling up flips it to false; scrolling back
		 * down re-arms it.
		 */
		const NEAR_BOTTOM_PX = 24;
		const pinned = new WeakMap();
		const isThinkBody = (el) => el instanceof Element && /(?:^|\s)[^\s]*_thinkBody(?:\s|$)/.test(el.className || "");

		if (typeof document !== "undefined") {
			document.addEventListener(
				"scroll",
				(event) => {
					const el = event.target;
					if (!isThinkBody(el)) return;
					pinned.set(el, el.scrollHeight - el.clientHeight - el.scrollTop <= NEAR_BOTTOM_PX);
				},
				{ capture: true, passive: true },
			);

			let scheduled = false;
			const followTails = () => {
				scheduled = false;
				for (const el of document.querySelectorAll('[class*="_thinkBody"]')) {
					if (el.scrollHeight <= el.clientHeight) continue;
					if (pinned.get(el) === false) continue;
					el.scrollTop = el.scrollHeight;
				}
			};
			const observer = new MutationObserver(() => {
				if (scheduled) return;
				scheduled = true;
				requestAnimationFrame(followTails);
			});
			const start = () => observer.observe(document.body, { childList: true, characterData: true, subtree: true });
			if (document.body) start();
			else document.addEventListener("DOMContentLoaded", start, { once: true });
		}

		const USAGE_ROUTE = "/claude-usage.json";
		// Settings namespace of the host half's exported Config; the Models page
		// dispatches its per-provider extension slot with this as the entry key.
		const MODELS_KEY = "claude-driver";
		const USAGE_POLL_MS = 15000;
		const PANEL_MARGIN = 12;
		const PANEL_GAP = 8;
		const WINDOW_LABELS = [
			["fiveHour", "5h", "5-hour window"],
			["weekly", "Week", "Week window"],
		];

		/**
		 * The bar's content, as plain data: the label, the session price for the
		 * card ("n/a" when unpriced, null before any turn) and the plan windows that
		 * Claude reports, rounded. A session that has run Claude turns owns it
		 * through its stats; a session routed to this provider owns it before the
		 * first turn settles too, so other models' sessions never carry it.
		 */
		function barSegments({ stats, snapshot, provider, route }) {
			const cost = stats ? (stats.costUsd === null ? "n/a" : `$${stats.costUsd.toFixed(4)}`) : null;
			const windows = snapshot?.ok === true
				? WINDOW_LABELS.filter(([key]) => snapshot.windows?.[key]).map(([key, label, title]) => {
						const raw = snapshot.windows[key].percent;
						return { key, label, title, percent: Math.round(raw), tone: raw >= 90 ? "danger" : raw >= 70 ? "warn" : "", resetsAt: snapshot.windows[key].resetsAt };
					})
				: [];
			// Before the first turn settles there are no session stats, but a
			// session already routed to this provider (a goal-first session whose
			// first turn runs for hours) still owns the meter.
			const onRoute = typeof provider === "string" && provider !== "" && route === provider;
			return { label: "Claude", cost, windows, visible: windows.length > 0 && (Boolean(stats) || onRoute) };
		}

		const usageResetIn = (iso) => {
			const minutes = Math.round((Date.parse(iso) - Date.now()) / 60000);
			if (!Number.isFinite(minutes) || minutes <= 0) return "";
			if (minutes < 60) return `${minutes}m`;
			const hours = Math.floor(minutes / 60);
			return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
		};
		const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
		const duration = (ms) => {
			const total = Math.max(0, Math.round(ms / 1000));
			return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
		};

		function mountBar(require) {
			const React = require("react");
			const ReactDOM = require("react-dom");
			const h = React.createElement;

			const RING_RADIUS = 5.5;
			const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
			const Ring = ({ percent, tone }) =>
				h(
					"svg",
					{ className: "cdb_ring", viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": true },
					h("circle", { className: "cdb_ring_track", cx: 7, cy: 7, r: RING_RADIUS }),
					h("circle", {
						className: "cdb_ring_fill",
						"data-tone": tone,
						cx: 7,
						cy: 7,
						r: RING_RADIUS,
						strokeDasharray: `${(RING_CIRCUMFERENCE * Math.min(100, Math.max(0, percent))) / 100} ${RING_CIRCUMFERENCE}`,
						transform: "rotate(-90 7 7)",
					}),
				);

			/** Place the card above the trigger, clamped into the viewport. */
			function useAnchoredPlacement(open, rootRef, panelRef) {
				const [position, setPosition] = React.useState(null);
				React.useEffect(() => {
					if (!open) {
						setPosition(null);
						return undefined;
					}
					const place = () => {
						const anchor = rootRef.current;
						if (!anchor) return;
						const rect = anchor.getBoundingClientRect();
						const panel = panelRef.current;
						const width = panel ? panel.offsetWidth : 300;
						const height = panel ? panel.offsetHeight : 200;
						let left = rect.left;
						if (left + width > window.innerWidth - PANEL_MARGIN) left = window.innerWidth - PANEL_MARGIN - width;
						if (left < PANEL_MARGIN) left = PANEL_MARGIN;
						let top = rect.top - PANEL_GAP - height;
						if (top < PANEL_MARGIN) top = Math.min(window.innerHeight - PANEL_MARGIN - height, rect.bottom + PANEL_GAP);
						setPosition({ left: Math.round(left), top: Math.round(top) });
					};
					place();
					const frame = window.requestAnimationFrame(place);
					window.addEventListener("resize", place);
					window.addEventListener("scroll", place, true);
					return () => {
						window.cancelAnimationFrame(frame);
						window.removeEventListener("resize", place);
						window.removeEventListener("scroll", place, true);
					};
				}, [open, rootRef, panelRef]);
				return position;
			}

			/** Close on Escape or a pointerdown outside both the trigger and the card. */
			function useDismiss(open, close, rootRef, panelRef) {
				React.useEffect(() => {
					if (!open) return undefined;
					const onPointerDown = (event) => {
						if (rootRef.current?.contains(event.target) || panelRef.current?.contains(event.target)) return;
						close();
					};
					const onKeyDown = (event) => {
						if (event.key === "Escape") close();
					};
					document.addEventListener("pointerdown", onPointerDown, true);
					document.addEventListener("keydown", onKeyDown);
					return () => {
						document.removeEventListener("pointerdown", onPointerDown, true);
						document.removeEventListener("keydown", onKeyDown);
					};
				}, [open, close, rootRef, panelRef]);
			}

			/** One dock meter: the Claude label and the 5h / weekly rings; click for the card. */
			function ClaudeBar({ useProjection }) {
				const stats = useProjection("claudeSessionStats");
				const selection = useProjection("modelSelection");
				const [usage, setUsage] = React.useState(null);
				const [open, setOpen] = React.useState(false);
				const rootRef = React.useRef(null);
				const panelRef = React.useRef(null);
				const close = React.useCallback(() => setOpen(false), []);
				React.useEffect(() => {
					let alive = true;
					const load = () =>
						fetch(USAGE_ROUTE, { cache: "no-store", headers: { accept: "application/json" } })
							.then((response) => response.json())
							.then((payload) => {
								if (!alive) return;
								setUsage({ snapshot: payload?.snapshot ?? null, provider: typeof payload?.provider === "string" ? payload.provider : null });
							})
							.catch(() => {});
					void load();
					const timer = setInterval(load, USAGE_POLL_MS);
					return () => {
						alive = false;
						clearInterval(timer);
					};
				}, []);
				useDismiss(open, close, rootRef, panelRef);
				const position = useAnchoredPlacement(open, rootRef, panelRef);
				const route = selection?.next?.provider ?? selection?.lastUsed?.provider ?? null;
				const bar = barSegments({ stats, snapshot: usage?.snapshot ?? null, provider: usage?.provider ?? null, route });
				if (!bar.visible) return null;

				const worst = bar.windows.reduce((tone, w) => (w.tone === "danger" || (w.tone === "warn" && tone !== "danger") ? w.tone : tone), "");
				const segments = [];
				bar.windows.forEach((w, i) => {
					if (i > 0) segments.push(h("span", { key: `sep-${w.key}`, className: "cdb_sep", "aria-hidden": true }, "·"));
					segments.push(h("span", { key: w.key, className: "cdb_seg" }, h("span", { className: "cdb_name" }, w.label), h(Ring, { percent: w.percent, tone: w.tone }), h("span", { className: "cdb_pct" }, `${w.percent}%`)));
				});

				const rows = [];
				if (stats) {
					rows.push(["Session price (est.)", stats.costUsd === null ? "n/a" : `$${stats.costUsd.toFixed(4)}`, ""]);
					rows.push(["Duration", `API ${duration(stats.durationApiMs)} · wall ${duration(stats.durationMs)}`, ""]);
					rows.push(["Requests", String(stats.requests), ""]);
					rows.push(["Cache hit", `${Math.round(stats.cache.hitRate * 100)}% · read ${k(stats.cache.readTokens)} · write ${k(stats.cache.writeTokens)}`, ""]);
					for (const m of stats.models) rows.push([m.model, `${k(m.inputTokens)} in · ${k(m.outputTokens)} out`, ""]);
				}
				for (const w of bar.windows) {
					const resetIn = usageResetIn(w.resetsAt);
					rows.push([w.title, `${w.percent}%${resetIn ? ` · resets in ${resetIn}` : ""}`, w.tone]);
				}

				const panel = open
					? ReactDOM.createPortal(
							h(
								"div",
								{ ref: panelRef, className: "cdb_panel", role: "dialog", "aria-label": "Claude Code usage", tabIndex: -1, style: position || { visibility: "hidden", left: 0, top: 0 } },
								h("div", { className: "cdb_panel_title" }, "Claude Code usage"),
								h("div", { className: "cdb_panel_rule" }),
								h(
									"dl",
									{ className: "cdb_panel_details" },
									rows.flatMap(([label, value, tone], i) => [
										h("dt", { key: `dt${i}`, className: "cdb_panel_dt" }, label),
										h("dd", { key: `dd${i}`, className: "cdb_panel_dd", "data-tone": tone, style: { margin: 0 } }, value),
									]),
								),
							),
							document.body,
						)
					: null;

				return h(
					React.Fragment,
					null,
					h(
						"span",
						{ ref: rootRef, className: "cdb_anchor", "data-composer-stat": "claude-code" },
						h(
							"button",
							{ type: "button", className: "cdb_pill", "data-tone": worst, "aria-haspopup": "dialog", "aria-expanded": open, title: "Claude Code session and plan usage", onClick: () => setOpen(!open) },
							h("span", { className: "cdb_mark", "aria-hidden": true }, h("span", { className: "cdb_dot" }), h("span", null, bar.label)),
							segments,
						),
					),
					panel,
				);
			}
			return ClaudeBar;
		}

		// Settings -> Models card for the `claude-code` route.
		//
		// The shipped Models page renders no editable model list for a namespace
		// it does not know: its layout table covers only `llm-deepseek` and
		// `llm-pi-ai`, and anything else gets an "edit the profile patch" hint
		// with Apply disabled. So the host half declares `claude-code` as a
		// configurable provider, and this card — mounted in the page's
		// per-provider extension slot, keyed by settings namespace — owns the
		// curated model list: one checkbox per model Claude Code reports.
		//
		// What it writes is `models` in the `claude-driver` namespace: unset/empty
		// means "every model", a non-empty list is an exact allowlist (see
		// lib/model-catalog.js). Discovery is read through llm.discoverModels,
		// which deliberately reports every candidate, so a disabled model stays
		// on this list and can be enabled again.
		function mountModelsCard(require, ctx) {
			const React = require("react");
			const h = React.createElement;
			const { useState, useEffect } = React;

			const titleStyle = { margin: 0, fontSize: 13, fontWeight: 500, color: "var(--dsw-alias-label-primary)" };
			const noteStyle = { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" };
			const errorStyle = { ...noteStyle, color: "var(--dsw-alias-state-error-primary)" };
			const listStyle = { listStyle: "none", margin: "4px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 };
			const rowStyle = { display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--dsw-alias-label-primary)" };
			const idStyle = { fontFamily: "var(--dsh-font-mono, monospace)", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" };
			const buttonStyle = {
				alignSelf: "flex-start",
				height: 30,
				padding: "0 12px",
				font: "inherit",
				fontSize: 13,
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-interactive-bg-hover)",
				border: ".5px solid var(--dsw-alias-border-l4)",
				borderRadius: "var(--dsw-radius-md)",
				cursor: "pointer",
			};

			// One config form per namespace, created on first render: the settings
			// client is loaded by the time this card is dispatched, but this plugin
			// may mount before it.
			let cached;
			const formScope = (ns) => {
				if (cached !== undefined && cached.ns === ns) return cached.scope;
				const configForms = ctx.configForms;
				if (typeof configForms?.get !== "function") return null;
				cached = { ns, scope: configForms.get(ns) };
				return cached.scope;
			};

			function useForm(scope) {
				const [snapshot, setSnapshot] = useState(() => scope?.getSnapshot());
				useEffect(() => {
					if (!scope) {
						setSnapshot(undefined);
						return undefined;
					}
					setSnapshot(scope.getSnapshot());
					return scope.subscribe(() => setSnapshot(scope.getSnapshot()));
				}, [scope]);
				return snapshot;
			}

			function useCatalog(ns, route, nonce) {
				const [state, setState] = useState({ status: "loading", models: [], error: "" });
				useEffect(() => {
					const llm = ctx.remote?.llm;
					if (typeof llm?.discoverModels !== "function") {
						setState({ status: "error", models: [], error: "this client exposes no model directory" });
						return undefined;
					}
					let alive = true;
					setState({ status: "loading", models: [], error: "" });
					llm.discoverModels(ns, { provider: route }).then(
						(response) => {
							if (!alive) return;
							if (response?.ok !== true) {
								setState({ status: "error", models: [], error: String(response?.error?.message ?? "the host refused the model list") });
								return;
							}
							setState({ status: "ready", models: Array.isArray(response.value) ? response.value : [], error: "" });
						},
						(error) => {
							if (alive) setState({ status: "error", models: [], error: String(error?.message ?? error) });
						},
					);
					return () => {
						alive = false;
					};
				}, [ns, route, nonce]);
				return state;
			}

			// The saved allowlist, or null when the list is unset/empty (= every model).
			function readSaved(snapshot) {
				const value = snapshot?.value?.models;
				const ids = (Array.isArray(value) ? value : [])
					.map((entry) => (typeof entry === "string" ? entry : entry?.id))
					.filter((id) => typeof id === "string" && id.length > 0);
				return ids.length > 0 ? ids : null;
			}

			function candidateRows(models, saved) {
				const rows = models.map((model) => ({ id: model.id, name: typeof model.name === "string" && model.name ? model.name : model.id }));
				const known = new Set(rows.map((row) => row.id));
				for (const id of saved ?? []) if (!known.has(id)) rows.push({ id, name: id });
				return rows;
			}

			function sameIds(left, right) {
				const a = new Set(left);
				const b = new Set(right);
				if (a.size !== b.size) return false;
				for (const id of a) if (!b.has(id)) return false;
				return true;
			}

			function ClaudeModelsCard(props) {
				const route = props.provider?.provider ?? "claude-code";
				const ns = props.provider?.settingsNs ?? MODELS_KEY;
				const scope = formScope(ns);
				const snapshot = useForm(scope);
				const [nonce, setNonce] = useState(0);
				const catalog = useCatalog(ns, route, nonce);
				const [draft, setDraft] = useState(null);
				const [busy, setBusy] = useState(false);
				const [message, setMessage] = useState("");
				const [failure, setFailure] = useState("");

				const saved = readSaved(snapshot);
				const rows = candidateRows(catalog.models, saved);
				const enabled = new Set(draft ?? saved ?? catalog.models.map((model) => model.id));
				const writable = snapshot?.status === "ready" && snapshot?.writable === true;
				const dirty = draft !== null && !sameIds(draft, saved ?? catalog.models.map((model) => model.id));

				const toggle = (id) => {
					setMessage("");
					setFailure("");
					setDraft(() => {
						const next = new Set(enabled);
						if (next.has(id)) next.delete(id);
						else next.add(id);
						return next;
					});
				};

				// scope.mutate() answers a boolean: false means the host refused the
				// write (conflict, or the field is no longer volatile), and the form
				// has already reloaded itself, so the draft must not be claimed saved.
				const persist = async (ops, done) => {
					if (!scope || !writable || busy) return;
					setBusy(true);
					setFailure("");
					setMessage("");
					try {
						const written = await scope.mutate(ops, snapshot.revision);
						if (!written) {
							setFailure("The host refused the save and reloaded the form. Check the list and try again.");
							return;
						}
						setDraft(null);
						setMessage(done);
					} catch (error) {
						setFailure(String(error?.message ?? error));
					} finally {
						setBusy(false);
					}
				};

				const save = () => {
					const ordered = rows.map((row) => row.id).filter((id) => enabled.has(id));
					if (ordered.length === 0) {
						setFailure("Keep at least one model checked, or use “Every model” to drop the list.");
						return;
					}
					return persist([{ op: "set", path: ["models"], value: ordered }], "Saved. The picker offers exactly these models.");
				};

				const resetAll = () => persist([{ op: "unset", path: ["models"] }], "Every model Claude Code reports is offered again.");

				return h(
					"div",
					{ style: { display: "flex", flexDirection: "column", gap: 8, padding: "2px 0" } },
					h("span", { style: titleStyle }, "Claude Code models"),
					h(
						"p",
						{ style: noteStyle },
						"Choose the models Claude Code offers in the model picker. An unchecked model is hidden from the picker but still resolves for a session that already selected it, and it stays on this list so you can enable it again.",
					),
					catalog.status === "loading" ? h("p", { style: noteStyle }, "Reading the models Claude Code reports…") : null,
					catalog.status === "error"
						? h(
								"div",
								{ style: { display: "flex", flexDirection: "column", gap: 6 } },
								h("p", { style: errorStyle, role: "alert" }, `Could not read the model list: ${catalog.error}`),
								h("button", { type: "button", style: buttonStyle, onClick: () => setNonce((value) => value + 1) }, "Retry"),
							)
						: null,
					snapshot !== undefined && snapshot.status !== "ready" ? h("p", { style: noteStyle }, `Waiting for the claude-driver settings form… (${snapshot.status})`) : null,
					snapshot === undefined ? h("p", { style: noteStyle }, "This client exposes no settings form for claude-driver.") : null,
					catalog.status === "ready" && snapshot?.status === "ready"
						? h(
								"ul",
								{ style: listStyle, role: "group", "aria-label": "Claude Code models" },
								rows.map((row) =>
									h(
										"li",
										{ key: row.id, style: rowStyle },
										h(
											"label",
											{ style: { display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" } },
											h("input", { type: "checkbox", checked: enabled.has(row.id), disabled: !writable || busy, onChange: () => toggle(row.id) }),
											h("span", null, row.name),
											row.name === row.id ? null : h("span", { style: idStyle }, row.id),
										),
									),
								),
							)
						: null,
					snapshot?.status === "ready"
						? h(
								"div",
								{ style: { display: "flex", alignItems: "center", gap: 8 } },
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || !dirty, onClick: save }, busy ? "Saving…" : "Save"),
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || saved === null, onClick: resetAll }, "Every model"),
								dirty ? h("span", { style: noteStyle }, "Unsaved changes") : null,
							)
						: null,
					failure ? h("p", { style: errorStyle, role: "alert" }, failure) : null,
					message ? h("p", { style: noteStyle, role: "status" }, message) : null,
				);
			}

			return ClaudeModelsCard;
		}

		/**
		 * Identify synthetic pairing `assistant/message` events emitted by
		 * appendToolCallCard (`stream: []`, tool-call blocks only).
		 */
		function isSyntheticToolCallPairing(event) {
			if (event?.type !== "assistant/message") return false;
			const stream = event.data?.stream;
			const content = event.data?.message?.content;
			return (
				Array.isArray(stream)
				&& stream.length === 0
				&& Array.isArray(content)
				&& content.length > 0
				&& content.every((block) => block?.type === "tool-call")
			);
		}

		function* assistantDeltas(matches) {
			const final = matches.findLast(({ event }) => event.type === "assistant/message");
			const stream = final?.event.data.stream;
			if (stream?.length) {
				for (const record of stream) {
					if (record.type === "chunk") {
						yield [record.time, record.chunk];
					} else if (record.type === "text-chunks" || record.type === "reasoning-chunks") {
						const type = record.type === "text-chunks" ? "text-delta" : "reasoning-delta";
						let time = record.time0;
						for (const [index, text] of record.texts.entries()) {
							if (index > 0) time += record.dt[index - 1];
							yield [time, { type, index: record.index, text }];
						}
					}
				}
				return;
			}
			const retry = matches.findLastIndex(({ event }) => event.type === "llm/retry");
			for (let index = retry + 1; index < matches.length; index++) {
				const { event } = matches[index];
				if (event.type === "assistant/live-chunk") yield [event.time, event.data.chunk];
			}
		}

		/** One DSH step can contain several Claude replies. Split its chat row at
		 * admitted steering messages using the original stream times, which also
		 * survive transient seq reassignment on reconnect and retirement on settle.
		 */
		function placeAssistantReplies(node, steers, matches, previousAnchor) {
			if (node.visibility === "hidden" || steers.length === 0 || !matches?.length) return [node];
			const { blocks } = node.data;
			if (blocks.some(({ kind }) => kind !== "text" && kind !== "reasoning")) return [node];

			const parts = Array.from({ length: steers.length + 1 }, () => []);
			const combined = [];
			let part = 0;
			for (const [time, chunk] of assistantDeltas(matches)) {
				if (chunk.type !== "text-delta" && chunk.type !== "reasoning-delta") continue;
				while (part < steers.length && time > steers[part].data.time) part++;
				const { index, text } = chunk;
				const kind = chunk.type === "text-delta" ? "text" : "reasoning";
				parts[part][index] = (parts[part][index] ?? "") + text;
				combined[index] ??= { kind, text: "" };
				combined[index].text += text;
			}
			// A provider may settle with content that was never streamed. Keep the
			// original message if its stream cannot account for every visible block.
			// Settled blocks are in message order, which can differ from stream indices.
			const used = new Set();
			const blockIndices = [];
			for (const block of blocks) {
				const index = combined.findIndex((candidate, index) => !used.has(index) && candidate?.kind === block.kind && candidate.text === block.text);
				if (index === -1) return [node];
				used.add(index);
				blockIndices.push(index);
			}
			const openingAnchor = Math.min(node.anchorSeq, previousAnchor ?? Infinity, steers[0].anchorSeq - 0.01);
			const replies = parts.flatMap((texts, index) => {
				const blocksForReply = blockIndices.flatMap((blockIndex, position) => {
					const text = texts[blockIndex];
					return text === undefined ? [] : [{ ...blocks[position], text }];
				});
				if (!blocksForReply.some(({ text }) => text.trim())) return [];
				const steer = steers[index - 1];
				const anchorSeq = steer ? steer.anchorSeq + 0.01 : openingAnchor;
				return [{ steer, anchorSeq, blocks: blocksForReply }];
			});
			if (replies.length === 0 || (replies.length === 1 && replies[0].anchorSeq === node.anchorSeq)) return [node];
			return replies.map(({ steer, anchorSeq, blocks }, index) => {
				const last = index === replies.length - 1;
				// Only the last row owns the step's settlement and closing actions.
				const data = last
					? { ...node.data, blocks }
					: { ...node.data, blocks, status: "settled", finalNode: undefined, usage: undefined };
				const key = index === 0 ? node.key : `${node.key}/steering/${steer.key}`;
				return { ...node, key, anchorSeq, data };
			});
		}

		function withSteeringReplies(builder, matchesByNode) {
			const steps = new Map();
			const project = (nodes) => {
				const upserts = [];
				const changed = new Set();
				for (const node of nodes) {
					const { location, kind } = node;
					if (location?.kind !== "step" || (kind !== "assistant-step" && kind !== "steering")) {
						upserts.push(node);
						continue;
					}
					const key = `${location.turn.turn}:${location.step.step}`;
					let step = steps.get(key);
					if (!step) {
						step = { assistant: null, steers: new Map(), replies: [] };
						steps.set(key, step);
					}
					if (kind === "assistant-step") step.assistant = node;
					else if (node.visibility === "hidden") step.steers.delete(node.key);
					else step.steers.set(node.key, node);
					if (kind === "steering") upserts.push(node);
					changed.add(step);
				}
				for (const step of changed) {
					if (!step.assistant) continue;
					const steers = [...step.steers.values()].sort((a, b) => a.anchorSeq - b.anchorSeq);
					const replies = placeAssistantReplies(step.assistant, steers, matchesByNode.get(step.assistant), step.replies[0]?.anchorSeq);
					const currentKeys = new Set(replies.map(({ key }) => key));
					for (const previous of step.replies) {
						if (!currentKeys.has(previous.key)) upserts.push({ ...previous, visibility: "hidden" });
					}
					upserts.push(...replies);
					step.replies = replies;
				}
				return upserts;
			};
			const replace = builder.replace.bind(builder);
			const apply = builder.apply.bind(builder);
			builder.replace = (input) => {
				steps.clear();
				return replace({ ...input, nodes: project(input.nodes) });
			};
			builder.apply = (input) => apply({ ...input, upserts: project(input.upserts) });
			return builder;
		}

		function installSteeringReplyPlacement(views, matchesByNode) {
			if (typeof views?.entries !== "function" || typeof views.subscribe !== "function" || typeof views.refresh !== "function") return () => {};
			const patched = new Map();
			const patch = () => {
				const def = views.entries().find(({ target }) => target === "chat");
				if (!def || patched.has(def)) return;
				const create = def.create;
				const wrapped = (...args) => withSteeringReplies(create.apply(def, args), matchesByNode);
				patched.set(def, () => { if (def.create === wrapped) def.create = create; });
				def.create = wrapped;
				views.refresh();
			};
			const unsubscribe = views.subscribe(patch);
			patch();
			return () => {
				unsubscribe();
				for (const restore of patched.values()) restore();
				views.refresh();
			};
		}

		/**
		 * ui-chat settles the open `assistant-step` node on any appended
		 * `assistant/message` for the same turn/step, which hides subsequent live
		 * text/reasoning deltas once the first tool call fires. Ignore only
		 * synthetic tool-call pairing events there; tool/call cards and real
		 * assistant settlements stay untouched.
		 */
		function installAssistantChatProjection(ctx) {
			if (typeof ctx?.inject !== "function") return;
			ctx.inject(["uiConversation"], (c) => {
				const events = c?.uiConversation?.events;
				const definitions = events?.definitions;
				const tables = events?.tables;
				if (!definitions?.get || !tables?.get || typeof events.refresh !== "function") return;

				const matchesByNode = new WeakMap();
				const disposePlacement = installSteeringReplyPlacement(c.uiConversation.views, matchesByNode);
				const patched = new WeakSet();
				const restores = [];
				const patch = () => {
					const def = definitions.get("assistant-step");
					if (!def || patched.has(def)) return;
					patched.add(def);

					const table = tables.get(def);
					const tableMatch = table?.get?.("assistant/message");
					if (table && typeof tableMatch === "function") {
						const wrapped = (event) => (isSyntheticToolCallPairing(event) ? null : tableMatch.call(def, event));
						table.set("assistant/message", wrapped);
						restores.push(() => {
							if (table.get("assistant/message") === wrapped) table.set("assistant/message", tableMatch);
						});
					} else if (typeof def.match === "function") {
						const origMatch = def.match;
						const wrapped = (event) => (isSyntheticToolCallPairing(event) ? null : origMatch.call(def, event));
						def.match = wrapped;
						restores.push(() => {
							if (def.match === wrapped) def.match = origMatch;
						});
					} else {
						return;
					}
					const build = def.buildViewNode;
					if (typeof build === "function") {
						const wrapped = (context) => {
							const node = build.call(def, context);
							if (node && context.matches) matchesByNode.set(node, context.matches);
							return node;
						};
						def.buildViewNode = wrapped;
						restores.push(() => { if (def.buildViewNode === wrapped) def.buildViewNode = build; });
					}
					events.refresh();
				};

				const unsubscribe = typeof events.subscribe === "function" ? events.subscribe(patch) : () => {};
				patch();

				const dispose = () => {
					unsubscribe();
					disposePlacement();
					for (const restore of restores.splice(0)) restore();
					events.refresh();
				};
				if (typeof c.effect === "function") c.effect(() => dispose, "claude-driver: assistant chat projection");
			});
		}

		module.exports.name = "claude-driver-client";
		// Services the card reads. cordis guards dotted service ids, so reading
		// `remote.llm` needs that exact entry: without it the card throws
		// `cannot get property "remote.llm" without inject` at render time and the
		// Models page falls back to its generic patch-editing editor.
		module.exports.inject = ["slots", "remote", "remote.llm", "configForms"];
		module.exports.barSegments = barSegments;
		module.exports.MODELS_KEY = MODELS_KEY;
		module.exports.isSyntheticToolCallPairing = isSyntheticToolCallPairing;
		module.exports.apply = (ctx) => {
			installAssistantChatProjection(ctx);
			const ClaudeBar = mountBar(require);
			// Order 10 sorts after the OpenCode Go meter (2); both are inline pills in the same dock row.
			ctx.slots.inject("conversation.composer.dock", () =>
				ctx.slots.register({ name: "conversation.composer.dock", id: "claude-driver-bar", order: 10 }, ClaudeBar),
			);
			// Settings -> Models: curate which Claude Code models the picker offers.
			// Keyed by settings namespace, which is what the page dispatches.
			const ClaudeModelsCard = mountModelsCard(require, ctx);
			ctx.slots.inject("settings.models.provider-card", () =>
				ctx.slots.register({ name: "settings.models.provider-card", key: MODELS_KEY }, ClaudeModelsCard),
			);
		};
		return module.exports;
	},
});
