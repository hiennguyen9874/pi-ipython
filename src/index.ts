import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ProjectedSessionEntry,
	type SessionBoundaryDraft,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { listPiTools } from "./bridge/pi-tool-listing.ts";
import { CellModelCalls, resolveClassifier, resolveModelCallModel } from "./bridge/model-calls.ts";
import { answerHostRequest, bridgedTools } from "./bridge/pi-tools.ts";
import { effectivePackages, effectivePrelude, hasDefaultPackages, loadConfig, type PiIpythonConfig } from "./config.ts";
import { ensureKernelPython, kernelPathEnv, resolveProjectPython, RUNTIME_SRC_DIR } from "./kernel/bootstrap.ts";
import { oneToolCallPayload } from "./one-tool-call.ts";
import { KernelClient } from "./kernel/client.ts";
import { kernelTimeout } from "./kernel/test-timeouts.ts";
import { hostJournalPath, reapDeadHosts } from "./kernel/orphans.ts";
import { isOutlinePackage } from "./kernel/packages.ts";
import { contextHintLine, extendSystemPrompt, modelCallsSection, piToolsSection } from "./prompt/system-prompt.ts";
import { preludeNames } from "./kernel/prelude.ts";
import { activityText, KernelView } from "./render/kernel-view.ts";
import { BackgroundNotices, isCancelledBackgroundNotice } from "./session/background-notices.ts";
import { BackgroundStatus } from "./session/background-status.ts";
import { CellTags } from "./session/cell-tags.ts";
import { COMPACTED_CELLS_TYPE, compactedCellsNotice, compactedTags } from "./session/compacted-cells.ts";
import { element } from "./session/harness-markup.ts";
import { addKernelSummaryNote } from "./session/kernel-summary-note.ts";
import {
	anchorAfter,
	anchorIndex,
	type NoticeAnchor,
	savedAnchors,
	STATE_NOTICE_ANCHOR_TYPE,
	summaryAnchor,
	visibleAnchor,
} from "./session/notice-anchors.ts";
import { COLLAPSE_OFF_ERROR, parseCellTag, PI_CONTEXT_ORIGINAL_REQUEST, pointsToOriginals, readOriginal } from "./session/originals.ts";
import {
	candidateLine,
	type CheckedSpan,
	checkCollapse,
	collapseCandidates,
	checkDisjoint,
	type CollapseRecord,
	projectCollapse,
	COLLAPSE_FAILED_TYPE,
	collapseDiscardedNotice,
	collapseDrafts,
	collapseFailedNotice,
	collapseReceipt,
	CollapseError,
	LIST_OFF_ERROR,
	listRows,
	NOTICE_LABELS,
	parseCollapseTags,
	showsContextPressure,
	PI_CONTEXT_COLLAPSE_REQUEST,
	PI_CONTEXT_LIST_REQUEST,
	type StagedCollapse,
} from "./session/collapse.ts";
import {
	CONTEXT_OFF_ERROR,
	CONTEXT_PRESSURE_TYPE,
	ContextPressure,
	contextSnapshot,
	latestCompactionId,
	meterLine,
	PI_CONTEXT_USAGE_REQUEST,
	withLine,
} from "./session/context-pressure.ts";
import { commandStopMessage, taskStopMessage, type UserStopMessage } from "./session/user-stop.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME, kernelBootstrapCode, STATE_LOST_NOTICE } from "./tool/ipython-tool.ts";

export { COMPACTED_CELLS_TYPE, STATE_LOST_NOTICE };

/**
 * pi-ipython extension entry. Loading it means exclusive mode: the model sees only the
 * `ipython` tool, backed by one Kernel per session that starts on the first Cell.
 */
export default function piIpython(pi: ExtensionAPI): void {
	let kernel: KernelClient | undefined;
	let warmPackageLabels: Promise<string[]> | undefined;
	let cwd = process.cwd();
	let config: PiIpythonConfig = loadConfig(cwd).config;
	let journalPath: string | undefined;
	/** Live model and registry getters for Model-call availability. Set on session start. */
	let modelContext: Pick<ExtensionContext, "model" | "modelRegistry"> | undefined;
	/** The session's state directory: Command logs live in it, and it is deleted when the session shuts down. */
	const stateDir = newStateDir();
	/**
	 * Notices sent after a compaction (Python-state and Compacted-Cells notices) that pi has not persisted yet, in send
	 * order; `sent` once a request has carried one.
	 */
	let pendingNotices: PendingNotice[] = [];
	let pendingBranchNotice = false;
	/** Cause of a Kernel replacement the model has not been told about. */
	let unannouncedStateLoss: string | undefined;
	/** Notices queued but never sent before they stopped being true (Kernel replaced): dropped from context. */
	const voidedNotices = new Set<string>();
	/**
	 * The message each deferred notice (Python-state or Compacted-Cells) followed in the request that first carried it.
	 * Saved at turn end, restored on start.
	 */
	const stateNoticeAnchors = new Map<string, NoticeAnchor>();
	/** Notices whose anchor is not yet saved in the session. */
	const unsavedAnchors = new Set<string>();
	/**
	 * Where deferred notices sit in the model's view of this projection. Pi stores a deferred notice later than the
	 * model saw it, so a span that holds one of `noticeAnchors` before its end crosses the notice, and the stored
	 * entries in `movedNotices` are not where the model sees them.
	 */
	const noticePlacement = (projection: readonly ProjectedSessionEntry[]) => {
		const stored = new Map(projection.flatMap((p) => p.messages.flatMap((m) => {
			const id = deferredNoticeId(m);
			return id ? [[id, { entryId: p.sourceEntry.id, customType: (m as { customType: string }).customType }] as const] : [];
		})));
		const noticeAnchors = new Map<string, string>();
		const movedNotices = new Set<string>();
		for (const [id, { entryId }] of stateNoticeAnchors) {
			const customType = stored.get(id)?.customType ?? pendingNotices.find((n) => n.sent && n.id === id)?.customType;
			if (customType === undefined || entryId === undefined) continue;
			// A stored notice whose anchor compaction summarized follows the compaction summary.
			const visible = visibleAnchor(projection, entryId) ?? (stored.has(id) ? summaryAnchor(projection) : undefined);
			if (!visible) continue;
			// Notices after one compaction share an anchor; the first sent names it.
			if (!noticeAnchors.has(visible.entryId)) noticeAnchors.set(visible.entryId, NOTICE_LABELS[customType]!);
			const at = stored.get(id);
			if (at) movedNotices.add(at.entryId);
		}
		return { noticeAnchors, movedNotices };
	};
	/** Drops queued notices that match `which` and no request carried yet; a notice a request carried stays (ADR 0006). */
	const voidPendingNotices = (which: (notice: PendingNotice) => boolean) => {
		for (const notice of pendingNotices.filter(which)) if (!notice.sent) voidedNotices.add(notice.id);
		pendingNotices = pendingNotices.filter((notice) => !which(notice));
	};
	// The State-loss notice that follows a carried Python-state notice corrects it.
	const voidPendingStateNotice = () => voidPendingNotices((notice) => notice.customType === PYTHON_STATE_TYPE);
	/** Queues a notice sent after a compaction: persisted at once when idle, at turn end during a run. */
	const sendDeferredNotice = (customType: PendingNotice["customType"], content: string) => {
		const notice: PendingNotice = { customType, content, id: randomUUID(), timestamp: Date.now(), sent: false };
		pendingNotices.push(notice);
		pi.sendMessage({ customType, content, display: false, details: { noticeId: notice.id } }, { triggerTurn: false });
	};
	const onLost = (error: Error) => {
		unannouncedStateLoss = error.message;
		voidPendingStateNotice();
		notices.drop();
		backgroundStatus.stop();
	};

	/** The prelude statements of the current config. */
	const prelude = (): readonly string[] => effectivePrelude(config);
	/** Reports to the user: a UI notification, or stderr without a UI. Set on session start. */
	let report = (message: string, _type: "error" | "warning" | "info") => console.error(message);
	/** Whether pi has no run going. Set on session start. */
	let isIdle = () => false;
	const onBootstrapStderr = (stderr: string) => {
		for (const line of stderr.split("\n").filter((l) => l.trim())) report(`pi-ipython prelude: ${line}`, "warning");
	};

	// Answering `bash.completed` and `bash.consumed` at any time keeps the runtime from printing a warning
	// into background output; with notices off, both are acknowledged and dropped.
	const notices = new BackgroundNotices({
		isIdle: () => isIdle(),
		hasRunningCommand: () => kernel?.hasRunningCommand() ?? Promise.resolve(false),
		send: (message) => pi.sendMessage(message, { triggerTurn: true }),
		notify: (message) => report(message, "info"),
	});
	const hostHandlers = notices.hostHandlers;
	/** Shows the footer status. Set on session start. */
	let showStatus = (_text: string | undefined) => {};
	const backgroundStatus = new BackgroundStatus({
		listActivity: () => kernel?.listActivity() ?? Promise.resolve(undefined),
		isKernelReady: () => kernel?.isReady ?? false,
		show: (text) => showStatus(text),
	});
	/** Commands and tasks the model was told the user stopped, by their Kernel's opaque ids. */
	const userStops = new Set<string>();
	/** Tells the model once. Never starts a turn: during a run it joins the next request, while idle the next prompt. */
	const sendUserStop = (id: string, message: UserStopMessage) => {
		if (userStops.has(id)) return;
		userStops.add(id);
		pi.sendMessage(message, { triggerTurn: false });
	};

	const getOutputLimits = () => config.output;
	/** When the one-off Context-pressure notice may fire again. */
	const contextPressure = new ContextPressure();
	/** Hands out Cell tags while Collapse is on. */
	const cellTags = new CellTags();
	/** Collapses staged by Cells, keyed by the assistant entry of their turn: disjoint, in staging order, committed at its end. */
	const stagedCollapses = new Map<string, StagedCollapse[]>();

	const createKernel = (): KernelClient => {
		const { source, version } = config.python;
		const bootstrapCode = kernelBootstrapCode(prelude(), config.prelude.imports, config.editHelper);
		const commandLogEnv = {
			UNHARNESSED_BASH_LOG_DIR: path.join(stateDir, "bash"),
			UNHARNESSED_BASH_LOG_MAX_BYTES: String(config.commandLog.maxBytes),
		};
		if (source === "project") {
			// The project venv lacks the runtime: import it from the package's vendored sources.
			const pythonPath = [RUNTIME_SRC_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
			return new KernelClient({
				cwd,
				resolvePython: () => resolveProjectPython(cwd),
				bootstrapCode,
				onBootstrapStderr,
				env: { PYTHONPATH: pythonPath, ...commandLogEnv },
				journalPath,
				onLost,
				hostHandlers,
				getOutputLimits,
			});
		}
		const packages = effectivePackages(config);
		return new KernelClient({
			cwd,
			resolvePython: async () => (await ensureKernelPython({ pythonVersion: version, packages })).python,
			bootstrapCode,
			onBootstrapStderr,
			env: { ...kernelPathEnv(), ...commandLogEnv },
			journalPath,
			onLost,
			hostHandlers,
			getOutputLimits,
		});
	};

	// Keep live discovery and Bridged calls aligned; ipython's prepareLoadout hides direct declarations.
	const forceExclusive = () => {
		const callable = bridgedTools(pi.getAllTools(), IPYTHON_TOOL_NAME);
		const direct = callable.filter((tool) => tool.exposure === "direct");
		pi.setActiveTools([IPYTHON_TOOL_NAME, ...direct.map((tool) => tool.name)]);
		return callable;
	};

	pi.registerTool(
		createIpythonTool({
			getKernel: () => (kernel ??= createKernel()),
			killKernel: async () => {
				voidPendingStateNotice();
				notices.drop();
				backgroundStatus.stop();
				await kernel?.shutdown();
				kernel = undefined;
			},
			getOutputLimits,
			getConfirmEachCell: () => config.confirmEachCell,
			takeStateLoss: () => {
				const cause = unannouncedStateLoss;
				unannouncedStateLoss = undefined;
				return cause;
			},
			answerHostRequest: (data, ctx, signal, toolCallId) => {
				if (data.type === PI_CONTEXT_USAGE_REQUEST) {
					const { enabled } = config.contextManagement;
					if (!enabled) throw new Error(CONTEXT_OFF_ERROR);
					const snapshot = readContextSnapshot(ctx);
					contextPressure.observe(snapshot, latestCompactionId(ctx.sessionManager));
					return Promise.resolve(snapshot);
				}
				if (data.type === PI_CONTEXT_ORIGINAL_REQUEST) {
					const { enabled, collapse } = config.contextManagement;
					const branch = ctx.sessionManager.getBranch();
					// Collapse headers and Compacted-Cells notices name original(): it outlives the switches while the branch carries one.
					if (!(enabled && collapse) && !pointsToOriginals(branch)) throw new Error(enabled ? COLLAPSE_OFF_ERROR : CONTEXT_OFF_ERROR);
					const n = parseCellTag(data.tag);
					if (n === undefined) throw new Error(`Invalid Cell tag ${JSON.stringify(data.tag)}: expected a tag such as "c12"`);
					return Promise.resolve(readOriginal(branch, n, IPYTHON_TOOL_NAME));
				}
				if (data.type === PI_CONTEXT_LIST_REQUEST) {
					const { enabled, collapse, list } = config.contextManagement;
					if (!(enabled && collapse && list)) throw new Error(!enabled ? CONTEXT_OFF_ERROR : !collapse ? COLLAPSE_OFF_ERROR : LIST_OFF_ERROR);
					return Promise.resolve(listRows({
						branch: ctx.sessionManager.getBranch(),
						projection: ctx.sessionManager.buildSessionProjection().entries,
						toolName: IPYTHON_TOOL_NAME,
					}));
				}
				if (data.type === PI_CONTEXT_COLLAPSE_REQUEST) {
					const { enabled, collapse } = config.contextManagement;
					if (!(enabled && collapse)) throw new Error(enabled ? COLLAPSE_OFF_ERROR : CONTEXT_OFF_ERROR);
					const { start, end, summary } = parseCollapseTags(data);
					const branch = ctx.sessionManager.getBranch();
					const turn = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant" &&
						entry.message.content.some((block) => block.type === "toolCall" && block.id === toolCallId));
					if (!turn) throw new CollapseError("Collapse is only available from a Cell the model called");
					const projection = ctx.sessionManager.buildSessionProjection().entries;
					const span = checkCollapse({
						start, end, summary, branch, projection,
						currentEntryId: turn.id,
						toolName: IPYTHON_TOOL_NAME,
						...noticePlacement(projection),
						contextTokens: ctx.getContextUsage()?.tokens,
					});
					// Parallel Cells of one turn run one after another, so the first to stage wins deterministically. A
					// failed Cell's Collapses are already gone: message_end discards them before the next Cell starts.
					const staged = stagedCollapses.get(turn.id) ?? [];
					checkDisjoint(span, staged);
					stagedCollapses.set(turn.id, [...staged, {
						toolCallId, assistantEntryId: turn.id, start, end, summary,
						tags: span.tags, entryIds: span.entryIds, fingerprint: span.fingerprint,
					}]);
					return Promise.resolve(collapseReceipt(span));
				}
				const bridged = forceExclusive();
				const callable = new Set(ctx.tools.map((tool) => tool.name));
				return answerHostRequest(data, bridged.filter((tool) => callable.has(tool.name)), ctx, signal, config.harnessTools.search, config.harnessTools.api);
			},
			// The `harness` API: its tool calls while a Harness tool is callable and the `harness.context` hint line while context
			// management is on, then the Listed Harness tools.
			describePiTools: (loadout) => {
				const bridged = new Set(bridgedTools(pi.getAllTools(), IPYTHON_TOOL_NAME).map((tool) => tool.name));
				const callable = loadout.callable.some((tool) => bridged.has(tool.name));
				const api = [
					...(callable ? [piToolsSection(config.harnessTools.search, config.parallelWorkPrompt, config.harnessTools.api)] : []),
					...(config.contextManagement.enabled ? [contextHintLine(config.contextManagement.collapse)] : []),
				].join("\n");
				if (api === "") return undefined;
				const listed = callable && config.harnessTools.list
					? listPiTools(loadout, bridged, { compact: config.harnessTools.compact, search: config.harnessTools.search, api: config.harnessTools.api })
					: undefined;
				return [api, ...(listed ? [listed] : [])].join("\n\n");
			},
			startModelCalls: (ctx, signal, onChange) => new CellModelCalls(() => config.modelCalls, ctx, signal, onChange),
			describeModelCalls: () => {
				const settings = config.modelCalls;
				if (!settings.enabled || !modelContext) return undefined;
				const model = resolveModelCallModel(settings, modelContext);
				const classifier = resolveClassifier(settings, modelContext.modelRegistry);
				return modelCallsSection({
					maxPerCell: settings.maxPerCell,
					ask: typeof model !== "string",
					askImages: typeof model !== "string" && model.input.includes("image"),
					classify: typeof classifier !== "string",
					classifierImages: typeof classifier !== "string" && classifier.input.includes("image"),
				});
			},
		}),
	);

	pi.registerCommand("kernel", {
		description: "Show what the Kernel is running, and stop Background work",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") return report("/kernel needs the TUI or RPC mode.", "warning");
			if (!kernel?.isReady) {
				return ctx.ui.notify(kernel?.isRunning ? "The Kernel is still starting." : "No Kernel is running. The first Cell starts one.", "info");
			}
			if (ctx.mode === "rpc") {
				const activity = await kernel.listActivity();
				return ctx.ui.notify(activity ? activityText(activity) : "The Kernel is not answering.", activity ? "info" : "warning");
			}
			await ctx.ui.custom<void>((tui, theme, keybindings, done) => new KernelView(tui, theme, keybindings, {
				list: () => kernel?.listActivity() ?? Promise.resolve(undefined),
				isKernelReady: () => kernel?.isReady ?? false,
				tail: (command, lines) => kernel?.tailCommand(command.id, lines) ?? Promise.resolve(undefined),
				kill: async (command) => {
					const { killed, awaited } = await kernel?.killCommand(command.id) ?? { killed: false, awaited: false };
					// The Cell that awaits it gets a Command-status line instead.
					if (killed && !awaited) sendUserStop(command.id, commandStopMessage(command));
					return killed;
				},
				cancel: async (task) => {
					const cancelled = await kernel?.cancelTask(task.id) ?? false;
					if (cancelled) sendUserStop(task.id, taskStopMessage(task));
					return cancelled;
				},
			}, () => done()));
		},
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName === IPYTHON_TOOL_NAME && ctx.hasUI) void backgroundStatus.refresh();
	});

	pi.on("session_start", (event, ctx) => {
		pendingNotices = [];
		pendingBranchNotice = false;
		stagedCollapses.clear();
		contextPressure.rearm();
		cellTags.reset();
		stateNoticeAnchors.clear();
		unsavedAnchors.clear();
		for (const [id, anchor] of savedAnchors(ctx.sessionManager.getEntries())) stateNoticeAnchors.set(id, anchor);
		// A new session's Kernel is fresh; any loss is announced below, before its first turn.
		unannouncedStateLoss = undefined;
		cwd = ctx.cwd;
		const loaded = loadConfig(cwd, getAgentDir(), ctx.isProjectTrusted());
		config = loaded.config;
		modelContext = ctx;
		report = (message, type) => {
			if (ctx.hasUI) ctx.ui.notify(message, type);
			else console.error(message);
		};
		isIdle = () => ctx.isIdle();
		backgroundStatus.stop();
		showStatus = (text) => {
			// A poll or a lost Kernel can report after pi replaced this context: a footer must not crash pi.
			try { ctx.ui.setStatus(BACKGROUND_STATUS_KEY, text); } catch {}
		};
		notices.reset();
		// Print and JSON modes exit once the prompt is done: nothing could start the turn.
		notices.enabled = config.backgroundNotices && (ctx.mode === "tui" || ctx.mode === "rpc");
		for (const error of loaded.errors) report(`pi-ipython config: ${error}`, "error");
		for (const warning of loaded.warnings) report(`pi-ipython config: ${warning}`, "warning");
		if (config.modelCalls.enabled) {
			const model = resolveModelCallModel(config.modelCalls, ctx);
			if (typeof model === "string") report(`pi-ipython config: ${model}; every harness.ask call will fail`, "warning");
			if (config.modelCalls.classifier !== undefined) {
				const classifier = resolveClassifier(config.modelCalls, ctx.modelRegistry);
				if (typeof classifier === "string") report(`pi-ipython config: ${classifier}; every harness.classify call will fail`, "warning");
			}
		}

		// Kernels of pi hosts that died without shutting them down.
		const journalDir = path.join(getAgentDir(), "pi-ipython", "journal");
		reapDeadHosts(journalDir);
		journalPath = hostJournalPath(journalDir);

		// Warm the venv in the background; a build failure resurfaces on the first Cell.
		warmPackageLabels = undefined;
		if (config.python.source === "uv") {
			const packages = effectivePackages(config);
			const warm = ensureKernelPython({ pythonVersion: config.python.version, packages })
				.then(({ packageLabels }) => packageLabels, () => []);
			warmPackageLabels = packages.length > 0 ? warm : Promise.resolve([]);
		}

		// Summaries can contain Python state even when their Cells are not on this branch.
		if (["resume", "fork"].includes(event.reason) || mayContainEarlierState(ctx.sessionManager.getBranch())) {
			pi.sendMessage({ customType: STATE_LOST_TYPE, content: STATE_LOST_NOTICE, display: false }, { deliverAs: "nextTurn" });
		}
		forceExclusive();
	});
	pi.on("before_provider_request", (event, ctx) =>
		config.parallelToolCalls ? undefined : oneToolCallPayload(event.payload, ctx.model?.api));
	// Extend pi's prompt instead of replacing it (ADR 0005): the forced result keeps SYSTEM.md, APPEND_SYSTEM.md,
	// and other extensions' edits of `systemPrompt`, and stays fixed for the run.
	pi.on("before_agent_start", async (event, ctx) => {
		forceExclusive();
		const message = notices.onRunStart(event, () => ctx.abort());
		const packageLabels = await warmPackageLabels;
		const options = event.systemPromptOptions;
		// An earlier codemode hook may have listed tools before we deactivated it.
		delete options.sections.codemode;
		// pi reconciles the hook's snapshot with the live loadout only after this handler returns.
		if (options.forceSystemPrompt === undefined) {
			options.selectedTools = pi.getActiveTools();
			options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools.filter((name) => name !== IPYTHON_TOOL_NAME)])];
		}
		const systemPrompt = extendSystemPrompt(event.systemPrompt, options.skills ?? [], {
			// The prelude still runs with prompt off; only the model is not told about it.
			prelude: config.prelude.prompt ? { ...config.prelude, includeDefaultPackageImports: hasDefaultPackages(config) } : undefined,
			backgroundNotices: notices.enabled,
			parallelWorkPrompt: config.parallelWorkPrompt,
			editHelper: config.editHelper,
			packageLabels,
		}, { after: config.systemPrompt.ipythonAfter, before: config.systemPrompt.ipythonBefore });
		if (pendingBranchNotice) {
			pendingBranchNotice = false;
			pi.sendMessage({ customType: BRANCH_NOTICE_TYPE, content: BRANCH_NOTICE, display: false }, { deliverAs: "nextTurn" });
		}
		return { systemPrompt, ...(message ? { message } : {}) };
	});
	/** What `harness.context.usage()` reports, as pi stands now. */
	const readContextSnapshot = (ctx: ExtensionContext) =>
		contextSnapshot(ctx.getContextUsage(), pi.getSettings(), ctx.model, config.contextManagement.noticeThreshold);
	// Cell tags go on every finalized ipython result before pi stores it, including the errors pi makes without running
	// the tool (invalid arguments, blocked or aborted before the Cell started). New content only (ADR 0009).
	// The per-Cell meter ends the same results with the latest available estimate, which does not count the result itself;
	// in "auto" mode only while that estimate is at or past the notice threshold.
	pi.on("message_end", (event, ctx) => {
		const { enabled, collapse, meter } = config.contextManagement;
		const { message } = event;
		if (!enabled || message.role !== "toolResult" || message.toolName !== IPYTHON_TOOL_NAME) return;
		let result = collapse ? cellTags.tag(message, ctx.sessionManager.getEntries()) : message;
		// A failed or aborted Cell commits nothing, so the receipts it printed are corrected in the same result.
		const discarded = message.isError ? [...stagedCollapses.values()].flat().filter((s) => s.toolCallId === message.toolCallId) : [];
		if (discarded.length > 0) {
			// Cells run one after another (`executionMode: "sequential"`), so the turn's next Cell may stage these spans again.
			for (const [turnId, staged] of stagedCollapses) stagedCollapses.set(turnId, staged.filter((s) => !discarded.includes(s)));
			result = withLine(result, collapseDiscardedNotice(discarded));
		}
		// A meter that cannot be computed (pi rejects the settings) is left out; it never costs the result its tag.
		let line: string | undefined;
		try {
			line = meter === false ? undefined : meterLine(readContextSnapshot(ctx), meter);
		} catch {
			line = undefined;
		}
		if (line !== undefined) result = withLine(result, line);
		return result === message ? undefined : { message: result };
	});
	// The Context-pressure notice rides on the turn boundary: new content only, appended after the turn's messages.
	// Pi checks compaction after this handler, so a turn that jumps past the compaction trigger skips the notice.
	pi.on("turn_end", (event, ctx) => {
		const staged = stagedCollapses.get(event.messageEntryId) ?? [];
		// Staged state never outlives its turn.
		stagedCollapses.clear();
		// Anchors are saved whatever the config: a committed Collapse outlives the feature being turned off.
		const entries = [...event.entries, ...[...unsavedAnchors].flatMap((noticeId): SessionBoundaryDraft[] => {
			const anchor = stateNoticeAnchors.get(noticeId);
			return anchor ? [{ type: "custom", customType: STATE_NOTICE_ANCHOR_TYPE, data: { noticeId, ...anchor } }] : [];
		})];
		unsavedAnchors.clear();
		const withEntries = () => entries.length === event.entries.length ? undefined : { entries };
		const { enabled, collapse } = config.contextManagement;
		if (!enabled || event.outcome !== "completed") return withEntries();
		// Each Collapse is checked again against the projection as it now stands: earlier handlers' drafts and the
		// Collapses committed before it included. One that no longer holds leaves the others alone.
		let projection = event.context.contextEntries;
		const pendingRecords: CollapseRecord[] = [];
		for (const one of collapse ? staged : []) {
			const result = event.toolResults.find((r) => r.toolCallId === one.toolCallId);
			if (!result || result.isError) continue;
			const committed = commitCollapse(one, projection, pendingRecords, ctx);
			entries.push(...committed.entries);
			if (!committed.span) continue;
			const applied = projectCollapse(projection, committed.span);
			projection = applied.projection;
			pendingRecords.push(applied.record);
		}
		const snapshot = readContextSnapshot(ctx);
		// The suggested spans come from the projection the notice goes out with: every Collapse committed here is already applied.
		const candidates = () => {
			// A suggestion that cannot be computed is left out; it never costs the notice.
			try {
				return candidateLine(collapseCandidates({
					branch: ctx.sessionManager.getBranch(),
					projection,
					toolName: IPYTHON_TOOL_NAME,
					...noticePlacement(projection),
					contextTokens: ctx.getContextUsage()?.tokens,
					pendingRecords,
				}));
			} catch {
				return undefined;
			}
		};
		const content = contextPressure.noticeAtTurnEnd(snapshot, latestCompactionId(ctx.sessionManager), collapse, candidates);
		if (content !== undefined) entries.push({ type: "custom_message", customType: CONTEXT_PRESSURE_TYPE, content, display: false });
		// A Collapse took the last notice, and the how-to with it. Re-arm only now: this turn's estimate still counts the span.
		else if (showsContextPressure(event.context.contextEntries) && !showsContextPressure(projection)) contextPressure.rearm();
		return withEntries();
	});
	/** The entries that commit a staged Collapse, or a short failure notice when it no longer holds. */
	const commitCollapse = (
		staged: StagedCollapse,
		projection: Parameters<typeof checkCollapse>[0]["projection"],
		pendingRecords: readonly CollapseRecord[],
		ctx: ExtensionContext,
	): { entries: SessionBoundaryDraft[]; span?: CheckedSpan } => {
		let reason: string;
		try {
			const span = checkCollapse({
				...staged,
				branch: ctx.sessionManager.getBranch(),
				projection,
				currentEntryId: staged.assistantEntryId,
				toolName: IPYTHON_TOOL_NAME,
				...noticePlacement(projection),
				contextTokens: ctx.getContextUsage()?.tokens,
				pendingRecords,
			});
			if (span.fingerprint === staged.fingerprint) return { entries: collapseDrafts(span), span };
			reason = "the span changed after it was staged";
		} catch (error) {
			if (!(error instanceof CollapseError)) throw error;
			reason = error.message;
		}
		return { entries: [{ type: "custom_message", customType: COLLAPSE_FAILED_TYPE, content: collapseFailedNotice(staged, reason), display: false }] };
	};
	pi.on("agent_settled", (event) => {
		stagedCollapses.clear();
		notices.onSettled(event.aborted);
	});
	// Python state follows the Kernel, not the conversation: on a branch switch the user decides whether it still fits.
	pi.on("session_tree", async (_event, ctx) => {
		// A second switch before the next turn supersedes the previous branch warning.
		pendingBranchNotice = false;
		voidPendingStateNotice();
		// pi stored it on the branch left behind (a switch waits for idle), where it stays true: it is not voided.
		pendingNotices = pendingNotices.filter((notice) => notice.customType !== COMPACTED_CELLS_TYPE);
		stagedCollapses.clear();
		if (!kernel?.isRunning) return;
		const choice = ctx.mode === "tui" && ctx.hasUI
			? await ctx.ui.select("Branch switched. Python state may not match this branch.", [KEEP_KERNEL, RESTART_KERNEL, KEEP_KERNEL_SILENTLY])
			: KEEP_KERNEL;
		if (choice === RESTART_KERNEL) {
			notices.drop();
			backgroundStatus.stop();
			await kernel.shutdown();
			kernel = undefined;
			unannouncedStateLoss = undefined;
			pi.sendMessage({ customType: STATE_LOST_TYPE, content: STATE_LOST_NOTICE, display: false }, { deliverAs: "nextTurn" });
			ctx.ui.notify?.("Kernel stopped; earlier Python state is unavailable.", "info");
		} else if (choice !== KEEP_KERNEL_SILENTLY) {
			pendingBranchNotice = true;
		}
	});
	pi.on("session_before_compact", ({ preparation }) => {
		if (kernel?.isRunning) addKernelSummaryNote(preparation);
	});
	// Compaction summarises the conversation, but the Kernel keeps its namespace: tell the model what survived. Then name
	// the Cells it summarized, which original() still reads, whether or not a Kernel runs.
	pi.on("session_compact", async (event, ctx) => {
		if (event.reason === "manual") notices.afterManualCompaction();
		const { enabled, collapse } = config.contextManagement;
		const tags = enabled && collapse
			? compactedTags(ctx.sessionManager.getBranch(), IPYTHON_TOOL_NAME)
			: [];
		await sendPythonStateNotice();
		if (tags.length > 0) sendDeferredNotice(COMPACTED_CELLS_TYPE, compactedCellsNotice(tags));
	});
	const sendPythonStateNotice = async () => {
		const current = kernel;
		if (!current?.isRunning) return;
		// The prelude's names are re-created by the bootstrap, like the Kernel builtins, which the runtime already leaves
		// out. A builtin that is not bound (`edit` with `editHelper` off, `outline` without its package) is a name like any other.
		const bootstrapNames = new Set(preludeNames(prelude()));
		const listed = await current.listNames(AbortSignal.timeout(STATE_LISTING_TIMEOUT_MS));
		const names = listed?.filter((name) => !bootstrapNames.has(name)) ?? null;
		// A failed listing still gets a notice, unless the Kernel stopped meanwhile.
		if (names === null && !(kernel === current && current.isRunning)) return;
		sendDeferredNotice(PYTHON_STATE_TYPE, pythonStateNotice(names));
	};
	pi.on("session_compact_failed", (event) => {
		if (event.reason === "manual") notices.afterManualCompaction();
	});
	pi.on("context", (event, ctx) => {
		// A notice its Kernel did not outlive must not claim that Python state persisted.
		const messages = event.messages.filter((m) =>
			!isCancelledBackgroundNotice(m) && !voidedNotices.has(deferredNoticeId(m) ?? ""));
		let changed = messages.length !== event.messages.length;
		let projection: readonly ProjectedSessionEntry[] | undefined;
		const currentProjection = () => (projection ??= ctx.sessionManager.buildSessionProjection().entries);
		// pi persists a deferred notice at turn end, after that turn's messages: put it back where requests carried it,
		// after what now stands in for that message once a Collapse omitted it, or after the compaction summary once a
		// compaction summarized it. Notices with the same anchor keep their order.
		const restore = () => {
			for (const [id, anchor] of stateNoticeAnchors) {
				const at = messages.findIndex((m) => deferredNoticeId(m) === id);
				if (at < 0) continue;
				let after = anchorIndex(messages, anchor, currentProjection);
				if (after < 0) continue;
				while (after + 1 < at && sharesAnchor(messages[after + 1]!, anchor)) after++;
				if (after + 1 >= at) continue;
				messages.splice(after + 1, 0, ...messages.splice(at, 1));
				changed = true;
			}
		};
		// Stored notices first, so a new notice never anchors to one still sitting at its stored place.
		restore();
		// Make deferred notices visible to continuations and overflow retries without steering another turn. Notices a
		// request carries first follow its last message; they share that anchor, in send order.
		pendingNotices = pendingNotices.filter((notice) => !messages.some((m) => deferredNoticeId(m) === notice.id));
		const anchor = pendingNotices.some((notice) => !stateNoticeAnchors.has(notice.id))
			? anchorAfter(messages, currentProjection())
			: undefined;
		for (const notice of pendingNotices) {
			notice.sent = true;
			if (anchor && !stateNoticeAnchors.has(notice.id)) {
				stateNoticeAnchors.set(notice.id, anchor);
				unsavedAnchors.add(notice.id);
			}
			messages.push({
				role: "custom" as const,
				customType: notice.customType,
				content: notice.content,
				display: false,
				details: { noticeId: notice.id },
				timestamp: notice.timestamp,
			});
			changed = true;
		}
		// Pending notices a request already carried go back to their anchor too.
		if (pendingNotices.length > 0) restore();
		return changed ? { messages } : undefined;
	});
	/** Whether `m` is a deferred notice placed at `anchor`. */
	const sharesAnchor = (m: Parameters<typeof deferredNoticeId>[0], anchor: NoticeAnchor) => {
		const other = stateNoticeAnchors.get(deferredNoticeId(m) ?? "");
		return other !== undefined && other.key === anchor.key && other.occurrence === anchor.occurrence;
	};
	pi.on("session_shutdown", async () => {
		pendingNotices = [];
		notices.drop();
		backgroundStatus.stop();
		await kernel?.shutdown();
		kernel = undefined;
		rmSync(stateDir, { recursive: true, force: true });
	});
}

/** A fresh path for a session's state directory; whoever writes into it creates it. */
function newStateDir(): string {
	return path.join(tmpdir(), `pi-ipython-session-${randomUUID()}`);
}

const BACKGROUND_STATUS_KEY = "pi-ipython";

export const STATE_LOST_TYPE = "ipython_state_lost";

export const BRANCH_NOTICE_TYPE = "ipython_branch_switch";
export const BRANCH_NOTICE =
	"The conversation switched to another branch, but the Python Kernel kept running: its variables, functions, and imports may come from Cells that are not on this branch, and Cells on this branch may not have run in it. Check Python state before relying on it.";
export const PYTHON_STATE_TYPE = "ipython_state";
// A stuck Kernel degrades the notice to no names instead of holding up compaction.
const STATE_LISTING_TIMEOUT_MS = kernelTimeout("STATE_LISTING", 5_000);

const STATE_NOTICE_MAX_NAMES = 50;
// Includes all wording and escaped names; JavaScript string length counts UTF-16 code units.
const STATE_NOTICE_MAX_CHARS = 2_000;

/** The Python-state notice; `names` is null when the listing failed. */
function pythonStateNotice(names: string[] | null): string {
	return element("python-state", {}, pythonStateText(names));
}

/** The Python-state notice's text inside its element, within the notice's character limit. */
function pythonStateText(names: string[] | null): string {
	const maxChars = STATE_NOTICE_MAX_CHARS - element("python-state", {}, "").length;
	const base = "Your Python kernel persisted through compaction; its remaining variables, imports, and helpers are still available.";
	if (names === null) return `${base} Could not list Python names; inspect \`globals()\`.`;

	const filtered = " Private and bootstrap names are not listed.";
	if (names.length === 0) return `${base}${filtered} No eligible names to list.`;

	const omittedText = (count: number) => count > 0 ? ` ${count} more omitted; inspect \`globals()\`.` : "";
	const listed: string[] = [];
	for (const name of names) {
		if (listed.length === STATE_NOTICE_MAX_NAMES) break;
		// Arbitrary globals() keys can contain separators and newlines; keep ordinary names readable.
		const rendered = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
		const candidate = [...listed, rendered];
		const text = `${base}${filtered} These names are still defined: ${candidate.join(", ")}.${omittedText(names.length - candidate.length)}`;
		if (text.length > maxChars) break;
		listed.push(rendered);
	}
	const detail = listed.length > 0 ? ` These names are still defined: ${listed.join(", ")}.` : "";
	return `${base}${filtered}${detail}${omittedText(names.length - listed.length)}`;
}

/** A notice sent after a compaction that pi has not persisted yet. */
interface PendingNotice {
	customType: typeof PYTHON_STATE_TYPE | typeof COMPACTED_CELLS_TYPE;
	content: string;
	id: string;
	timestamp: number;
	/** Whether a request has carried it. */
	sent: boolean;
}

/** The id of the deferred notice (Python-state or Compacted-Cells) a message carries, if it is one. */
function deferredNoticeId(m: { role: string; customType?: string; details?: unknown }): string | undefined {
	return m.role === "custom" && (m.customType === PYTHON_STATE_TYPE || m.customType === COMPACTED_CELLS_TYPE)
		? (m.details as { noticeId?: string } | undefined)?.noticeId
		: undefined;
}

const KEEP_KERNEL = "Keep Kernel";
const RESTART_KERNEL = "Restart Kernel";
const KEEP_KERNEL_SILENTLY = "Keep Kernel (no model notice)";

function mayContainEarlierState(branch: SessionEntry[]): boolean {
	return branch.some(
		(entry) => entry.type === "branch_summary" || entry.type === "compaction" ||
			(entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === IPYTHON_TOOL_NAME),
	);
}
