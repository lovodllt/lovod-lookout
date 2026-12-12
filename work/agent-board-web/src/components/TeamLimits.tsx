import type { TeamScope } from "../../../agent-board-preview/teamTypes";

export function TeamLimits({ rounds, setRounds, budget, setBudget }: {
  rounds: number; setRounds: (n: number) => void; budget: string; setBudget: (n: string) => void;
}) {
  return <>
    <div className="team-limits">
      <label className="api-field">成员定向咨询<select value={rounds} onChange={e => setRounds(Number(e.target.value))}>
        <option value="0">关闭</option><option value="1">最多 1 次</option><option value="2">最多 2 次</option>
      </select></label>
      <label className="api-field">Token 预算<input type="number" min={0} max={10000000} step={1} placeholder="留空或 0 为不限"
        value={budget} onChange={e => setBudget(e.target.value)} /></label>
    </div>
    <span className="api-note">每次咨询最多增加两条消息。预算按已完成的回合核对，达到上限或用量缺失会暂停新投递，已发出任务仍可能超额。</span>
  </>;
}

export function hosting(scope: TeamScope, shared: boolean) {
  return scope === "desktop" || !shared ? "本机托管" : "同步主机托管";
}
