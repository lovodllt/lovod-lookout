import { randomUUID } from 'node:crypto';
import type { CodexEvent, RpcId } from './codexRpc.ts';
import { SyncError } from './syncProtocol.ts';

type Pending = {
  id: string; command: string; cwd: string; turnId: string; requestedAt: number; summary: string;
  environment?: string; busy?: boolean; resolved?: () => void;
};

// Only a live callback on this exact connection is actionable. Never turn a log line into permission.
export function commandApprovals(threadId: string) {
  const pending = new Map<RpcId, Pending>();
  return {
    observe(event: CodexEvent) {
      const p = event.params;
      if (p?.threadId !== threadId) return;
      if (event.method === 'serverRequest/resolved') {
        pending.get(p.requestId)?.resolved?.();
        pending.delete(p.requestId);
        return;
      }
      if (event.method !== 'item/commandExecution/requestApproval' || event.id == null || pending.has(event.id)
        || (p.kind != null && p.kind !== 'command') || p.networkApprovalContext
        || typeof p.command !== 'string' || !p.command.trim() || p.command.length > 8000
        || typeof p.cwd !== 'string' || !p.cwd || typeof p.turnId !== 'string' || !p.turnId) return;
      pending.set(event.id, {
        id: randomUUID(), turnId: p.turnId, command: p.command, cwd: p.cwd, requestedAt: Date.now(),
        environment: typeof p.environmentId === 'string' ? p.environmentId : undefined,
        summary: typeof p.reason === 'string' && p.reason.trim() ? p.reason : '请求执行命令',
      });
    },
    list() {
      return [...pending.values()].map(({ id, command, cwd, summary, requestedAt, environment, busy }) => ({
        id, command, cwd, summary, requestedAt, environment, kind: 'command' as const, canDecide: !busy,
      }));
    },
    async decide(id: unknown, decision: unknown, currentTurn: () => Promise<string | undefined>,
      answer: (wireId: RpcId, data: { decision: 'accept' | 'decline' }) => Promise<void>) {
      if (decision !== 'approve' && decision !== 'reject') throw new SyncError(400, '仅支持单次批准或拒绝。');
      const match = [...pending].find(([, p]) => p.id === id);
      if (!match || match[1].busy) throw new SyncError(409, '审批已提交、失效或连接已变化。');
      const [wireId, item] = match;
      item.busy = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let submitted = false;
      try {
        const turn = await currentTurn();
        if (turn !== item.turnId || pending.get(wireId) !== item) throw new SyncError(409, '原会话已变化，请重新检查审批。');
        const confirmed = new Promise<boolean>(done => {
          item.resolved = () => done(true);
          timer = setTimeout(() => done(false), 3200);
        });
        submitted = true;
        await answer(wireId, { decision: decision === 'approve' ? 'accept' : 'decline' });
        return { state: await confirmed ? 'resolved' : 'unconfirmed' };
      } catch (error) {
        if (submitted) return { state: 'unconfirmed' };
        item.busy = false;
        if (error instanceof SyncError) throw error;
        throw new SyncError(503, '暂时无法核对原会话。');
      } finally { clearTimeout(timer); item.resolved = undefined; }
    },
  };
}
