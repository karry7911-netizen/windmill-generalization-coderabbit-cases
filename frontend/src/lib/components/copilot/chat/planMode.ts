import { z } from 'zod'
import type { ChatCompletionSystemMessageParam } from 'openai/resources/chat/completions.mjs'
import { artifactOverflowBytes, MAX_ARTIFACT_BYTES } from './artifacts/artifactLimits'

const ESCALATE_AFTER_BLOCKS = 3

const PLAN_MODE_INSTRUCTIONS = `# Plan mode active

This is a read-only research posture. Use only inspection tools; writes, execution, and deployment stay blocked until approval.

- When the plan is complete, call \`exit_plan_mode\` with the full, self-contained markdown plan. It persists and opens the document for approval, so do not create a separate plan artifact or repeat it in chat.
- The summary replaces the whole document. For revisions, first find the session's \`role: "plan"\` artifact, read its current text, and merge the new work into the complete replacement.
- If \`approvedVersion\` is behind the current version, the current text is an unapproved draft. Revise that draft; read the numbered approved version only when recovering what the user accepted. Missing \`approvedVersion\` means nothing was approved.
- Do not call \`exit_plan_mode\` for questions or incomplete plans.`

const PLAN_MODE_ESCALATION = `\n\nSTOP retrying tools — they will stay blocked. Finalize your plan now and call \`exit_plan_mode\`.`

/** The tint every plan-mode surface shares. */
const PLAN_MODE_TINT = 'bg-teal-600/10 dark:bg-teal-500/10'

/** Plan mode's colour on every surface that signals it. Teal, not the house green: green is
 * the transcript's success colour a few rows above, so a mode signal in it would read as
 * "this worked" rather than "this is held". */
export const PLAN_MODE_TEXT_COLOR = 'text-teal-600 dark:text-teal-500'

/** The `plan` pill, in the artifact list and on the preview header. */
export const PLAN_MODE_BADGE_CLASS = `${PLAN_MODE_TINT} ${PLAN_MODE_TEXT_COLOR}`

/**
 * How a plan pill reads for a given version. Shared by the artifact list and the preview
 * header so the two cannot disagree about what counts as the plan: a proposal the user
 * never approved is worth keeping and reopening, but it is not the plan, and only the
 * approved one gets the teal.
 */
export function planBadge(approved: boolean): { label: string; class: string } {
	return approved
		? { label: 'plan', class: `font-medium ${PLAN_MODE_BADGE_CLASS}` }
		: { label: 'draft', class: 'font-normal bg-surface-secondary text-tertiary' }
}

/** The autonomy pill: the shared tint plus the border and hover a button needs. Plan mode is
 * the only posture that refuses work, so it is the only one colouring the whole trigger
 * rather than just its icon — the user has to be able to tell from the composer why an edit
 * request went nowhere. `!` beats the Button variant's own colours. */
export const PLAN_MODE_TRIGGER_CLASS = `${PLAN_MODE_TINT} !border-teal-600/40 hover:bg-teal-600/[0.15] !text-teal-600 dark:!border-teal-500/40 dark:hover:bg-teal-500/[0.15] dark:!text-teal-500`

export const enterPlanModeArgs = z.object({
	reason: z
		.string()
		.describe(
			'One concise sentence on what you want to research/plan and why, shown to the user when asking to enter plan mode.'
		)
})

export const exitPlanModeArgs = z.object({
	summary: z
		.string()
		.min(1)
		.describe(
			'The plan to execute, as concise well-structured markdown. Shown verbatim to the user for approval.'
		),
	change_note: z
		.string()
		.optional()
		.describe(
			'Only when revising a plan the user has already seen: what changed since the last proposal, as a short label they will read in the version picker — under 60 characters, no trailing period, starting with a verb ("Dropped the migration step", "Split phase 2 in two"). Omit on a first proposal.'
		)
})

/**
 * One argument, read on its own. Never through a parse of the whole call: `change_note` is
 * optional and cosmetic, so a model that sends it as `null` — the common shape for an
 * omitted optional — would fail the object parse and take the plan down with it, and the
 * user would be told there was no plan to approve.
 */
function stringArg(args: unknown, key: 'summary' | 'change_note' | 'reason'): string | undefined {
	const value = (args as Record<string, unknown> | null | undefined)?.[key]
	return typeof value === 'string' ? value : undefined
}

export const planSummaryOf = (args: unknown) => stringArg(args, 'summary')
export const planChangeNoteOf = (args: unknown) => stringArg(args, 'change_note')
export const planReasonOf = (args: unknown) => stringArg(args, 'reason')

export const ENTER_PLAN_MODE_TOOL_DESCRIPTION = `Call this before starting a non-trivial change to research first and get the user's sign-off on your approach. Prefer it when the task adds meaningful new functionality, has several valid approaches, requires an architectural decision, will touch more than a couple of files, or is unclear enough that you need to explore before you understand the scope. Do NOT use it for small, well-specified edits (a typo, one obvious bug, a single function with clear requirements) or pure questions. On approval you enter a read-only posture; investigate, then call \`exit_plan_mode\` with your plan.`

export const EXIT_PLAN_MODE_TOOL_DESCRIPTION = `Call once your plan is ready and you want to start executing it. Shows the plan to the user for approval; only on approval are mutating tools unblocked. Do not call it to ask a question — use it only to hand over a complete plan. Valid only while plan mode is active: once the plan is approved there is nothing left to approve, and a revision goes into the plan document with \`update_artifact\`.`

/** Plan mode's prose, in one place so the gate, the cards, the composer and the tool
 * results stay consistent. The user-facing and model-facing strings for one event are
 * deliberately distinct: the model needs the instruction, the user needs to know the
 * product refused and why. */
export const PLAN_MODE_MESSAGES = {
	blockedLabel: 'Blocked in plan mode',
	blockedResult:
		'Blocked: plan mode is active. Put this change in your plan; call exit_plan_mode when ready for approval.',
	composerHint: ' — read-only, it will propose a plan first',
	entered: 'Plan mode active.',
	approvedWithDoc: 'Plan approved and saved as a document. You may now execute it.',
	persistenceFailed:
		'Plan approval could not be saved. Plan mode remains active. Retry after artifact persistence is available.',
	planConflict:
		'Another tab created this session’s plan first. Plan mode remains active. Reread the current plan, merge your proposal, and propose it again.',
	enterPrompt:
		'Switch to plan mode? The assistant will research and draft a plan for your approval before changing anything.',
	exitPrompt: 'Ready to execute this plan?',
	enterDeclined:
		'The user declined plan mode. Continue with the task directly, requesting confirmation on changes as usual.',
	// A refused call renders as an ordinary tool row, so each of these pairs the row the user
	// reads with the steer the model needs — which is far too long to be that row.
	missingSummaryLabel: 'No plan to approve',
	missingSummary:
		'exit_plan_mode needs a non-empty `summary` holding the full plan — there is nothing to approve without it. Call it again with the plan as `summary`.',
	oversizedPlanLabel: 'Plan too large to save',
	// The one message here built around a number: how far over it is decides whether the
	// model trims a section or rewrites the plan, and it cannot measure bytes itself.
	oversizedPlan: (bytes: number) =>
		`The plan is too large to save (${bytes} bytes, limit ${MAX_ARTIFACT_BYTES}) and was not shown to the user. Cut it to the decisions and the steps — name the files you will touch instead of quoting them — and call exit_plan_mode again.`,
	// What the version picker shows for a revision the model did not label.
	revisionNote: 'Revised the plan',
	exitDeclined:
		'The user rejected this plan. Stop here and hand the turn back to them: do not execute it, do not re-propose it, ' +
		'and do not start another round of research. Reply in one or two sentences asking what is wrong, missing, or unwanted in it, ' +
		'and wait for their answer. Keep discussing until you understand the objection, then revise and propose again.'
} as const

/** The two plan tools' names. Exported because the autonomy picker resolves their pending
 * cards by name, far from the `createToolDef` calls that declare them — a rename that misses
 * one of those sites would go silently inert rather than failing. */
export const ENTER_PLAN_MODE_TOOL = 'enter_plan_mode'
export const EXIT_PLAN_MODE_TOOL = 'exit_plan_mode'

/** What each plan card says, keyed by the tool call it renders. `settled` / `declined` /
 * `pending` are the three states a card can be read in. `declined` is not only the reject
 * button: a Stop and switching posture out of plan mode both resolve a pending card, so it
 * must not name the button rather than the outcome. */
export const PLAN_CARD_COPY = {
	[ENTER_PLAN_MODE_TOOL]: {
		settled: 'Planning started',
		declined: 'Continuing without planning',
		pending: 'Start planning?',
		reject: 'Not now',
		confirm: 'Start planning'
	},
	[EXIT_PLAN_MODE_TOOL]: {
		settled: 'Plan approved',
		declined: 'Plan not approved',
		pending: 'Proposed plan',
		reject: 'Keep planning',
		confirm: 'Approve and implement'
	}
} as const

export type PlanCardTool = keyof typeof PLAN_CARD_COPY

export function isPlanCardTool(name: string | undefined): name is PlanCardTool {
	// hasOwn, not `in`: tool names come from the model, and `in` would accept
	// `toString` or `__proto__` and render an unknown call as a plan card.
	return name !== undefined && Object.hasOwn(PLAN_CARD_COPY, name)
}

/** The status fields a plan card reads. Structural rather than imported: shared.ts imports
 * this module, so the dependency cannot run the other way. */
type PlanCardStatus = {
	error?: string
	declinedByUser?: boolean
	needsConfirmation?: boolean
	isLoading?: boolean
	isQueued?: boolean
	isStreamingArguments?: boolean
}

/** How to read a plan call, or undefined when it must render as an ordinary tool error. The
 * card names a decision, so only an error the user caused may reach `declined`: keying off
 * the decision rather than off each error path means one added later reads as an error
 * instead of as a plan they turned down. */
export function planCardState(
	status: PlanCardStatus
): 'settled' | 'declined' | 'pending' | undefined {
	if (status.error) return status.declinedByUser ? 'declined' : undefined
	// isQueued matters: a card waiting its turn has no error and no confirmation pending
	// yet, so without it a queued call reads as already resolved.
	return status.needsConfirmation ||
		status.isLoading ||
		status.isQueued ||
		status.isStreamingArguments
		? 'pending'
		: 'settled'
}

/** The model-facing refusal for an `exit_plan_mode` with no usable plan, or undefined
 * when the call is fine. Plan mode is a safety posture, so an unusable call must be
 * refused before a card offers to approve it — not swallowed into a blank approval. */
export function exitPlanModeRejection(
	args: unknown
): { label: string; result: string } | undefined {
	const summary = planSummaryOf(args)
	if (!summary?.trim()) {
		return {
			label: PLAN_MODE_MESSAGES.missingSummaryLabel,
			result: PLAN_MODE_MESSAGES.missingSummary
		}
	}
	// The plan reaches the store through the save path rather than through create_artifact,
	// so the cap the artifact tools enforce has to be applied here or not at all. Refusing
	// at this hook is what keeps an unsaveable plan from being approved: the card would
	// otherwise offer a plan the document never received.
	const bytes = artifactOverflowBytes(summary)
	if (bytes !== undefined) {
		return {
			label: PLAN_MODE_MESSAGES.oversizedPlanLabel,
			result: PLAN_MODE_MESSAGES.oversizedPlan(bytes)
		}
	}
	return undefined
}

export function derivePlanTitle(summary: string): string {
	// Unfenced, a `# comment` inside a snippet would win over the plan's real heading.
	const heading = summary
		.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, '')
		.match(/^#{1,3}[ \t]+(.+)$/m)?.[1]
		?.trim()
	return heading || 'Implementation plan'
}

export function appendPlanModeInstructions(
	base: ChatCompletionSystemMessageParam,
	blocksThisTurn: number
): ChatCompletionSystemMessageParam {
	if (typeof base.content !== 'string') return base
	const block =
		blocksThisTurn >= ESCALATE_AFTER_BLOCKS
			? PLAN_MODE_INSTRUCTIONS + PLAN_MODE_ESCALATION
			: PLAN_MODE_INSTRUCTIONS
	return { ...base, content: `${base.content}\n\n${block}` }
}
