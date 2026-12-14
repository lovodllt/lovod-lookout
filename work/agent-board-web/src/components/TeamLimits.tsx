import { MessageSquareText, Play } from "lucide-react";
import type { TeamPolicy, TeamScope } from "../../../agent-board-preview/teamTypes";

export const defaultPolicy: TeamPolicy = {
  mode: "execute", maxRounds: 3, interventions: 3, quietMinutes: 15, progress: false,
};

export function TeamMode({ policy, setPolicy }: { policy: TeamPolicy; setPolicy: (value: TeamPolicy) => void }) {
  return <div className="team-mode">
    <div className="team-switch" role="group" aria-label="协作模式">
      <button type="button" aria-pressed={policy.mode === "execute"} onClick={() => setPolicy({...policy, mode:"execute"})}>
        <Play size={15} />执行</button>
      <button type="button" aria-pressed={policy.mode === "discuss"} onClick={() => setPolicy({...policy, mode:"discuss"})}>
        <MessageSquareText size={15} />讨论</button>
    </div>
    <span className="api-note">{policy.mode === "discuss"
      ? "成员独立提出观点，可按原权限验证。领导者每轮决定追问哪些成员，或提前总结。"
      : "成员按分工执行。由看板核对回执，领导者在收到事件或全部交付后参与。"}</span>
  </div>;
}

export function TeamLimits({ rounds, setRounds, budget, setBudget, policy, setPolicy }: {
  rounds: number; setRounds: (n: number) => void; budget: string; setBudget: (n: string) => void;
  policy?: TeamPolicy; setPolicy?: (value: TeamPolicy) => void;
}) {
  return <>
    <div className="team-limits">
      {policy && setPolicy && <>
        {!policy.unlimited && policy.mode === "discuss" && <label className="api-field">讨论轮数上限
          <select value={policy.maxRounds} onChange={e => setPolicy({...policy, maxRounds:Number(e.target.value)})}>
            {Array.from({ length:8 }, (_,i) => <option key={i} value={i+1}>{i+1} 轮</option>)}
          </select>
        </label>}
        {!policy.unlimited && <label className="api-field">领导者事件介入
          <select value={policy.interventions} onChange={e => setPolicy({...policy, interventions:Number(e.target.value)})}>
            {Array.from({ length:9 }, (_,i) => <option key={i} value={i}>{i ? "最多 "+i+" 次" : "关闭"}</option>)}
          </select>
        </label>}
        <label className="api-field">无进展提醒
          <select disabled={!policy.unlimited && !policy.interventions} value={policy.quietMinutes} onChange={e => setPolicy({...policy, quietMinutes:Number(e.target.value)})}>
            {[0,5,15,30,60].map(n => <option key={n} value={n}>{n ? n+" 分钟" : "关闭"}</option>)}
          </select>
        </label>
      </>}
      {!policy?.unlimited && <label className="api-field">成员定向咨询<select value={rounds} onChange={e => setRounds(Number(e.target.value))}>
        <option value="0">关闭</option><option value="1">最多 1 次</option><option value="2">最多 2 次</option>
      </select></label>}
      <label className="api-field">Token 预算<input type="number" min={0} max={10000000} step={1} placeholder="留空或 0 为不限"
        value={budget} onChange={e => setBudget(e.target.value)} /></label>
    </div>
    {policy && setPolicy && (policy.unlimited || !!policy.interventions) && <>
      <label className="team-progress-option"><input type="checkbox" checked={policy.progress}
        onChange={e => setPolicy({...policy, progress:e.target.checked})}/>允许成员提交阶段成果，请领导者指导</label>
      {policy.unlimited ? <span className="api-note">项目保存在托管端的共享目录。参与成员互见会话 ID 和职责，可查阅资料、发布文件、相互提问和请示领导者。讨论和咨询不限次数，随时可暂停。</span> : <span className="api-note">成员主动报告的请示、分歧、遇阻，以及看板检测到的异常和无进展，共用项目介入次数。领导者可答复或指定已获批准的成员补充验证。每项无进展只提醒一次。</span>}
    </>}
    {Number(budget)>0 && <span className="api-note">预算按已完成回合核对，达到上限或用量缺失时会暂停新投递。</span>}
  </>;
}

export function hosting(scope: TeamScope, shared: boolean) {
  return scope === "desktop" || !shared ? "本机托管" : "同步主机托管";
}
