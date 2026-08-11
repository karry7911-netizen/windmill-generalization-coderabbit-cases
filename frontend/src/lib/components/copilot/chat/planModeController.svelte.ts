import type { ChatCompletionSystemMessageParam } from 'openai/resources/chat/completions.mjs'
import type { ArtifactVersionTarget } from '$lib/components/sessions/previewRouter'
import { createToolDef, type Tool, type ToolCallbacks } from './shared'
import {
	appendPlanModeInstructions,
	derivePlanTitle,
	enterPlanModeArgs,
	exitPlanModeArgs,
	exitPlanModeRejection,
	planChangeNoteOf,
	planReasonOf,
	planSummaryOf,
	ENTER_PLAN_MODE_TOOL,
	ENTER_PLAN_MODE_TOOL_DESCRIPTION,
	EXIT_PLAN_MODE_TOOL,
	EXIT_PLAN_MODE_TOOL_DESCRIPTION,
	PLAN_MODE_MESSAGES
} from './planMode'
import { normalizeChangeNote } from './artifacts/artifactLimits'
import { currentVersion, type PersistedArtifact } from './artifacts/artifactsDB'
import { PlanSlotTakenError, type SessionArtifactsStore } from './artifacts/artifactsState.svelte'

/**
 * What plan mode needs from the chat it runs in. Narrow on purpose: plan mode is a posture
 * over someone else's autonomy state, so it reads that state and asks for the two changes
 * it can cause — entering, and handing the posture back — rather than owning it.
 */
export interface PlanModeHost {
	/** Offered in this chat *and* selected. */
	readonly active: boolean
	/** Offered in this chat at all. */
	readonly available: boolean
	/** An autonomy mode is auto-accepting confirmations, so there is no one to ask before
	 * entering a read-only posture — which makes offering it meaningless. */
	readonly autoAccepting: boolean
	readonly isSessionChat: boolean
	readonly sessionId: string | undefined
	readonly chatId: string | undefined
	readonly artifacts: SessionArtifactsStore
	openArtifact(id: string, name: string, version: ArtifactVersionTarget): void
	enter(): void
	/** Hand the posture back to whatever preceded plan mode. */
	restore(): void
}

/** What the approval is stamped with: read off the write that proposed the plan, so nothing
 * has to re-read the document and race a later one. */
type PlanSaveResult = { id: string; name: string; version: number }

/** A settled proposal write. The failure carries the message the model is answered with, so
 * a lost slot and an unwritable store stay distinguishable once only `fn` is left to report
 * them — it runs after the confirmation, which is the first moment either can be said. */
type PlanSaveOutcome = { plan: PlanSaveResult } | { error: string }

/**
 * Plan mode: the two tools, the document the proposal is saved to, and the round that ties
 * an approval back to the proposal it belongs to.
 *
 * A round runs from entering plan mode to the proposal the user decides on. Nothing in it is
 * undone — a refused proposal stands as the newest version of the plan document, with the
 * version the user agreed to still in its history — so a round only has to remember the write
 * it made, for an approval that lands after the chat has moved on.
 */
export class PlanModeController {
	#host: PlanModeHost
	/** Keyed by tool call so a card's confirmation hook and the tool's `fn` share one write. */
	#save: { toolId: string; doc: Promise<PlanSaveOutcome> } | undefined
	/** Bumped only on *entering*, so it names the planning round rather than the conversation:
	 * a chat rotation mid-approval must still let that approval hand the posture back, while a
	 * round the user has since left and re-entered must not. */
	#epoch = 0
	/** Drives the prompt's escalation once the model keeps retrying blocked tools. */
	blocksThisTurn = $state(0)

	constructor(host: PlanModeHost) {
		this.#host = host
	}

	/** The write the current round's proposal is making, once one is under way. The card's
	 * confirmation hook deliberately does not block on it, so this is how a caller waits for
	 * it to settle. */
	get pendingSave(): Promise<PlanSaveOutcome> | undefined {
		return this.#save?.doc
	}

	/** The posture was entered: a new round, whose approval is its own. One still in flight
	 * from the previous round must not end this one. */
	startRound = () => {
		this.#save = undefined
		this.#epoch++
	}

	/** The conversation rotated. The save-dedup belongs to it; the plan document does not —
	 * that one is the session's, and rotating a chat leaves it exactly where it was. */
	resetRound = () => {
		this.#save = undefined
	}

	resetBlocks = () => {
		this.blocksThisTurn = 0
	}

	noteBlockedTool = () => {
		this.blocksThisTurn++
	}

	/** The plan-mode instructions, or the prompt untouched when the posture is off — they have
	 * to leave the prompt on approval, or the model is still told it may not build while the
	 * gate has already opened. */
	decorateSystemMessage = (
		base: ChatCompletionSystemMessageParam
	): ChatCompletionSystemMessageParam =>
		this.#host.active ? appendPlanModeInstructions(base, this.blocksThisTurn) : base

	/**
	 * Only the transition available in the current posture is exposed. Auto-accepting modes
	 * expose neither transition because entering plan mode requires an explicit user choice.
	 */
	get tools(): Tool<any>[] {
		if (!this.#host.available) return []
		if (this.#host.autoAccepting) return []
		return this.#host.active ? [this.exitTool] : [this.enterTool]
	}

	// This safety tag is what keeps plan mode escapable through its handoff tool.
	exitTool: Tool<any> = {
		def: createToolDef(exitPlanModeArgs, EXIT_PLAN_MODE_TOOL, EXIT_PLAN_MODE_TOOL_DESCRIPTION),
		planModeSafe: true,
		requiresConfirmation: true,
		validateBeforeConfirmation: ({ args }) => exitPlanModeRejection(args),
		confirmationMessage: (args) => planSummaryOf(args) ?? PLAN_MODE_MESSAGES.exitPrompt,
		cancellationMessage: PLAN_MODE_MESSAGES.exitDeclined,
		showDetails: true,
		onConfirmationRequested: (p) => {
			void this.#ensurePlanDoc(p)
		},
		fn: async ({ args, toolCallbacks, toolId }) => {
			const save = this.#ensurePlanDoc({ args, toolCallbacks, toolId })
			// Captured before the await: the approval belongs to the round that proposed this
			// plan, and the user can leave and re-enter plan mode while the write is in flight.
			const epoch = this.#epoch
			const saved = await save
			// Reporting the failure is `fn`'s to do and no earlier: the write settles while the
			// card is still waiting to be confirmed, and clearing that card from underneath the
			// wait would take away the only control left that resolves it.
			if ('error' in saved) {
				toolCallbacks.setToolStatus(toolId, {
					content: 'Plan was not saved',
					error: saved.error
				})
				return saved.error
			}
			if (!(await this.#markApproved(saved.plan.id, saved.plan.version))) {
				toolCallbacks.setToolStatus(toolId, {
					content: 'Plan approval was not saved',
					error: PLAN_MODE_MESSAGES.persistenceFailed
				})
				return PLAN_MODE_MESSAGES.persistenceFailed
			}
			// Hand the posture back only to the round this approval belongs to. The plan mode the
			// user is in after re-entering is a new round they have approved nothing in, and
			// ending it here would drop them out of a read-only posture they just chose. Also a
			// no-op when they simply left it and stayed out.
			if (this.#host.active && epoch === this.#epoch) this.#host.restore()
			return PLAN_MODE_MESSAGES.approvedWithDoc
		}
	}

	enterTool: Tool<any> = {
		def: createToolDef(enterPlanModeArgs, ENTER_PLAN_MODE_TOOL, ENTER_PLAN_MODE_TOOL_DESCRIPTION),
		planModeSafe: true,
		requiresConfirmation: true,
		confirmationMessage: (args) => planReasonOf(args) ?? PLAN_MODE_MESSAGES.enterPrompt,
		cancellationMessage: PLAN_MODE_MESSAGES.enterDeclined,
		showDetails: true,
		fn: async () => {
			this.#host.enter()
			return PLAN_MODE_MESSAGES.entered
		}
	}

	// A round spans the whole posture, so re-proposing revises the same document.
	#ensurePlanDoc = (p: { args: any; toolCallbacks: ToolCallbacks; toolId: string }) => {
		if (this.#save?.toolId !== p.toolId) {
			this.#save = { toolId: p.toolId, doc: this.#savePlanDoc(p) }
		}
		return this.#save.doc
	}

	#savePlanDoc = async (p: {
		args: any
		toolCallbacks: ToolCallbacks
		toolId: string
	}): Promise<PlanSaveOutcome> => {
		const host = this.#host
		// Read once, before any await: every write below is about the session that proposed the
		// plan, not whichever one the getter would answer with by the time they land.
		const sessionId = host.sessionId
		const chatId = host.chatId
		const unsaved = { error: PLAN_MODE_MESSAGES.persistenceFailed }
		if (!host.isSessionChat || !sessionId) return unsaved
		const summary = planSummaryOf(p.args)
		if (!summary) return unsaved
		try {
			// No approval field on the revision: the write bumps the version and leaves
			// `approvedVersion` where it was, which is exactly what makes the new text read as
			// an undecided proposal. Every version but the first carries a note, so the picker
			// never shows an unlabelled row between two labelled ones — and a plan revised
			// across several rounds reads as a sequence of decisions rather than a stack of
			// dates.
			const plan = await this.#writePlanDoc(
				sessionId,
				{
					name: derivePlanTitle(summary),
					content: summary,
					note: normalizeChangeNote(planChangeNoteOf(p.args)) ?? PLAN_MODE_MESSAGES.revisionNote
				},
				chatId
			)
			if (!plan) return unsaved
			const version = currentVersion(plan)
			// The write stands — it is filed under the session that proposed it either way, and
			// the approval still has to be able to stamp it. Only what the user would *see* is
			// held back: a session swapped in while this was in flight must not have another
			// session's plan appear in its preview, or a card linking one it cannot show.
			if (sessionId === host.sessionId) {
				// 'latest', not the version just written: this plan is being put up for approval,
				// so it has to be readable — and pinning it would strand the reader there when
				// the next round revises the document.
				host.openArtifact(plan.id, plan.name, 'latest')
				p.toolCallbacks.setToolStatus(p.toolId, { planArtifactId: plan.id, planVersion: version })
			}
			return { plan: { id: plan.id, name: plan.name, version } }
		} catch (e) {
			console.error('Failed to persist plan artifact', e)
			return e instanceof PlanSlotTakenError ? { error: PLAN_MODE_MESSAGES.planConflict } : unsaved
		}
	}

	/**
	 * Put `revision` into the session's one plan document: revise the one that is there, and
	 * create only when there is none — or when the user deleted the one there was.
	 *
	 * A create can still lose the slot to another tab between lookup and write. That conflict
	 * must be returned to the model so it can reread before merging into the winner.
	 */
	#writePlanDoc = async (
		sessionId: string,
		revision: { name: string; content: string; note: string },
		chatId: string | undefined
	): Promise<PersistedArtifact | undefined> => {
		const artifacts = this.#host.artifacts
		// Looked up rather than remembered: a reload or a reopened session has no id in memory
		// while the plan is still on disk, and without this the amend writes a second plan
		// beside the one the user is reading.
		const existing = await artifacts.findPlanForSession(sessionId)
		const updated = existing ? await artifacts.update(existing.id, revision) : undefined
		if (updated) return updated
		return await artifacts.create(sessionId, {
			name: revision.name,
			content: revision.content,
			kind: 'md',
			role: 'plan',
			chatId
		})
	}

	// Approval separates a plan from a proposal, and the artifact list is read long after the
	// card scrolled away, so it lands on the document rather than being inferred from the
	// transcript. Unguarded: the user approved this document whichever conversation is
	// current when the write lands.
	#markApproved = async (id: string, version: number): Promise<boolean> => {
		try {
			return (await this.#host.artifacts.update(id, { approvedVersion: version })) !== undefined
		} catch (e) {
			console.error('Failed to mark plan artifact approved', e)
			return false
		}
	}
}
