/** Successful handoff is terminal for automatic work in the source Session. */
import { handoffOf } from './store.js';
import { isTopLevelAgent } from './text.js';
import { PLUGIN_EVENTS } from './emit.js';
import { isReliabilityMessage } from './util.js';
function validTarget(value, source) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && value !== source;
}
/** Remove only namespaced messages this plugin owns. Claimed inputs are fenced below. */
function removePending(agent, shared) {
    const inbox = agent.inbox;
    if (inbox === undefined)
        return;
    for (const message of [...inbox.nextStep, ...inbox.nextTurn]) {
        if (!isReliabilityMessage(message))
            continue;
        try {
            inbox.remove(message.id);
        }
        catch (error) {
            shared.ctx.logger?.warn?.(`[dsh-task-reliability] 撤回交接源自有消息失败（sessionId=${agent.id}）：${String(error)}`);
        }
    }
}
/** Synchronous fence: tools/result observers are not awaited by the host. */
function acceptHandoff(agent, target, shared) {
    if (!isTopLevelAgent(agent))
        return;
    if (handoffOf(shared.store, agent.id) !== undefined)
        return;
    const at = Date.now();
    shared.store.handoffs = { ...shared.store.handoffs, [agent.id]: { newSessionId: target, at } };
    for (const task of shared.store.tasks) {
        if (task.sessionId !== agent.id || (task.status !== 'active' && task.status !== 'checking'))
            continue;
        task.status = 'paused';
        task.updatedAt = at;
    }
    shared.retryBuckets.delete(agent.id);
    shared.repeatStates.delete(agent.id);
    shared.rescueStates.delete(agent.id);
    shared.errorMarks.delete(agent.id);
    removePending(agent, shared);
    shared.save();
    try {
        shared.ctx.get('goals')?.disarm?.(agent);
    }
    catch (error) {
        shared.ctx.logger?.warn?.(`[dsh-task-reliability] 交接后撤销 Goal 自动继续权限失败（sessionId=${agent.id}）：${String(error)}`);
    }
    shared.ctx.logger?.info?.(`[dsh-task-reliability] 交接成功，源会话自动继续已停止（sessionId=${agent.id}，目标=${target}）`);
    shared.emit(PLUGIN_EVENTS.INTERVENTION, { sessionId: agent.id, action: 'handoff-stop', reason: 'handoff-success', newSessionId: target });
}
export function registerHandoffListeners(ctx, shared) {
    // A pending message may already be claimed or a downstream hook may await.
    // Recheck AFTER delegation; preserve genuine user input in mixed proposals.
    ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
        const decision = await next();
        if (decision.kind !== 'enter' || handoffOf(shared.store, agent.id) === undefined)
            return decision;
        const retained = decision.messages.filter((message) => !isReliabilityMessage(message));
        // Do not spend a model call for the driver's context snapshot alone, but
        // preserve real user input newly contributed by a downstream hook.
        if (messages.length > 0 && messages.every(isReliabilityMessage)
            && retained.every((message) => message.source?.kind === 'runtime-context')) {
            return { ...decision, messages: [] };
        }
        return { ...decision, messages: retained };
    });
    // Covers both native calls and the actual nested dispatch inside run_code.
    // Never treat outer run_code success, concludesTurn or displayed prose as a receipt.
    ctx.on('tools/result', (exec, result) => {
        if (exec?.name !== 'session_handoff' || result?.isError !== false || exec.agent === undefined)
            return;
        const value = result.value;
        if (value?.status !== 'created' && value?.status !== 'reused')
            return;
        if (validTarget(value.newSessionId, exec.agent.id))
            acceptHandoff(exec.agent, value.newSessionId, shared);
    });
    // /handoff bypasses tools entirely. Match only the exact command completion
    // with its own observed start, never historical events or arbitrary tool text.
    const commands = new WeakMap();
    ctx.on('session/event', (session, event) => {
        const data = event?.data;
        if (event?.type === 'command/run' && data?.name === 'handoff' && typeof data.commandId === 'string') {
            const pending = commands.get(session) ?? new Set();
            pending.add(data.commandId);
            commands.set(session, pending);
            return;
        }
        if (event?.type !== 'command/done' || !commands.get(session)?.delete(data?.commandId))
            return;
        if (data.kind !== 'success' || typeof data.text !== 'string' || session.id === undefined)
            return;
        const target = /^Handoff (?:complete\. A fresh Session is running\.|already completed for this Session\.)\r?\n- New Session: ([A-Za-z0-9_-]+)(?:\r?\n|$)/.exec(data.text)?.[1];
        const agent = ctx.get('agents')?.get(session.id);
        if (agent?.session === session && validTarget(target, agent.id))
            acceptHandoff(agent, target, shared);
    });
    // Source Goals must not be silently rearmed on a session-start edge.
    ctx.on('agent/created', ({ agent }) => {
        if (handoffOf(shared.store, agent.id) === undefined)
            return;
        removePending(agent, shared);
        try {
            ctx.get('goals')?.disarm?.(agent);
        }
        catch (error) {
            ctx.logger?.warn?.(`[dsh-task-reliability] 已交接会话 Goal 撤权失败：${String(error)}`);
        }
    });
}
