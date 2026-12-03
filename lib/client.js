/**
 * Browser half of dsh-file-tree-drag.
 *
 * DSH's workspace file tree renders every entry as
 *   <li data-files-entry="file|directory|other" data-files-path="<absolute path>">
 * and the tree itself refuses drag gestures. This plugin does not touch the
 * tree's React tree: it decorates the rendered rows in the DOM (draggable +
 * dragstart writing the path under a private MIME type) and listens for the
 * drop, inserting the path into the composer.
 *
 * DSH's composer is a Lexical contenteditable editor, not a textarea, so
 * insertion tries, in order: a native insertText command on the editor under the
 * drop point (caret-preserving), then a textarea value edit for other builds.
 * Why not the host's own input service: this build's `sessions` Client service
 * exposes no "current session" accessor and `conversation.input` is only
 * reachable from inside a session scope, which a window-level plugin does not
 * have — see README. Every drop reports its stages to the host diagnostic route.
 */
window.__ModuleLoader__.load({
	id: "dsh-file-tree-drag",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const VERSION = "0.3.10";
		const MIME = "application/x-dsh-file-tree-path";
		const FLAG = "dshFileTreeDrag";
		const ENTRY = "[data-files-entry]";
		const TREE = '[data-files-state="tree"]';
		/** Row-ish elements used to tell "tree is empty" apart from "row markers renamed". */
		const CANDIDATE = "li, [role='treeitem'], [role='option']";
		/** A drag payload older than this is abandoned, not reused (see heldPath). */
		const HELD_TTL_MS = 20000;
		/** Let a freshly rendered tree settle before judging its row markers. */
		const CONTRACT_SETTLE_MS = 1500;

		/**
		 * The path of the drag in flight. Held in the DOM as well as in the drag
		 * data store, because some builds do not deliver a custom MIME type; the
		 * timestamp keeps an abandoned drag from hijacking the next drop (for
		 * example an Explorer file drop handled by dsh-drag-and-drop).
		 */
		let held = null;
		/** Last session id that resolved a live scope (from a right-click). Drag has no
		 *  session id of its own, so it reuses this; sessions are stable within a view. */
		let lastSessionId = null;

		function setHeld(path) {
			held = path === "" ? null : { path, at: Date.now() };
		}

		function heldPath() {
			if (held === null) return undefined;
			if (Date.now() - held.at > HELD_TTL_MS) {
				held = null;
				return undefined;
			}
			return held.path;
		}

		function clearHeld() {
			held = null;
		}

		/** Fire-and-forget diagnostics; never allowed to break the feature. */
		function report(stage, detail) {
			try {
				fetch("/file-tree-drag/log", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ stage, detail })
				}).catch(() => {});
			} catch {
				// ignore
			}
		}

		function visible(element) {
			const rect = element.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		}

		/** Every editable editor currently on screen. */
		function editors() {
			return [...document.querySelectorAll("[contenteditable]")].filter(
				(element) => element.getAttribute("contenteditable") !== "false" && visible(element)
			);
		}

		/**
		 * The composer to insert into: the editor under the drop point when there
		 * is one, else the bottom-most visible editor (the composer sits last).
		 */
		function editorAt(point) {
			const list = editors();
			if (list.length === 0) return undefined;
			if (point !== undefined) {
				for (let index = list.length - 1; index >= 0; index -= 1) {
					const rect = list[index].getBoundingClientRect();
					const inside =
						point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
					if (inside) return list[index];
				}
			}
			return list[list.length - 1];
		}

		/** A collapsed caret range at the very end of the editor. */
		function endRange(editor) {
			const range = document.createRange();
			range.selectNodeContents(editor);
			range.collapse(false);
			return range;
		}

		/** The caret range under a viewport point, if it belongs to this editor. */
		function rangeAtPoint(editor, point) {
			if (point === undefined) return null;
			if (typeof document.caretRangeFromPoint === "function") {
				const range = document.caretRangeFromPoint(point.x, point.y);
				if (range !== null && editor.contains(range.startContainer)) return range;
			}
			if (typeof document.caretPositionFromPoint === "function") {
				const position = document.caretPositionFromPoint(point.x, point.y);
				if (position !== null && position !== undefined && editor.contains(position.offsetNode)) {
					const range = document.createRange();
					range.setStart(position.offsetNode, position.offset);
					range.collapse(true);
					return range;
				}
			}
			return null;
		}

		/**
		 * Format a filesystem path as a DSH reference token.
		 *
		 * DSH recognises `@path` in the draft and renders it as a compact reference
		 * chip showing the file name instead of the whole path. A path containing
		 * whitespace must be quoted (`@"C:\a b\c.xlsx"`), which is exactly the shape
		 * the external drag-and-drop plugin produces — so both drop paths agree.
		 *
		 * Only `"` is escaped: a backslash is the Windows path separator, not an
		 * escape character here. Doubling it would insert a path the Host cannot
		 * open (verified against the real draft the editor produced).
		 */
		function referenceToken(path) {
			const quoted = /[\s"]/.test(path);
			return quoted ? `@"${path.replaceAll('"', '\\"')}"` : `@${path}`;
		}

		/**
		 * Insert into the Lexical composer with a native insertText command.
		 * Caret priority: the drop point, then the composer's own caret, then the
		 * end of the draft — so dropping never yanks the caret to the end when the
		 * user already had it parked where they wanted the path.
		 */
		function insertViaEditable(path, point) {
			const editor = editorAt(point);
			if (editor === undefined) return { ok: false, reason: "no-editor" };
			try {
				const selection = window.getSelection();
				const hasSelection =
					selection !== null && selection.rangeCount > 0 && selection.anchorNode !== null;
				const inside = hasSelection && editor.contains(selection.anchorNode);
				const saved = inside ? selection.getRangeAt(0).cloneRange() : null;
				const atPoint = rangeAtPoint(editor, point);
				const range = atPoint ?? saved ?? endRange(editor);
				const caret = atPoint !== null ? "point" : saved !== null ? "caret" : "end";
				editor.focus({ preventScroll: true });
				if (selection !== null) {
					selection.removeAllRanges();
					selection.addRange(range);
				}
				const ok = document.execCommand("insertText", false, referenceToken(path));
				return { ok, via: "editable", caret, editors: editors().length };
			} catch (error) {
				return { ok: false, reason: String(error) };
			}
		}

		/** Other DSH builds: a plain textarea composer. */
		function insertViaTextarea(path) {
			const areas = [...document.querySelectorAll("textarea")].filter(
				(element) => !element.disabled && !element.readOnly && visible(element)
			);
			const target = areas[areas.length - 1];
			if (target === undefined) return { ok: false, reason: "no-textarea" };
			const token = referenceToken(path);
			const next = target.value === "" ? token : `${target.value}\n${token}`;
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (setter !== undefined) setter.call(target, next);
			else target.value = next;
			target.dispatchEvent(new Event("input", { bubbles: true }));
			target.focus();
			return { ok: true, via: "textarea" };
		}

		/**
		 * Insert through the host's official input service. This is the channel the
		 * external drag-and-drop plugin uses, and it is why that plugin's files show
		 * up as compact name chips: the composer parses `@"path"` into a reference
		 * only when the draft changes through conversation.input.setDraft(). The old
		 * execCommand("insertText") path bypassed state parsing, leaving the raw path
		 * visible until send. Prefer this route whenever the session scope is live.
		 */
		function insertViaService(ctx, path, hintSessionId) {
			try {
				if (ctx === undefined || ctx === null) return { ok: false, reason: "no-ctx" };
				const sessions = ctx.sessions;
				if (sessions === undefined || sessions === null) return { ok: false, reason: "no-sessions-service" };
				let conversation;
				try { conversation = ctx.conversation ?? ctx.get("conversation"); } catch { conversation = undefined; }
				if (conversation === undefined || conversation === null) return { ok: false, reason: "no-conversation-service" };
				// SessionListState has NO `current` field (only ids/byId/phase/
				// projectionsBySession). The current session must come from the
				// caller's scope: the right-click target carries value.sessionId.
				let sessionId = hintSessionId;
				if (sessionId === undefined) sessionId = lastSessionId ?? undefined;
				if (sessionId === undefined) {
					try {
						const list = sessions.list.getSnapshot && sessions.list.getSnapshot();
						const ids = list?.ids ?? [];
						const byId = list?.byId ?? {};
						// Which session is "current" — the official rule, copied from
						// dsh-client-ui-session (see its own currentId resolution):
						// prefer the row this view retains (retainedBy.mainView > 0),
						// then whichever row is running, then the most recently updated.
						//
						// `ids` alone is unreliable: right after the page boots it can be
						// an empty array while `byId` already holds the session, which made
						// every drop fall back to plain text.
						const rows = Object.keys(byId).length > 0 ? Object.keys(byId) : ids;
						const retained = rows.find(id => (byId[id]?.retainedBy?.mainView ?? 0) > 0);
						const running = rows.filter(id => byId[id]?.running === true);
						if (retained !== undefined) sessionId = retained;
						else if (running.length === 1) sessionId = running[0];
						else if (rows.length === 1) sessionId = rows[0];
						else if (rows.length > 1) {
							sessionId = rows.reduce((best, id) => {
								const t = byId[id]?.updatedAt ?? 0;
								const b = best === undefined ? -1 : (byId[best]?.updatedAt ?? 0);
								return t > b ? id : best;
							}, undefined);
						}
					} catch { /* fall through */ }
				}
				if (sessionId === undefined) return { ok: false, reason: "no-session-id" };
				let scope = sessions.scope(sessionId);
				// If the chosen id has no live scope, try every running/known id —
				// scope() only works for retained sessions, and the inferred id may
				// not be the one currently retained in this view.
				if (scope === undefined && !hintSessionId) {
					try {
						const list = sessions.list.getSnapshot();
						const byId = list?.byId ?? {};
						const rows = Object.keys(byId).length > 0 ? Object.keys(byId) : (list?.ids ?? []);
						// Try the rows most likely to be retained first, then everything
						// else: scope() only exists for a retained session.
						const candidates = [
							...rows.filter(id => (byId[id]?.retainedBy?.mainView ?? 0) > 0),
							...rows.filter(id => byId[id]?.running === true),
							lastSessionId,
							...rows.slice(0, 8),
						].filter(id => id !== undefined && id !== sessionId);
						for (const candidate of candidates) {
							const s = sessions.scope(candidate);
							if (s !== undefined) { scope = s; sessionId = candidate; break; }
						}
					} catch { /* fall through */ }
				}
				if (scope === undefined) {
					report("scope-miss", { tried: sessionId, cached: lastSessionId });
					return { ok: false, reason: "no-scope" };
				}
				lastSessionId = sessionId;
				const input = conversation.input.for(scope);
				if (input === undefined) return { ok: false, reason: "no-input" };
				const snapshot = input.state.getSnapshot();
				const draft = snapshot.draft;
				const mention = referenceToken(path);
				const label = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
				// The ONLY way to make the composer show a file-name chip (instead
				// of the raw path) is the official structured reference. Mirrors
				// dsh-client-ui-reference's source "reference": codec serializes ref
				// back into `@"path"` on send, so the model still gets the real path.
				//
				// The span must be in the editor's own detect coordinates, not the
				// clipboard projection: a quote or an existing chip is one token there
				// but expands to several characters in `draft`, so `draft.length` is
				// wrong as soon as anything is already in the composer. `captureInsertion`
				// is the official way to get a valid span; the draft end is the fallback.
				if (typeof input.insertReference === "function") {
					let span;
					let spanSource = "end";
					try {
						const captured = input.actions?.captureInsertion?.();
						if (captured !== undefined && typeof captured.start === "number") {
							span = captured;
							spanSource = "caret";
						}
					} catch { /* fall through to the end-of-draft span */ }
					if (span === undefined) {
						// `detectText` shares the editor's coordinates; `draft` may not.
						const detect = typeof input.state.getSnapshot().detectText === "string"
							? input.state.getSnapshot().detectText
							: draft;
						const at = detect.length;
						span = { start: at, end: at, draftRev: snapshot.draftRev ?? 0 };
					}
					const applied = input.insertReference({
						source: "reference",
						ref: mention,
						label,
						appearance: "file",
						clipboardText: mention,
					}, span);
					if (applied === true) return { ok: true, via: "insertReference", sessionId, spanSource };
					report("insert-reference-refused", {
						spanSource,
						span: { start: span?.start, end: span?.end, rev: span?.draftRev },
						snapshotRev: snapshot.draftRev ?? null,
						draftLen: typeof draft === "string" ? draft.length : -1,
						detectLen: typeof input.state.getSnapshot().detectText === "string" ? input.state.getSnapshot().detectText.length : -1,
					});
				}
				// Fallback: plain @ref draft text (parsed into a reference on send,
				// but shown as a path in the draft).
				input.setDraft(draft === "" ? mention : `${draft}\n${mention}`);
				return { ok: true, via: "service", sessionId };
			} catch (error) {
				return { ok: false, reason: "error: " + String(error) };
			}
		}

		function insertPath(path, point, ctx, hintSessionId) {
			const service = insertViaService(ctx, path, hintSessionId);
			if (service.ok) return { via: "service", service };
			const editable = insertViaEditable(path, point);
			if (editable.ok) return { via: "editable", editable, service };
			const textarea = insertViaTextarea(path);
			return { via: textarea.ok ? "textarea" : "none", editable, textarea, service };
		}

		/** The absolute path a tree row stands for, if it is a row we understand. */
		function rowPath(element) {
			const entry = element.getAttribute("data-files-entry");
			if (entry !== "file" && entry !== "directory" && entry !== "other") return undefined;
			const path = element.getAttribute("data-files-path");
			return path === null || path === "" ? undefined : path;
		}

		/** Make one rendered tree row draggable exactly once. */
		function decorate(element) {
			if (element.dataset[FLAG] === "1") return;
			if (rowPath(element) === undefined) return;
			element.dataset[FLAG] = "1";
			element.draggable = true;
			element.style.cursor = "grab";
			element.addEventListener("dragstart", (event) => {
				const path = rowPath(element);
				if (path === undefined) return;
				// DSH renders the tree as nested rows: a file <li> sits inside its
				// directory <li>, and both carry data-files-entry. Without this the
				// directory row's handler runs next on the same drag and overwrites
				// the payload with the folder path (observed 2026-11-26: dragging a
				// file inserted its folder). The innermost row wins.
				event.stopPropagation();
				setHeld(path);
				report("drag-start", { entry: element.getAttribute("data-files-entry"), path });
				if (event.dataTransfer !== null) {
					event.dataTransfer.effectAllowed = "copy";
					event.dataTransfer.setData(MIME, path);
					// Also plain text: any surface that takes a text drop (a search
					// field, another build's composer) then behaves natively.
					event.dataTransfer.setData("text/plain", path);
				}
				element.style.opacity = "0.45";
			});
			element.addEventListener("dragend", () => {
				element.style.opacity = "";
				clearHeld();
			});
		}

		/** Decorate a subtree, including the root when it already is a row. */
		function scan(root) {
			if (root === null || root.nodeType !== 1) return;
			if (root.matches?.(ENTRY)) decorate(root);
			root.querySelectorAll?.(ENTRY).forEach(decorate);
		}

		/** Tell the host half the browser half is mounted (diagnostic only). */
		function pingHost() {
			try {
				fetch("/file-tree-drag/alive", { method: "POST" }).catch(() => {});
			} catch {
				// ignore
			}
		}

		function apply(ctx) {
			pingHost();
			report("boot", { version: VERSION });

			/**
			 * Workspace-file right-click action. target.kind is 'file' or 'directory'
			 * and target.value.path is the absolute path captured by the sidebar
			 * navigator. The context-menu service is declared in dsh.client.inject;
			 * read it directly when present, otherwise wait via ctx.inject.
			 */
			try {
				const registerMenus = (menus) => {
					if (menus === undefined || menus === null || typeof menus.register !== "function") {
						report("menu-service-missing", {});
						return;
					}
					report("menu-registering", { kinds: ["file", "directory"] });
					const label = () => "添加到输入框";
					for (const kind of ["file", "directory"]) {
						ctx.effect(() => menus.register({
							id: `file-tree-drag.add-${kind}`,
							target: kind,
							order: 50,
							resolve: (value) => [{
								id: "add-to-input",
								label: label(),
								run: () => {
									const path = value && value.path;
									const sessionId = value && value.sessionId;
									if (typeof path !== "string" || path === "") return;
									const result = insertPath(path, undefined, ctx, sessionId);
									report("context-menu", { kind, path, sessionId, result });
								},
							}],
						}), `file-tree-drag: context menu ${kind}`);
					}
				};
				// The context-menu package is declared in dsh.client.inject, so the
				// service is normally ready here. Keep a ctx.inject fallback for
				// builds where activation order differs.
				let direct;
				try { direct = ctx.contextMenus; } catch { direct = undefined; }
				if (direct !== undefined && direct !== null && typeof direct.register === "function") {
					registerMenus(direct);
				} else {
					ctx.inject(["contextMenus"], (menuCtx) => registerMenus(menuCtx.contextMenus));
				}
			} catch (error) {
				report("context-menu-unavailable", { reason: String(error) });
			}

			/**
			 * Rows are only ever added under the file tree, so a mutation anywhere
			 * else (streaming transcript, typing, tool output) must not trigger a
			 * scan. Scans are also coalesced into one per animation frame.
			 */
			let pending = [];
			let frame = 0;
			const flush = () => {
				frame = 0;
				const roots = pending;
				pending = [];
				for (const root of roots) scan(root);
			};
			const enqueue = (node) => {
				if (pending.includes(node)) return;
				pending.push(node);
				if (frame === 0) frame = window.requestAnimationFrame(flush);
			};

			/** One-shot alarm when the tree renders rows we can no longer read. */
			let contractTimer = 0;
			let contractReported = false;
			const contractCheck = () => {
				contractTimer = 0;
				if (contractReported) return;
				const tree = document.querySelector(TREE);
				if (tree === null) return;
				if (tree.querySelector(ENTRY) !== null) return;
				// Empty folder and loading states also match a bare "no rows" — only
				// row-shaped elements prove that the markers themselves were renamed.
				const candidates = tree.querySelectorAll(CANDIDATE).length;
				if (candidates === 0) return;
				contractReported = true;
				report("contract-miss", {
					root: tree.getAttribute("data-files-root") ?? "",
					candidates,
					html: tree.outerHTML.slice(0, 1200)
				});
			};
			const scheduleContractCheck = () => {
				if (contractTimer !== 0 || contractReported) return;
				contractTimer = window.setTimeout(contractCheck, CONTRACT_SETTLE_MS);
			};

			const observer = new MutationObserver((records) => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (node.nodeType !== 1) continue;
						if (node.closest?.(TREE) === null) continue;
						enqueue(node);
					}
				}
				scheduleContractCheck();
			});
			observer.observe(document.body, { childList: true, subtree: true });
			scan(document.body);

			const onDragOver = (event) => {
				const hasMime = event.dataTransfer?.types?.includes(MIME) === true;
				if (!hasMime && heldPath() === undefined) return;
				event.preventDefault();
				if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
			};
			const onDrop = (event) => {
				const types = [...(event.dataTransfer?.types ?? [])];
				const fromTransfer = event.dataTransfer?.getData(MIME) ?? "";
				const stored = heldPath();
				const path = fromTransfer !== "" ? fromTransfer : stored ?? "";
				report("drop", { types, path, fromTransfer: fromTransfer !== "", stored: stored !== undefined });
				clearHeld();
				if (path === "") return;
				event.preventDefault();
				event.stopPropagation();
				const result = insertPath(path, { x: event.clientX, y: event.clientY }, ctx);
				report("insert", result);
			};
			const onDragEnd = () => {
				clearHeld();
			};
			/** A drag that never reaches dragend (row re-rendered mid-drag) must not leak. */
			const onPointerDown = () => {
				clearHeld();
			};

			window.addEventListener("dragover", onDragOver, true);
			window.addEventListener("drop", onDrop, true);
			window.addEventListener("dragend", onDragEnd, true);
			window.addEventListener("pointerdown", onPointerDown, true);

			ctx.effect(
				() => () => {
					observer.disconnect();
					if (frame !== 0) window.cancelAnimationFrame(frame);
					if (contractTimer !== 0) window.clearTimeout(contractTimer);
					window.removeEventListener("dragover", onDragOver, true);
					window.removeEventListener("drop", onDrop, true);
					window.removeEventListener("dragend", onDragEnd, true);
					window.removeEventListener("pointerdown", onPointerDown, true);
				},
				"file-tree-drag: listeners"
			);
			// One-shot diagnostic: report the live sessions.list shape so we can see
			// how this build exposes the current session (typed state has no `current`).
			try {
				const snap = ctx.sessions?.list?.getSnapshot?.() ?? {};
				const byId = snap.byId ?? {};
				const rows = Object.keys(byId);
				report("session-shape", {
					keys: Object.keys(snap),
					current: snap.current ?? null,
					idCount: (snap.ids ?? []).length,
					rowCount: rows.length,
					// Who looks current under the official rule, and how many are retained.
					retained: rows.filter(id => (byId[id]?.retainedBy?.mainView ?? 0) > 0).slice(0, 3),
					running: rows.filter(id => byId[id]?.running === true).slice(0, 3),
					sample: rows.slice(0, 2).map(id => ({ id: id.slice(0, 12), retainedBy: byId[id]?.retainedBy ?? null, running: byId[id]?.running ?? null })),
				});
			} catch (error) { report("session-shape-error", { reason: String(error) }); }
			report("apply-complete", { version: VERSION });
		}

		exports.apply = apply;
		// exports.inject takes SERVICE names, not package names (package names go in
		// package.json dsh.client.inject). Declaring package names here makes cordis
		// inject non-existent services and apply never runs — which killed both drag
		// and the menu. These are the service names the external drag-and-drop plugin
		// and the context-menu package use.
		exports.inject = ["sessions", "workspaces", "conversation"];
		return module.exports;
	}
});
