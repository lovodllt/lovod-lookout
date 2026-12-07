import { useId, useRef, useState, type FormEvent } from "react";
import { ArrowUp, CircleHelp } from "lucide-react";
import { answerSessionQuestion } from "../api";
import type { CodexPrompt, CodexQuestionAnswer } from "../types";

export function SessionQuestion({ taskId, prompt, connected, onAnswered }: {
  taskId: string; prompt: CodexPrompt; connected: boolean; onAnswered: (promptId: string) => void;
}) {
  const namespace = useId();
  const [answers, setAnswers] = useState(() => new Map<string, CodexQuestionAnswer>());
  const [state, setState] = useState<"idle" | "sending" | "unconfirmed">("idle");
  const sending = useRef(false);
  const [error, setError] = useState("");
  const submission = state === "idle" && prompt.submission
    ? prompt.submission === "queued" ? "queued" : "unconfirmed" : state;
  const canSubmit = connected && (submission === "queued" || submission === "idle" && prompt.questions.every(question => {
    const value = answers.get(question.id);
    return value?.option !== undefined || !!value?.text?.trim();
  }));
  const sendLabel = submission === "sending" ? "发送中"
    : submission === "queued" ? "立即发送已排队的回答"
      : submission === "unconfirmed" ? "等待确认回答" : "发送回答";
  function setAnswer(id: string, value: CodexQuestionAnswer) {
    setAnswers(current => new Map(current).set(id, value));
    setError("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || sending.current) return;
    sending.current = true;
    setState("sending");
    setError("");
    try {
      const result = await answerSessionQuestion(taskId, prompt.id, Object.fromEntries(answers));
      if (result.confirmed) {
        onAnswered(prompt.id);
      } else if (result.queued) {
        setState("idle");
        setError(result.detail ?? "已保存的回答仍在队列中。");
      } else {
        setState("unconfirmed");
        setError(result.detail ?? "正在等待 Codex 确认回答。");
      }
    } catch (err) {
      setState("idle");
      setError(err instanceof Error ? err.message : "无法发送回答。");
    } finally { sending.current = false; }
  }

  return <form className="chat-question" onSubmit={submit} aria-label="GPT 等你回答">
    <div className="chat-question-heading"><CircleHelp size={15} /><strong>GPT 等你回答</strong></div>
    <div className="chat-question-fields">
      {prompt.questions.map((question, index) => {
        const name = `${namespace}-${index}`;
        const choice = answers.get(question.id);
        const freeText = !question.options.length || (question.other && choice?.text !== undefined);
        return <fieldset key={question.id} disabled={submission !== "idle"}>
          <legend>{question.header || question.text}</legend>
          {question.header && question.header !== question.text && <p>{question.text}</p>}
          {question.options.map((option, optionIndex) => <label className="chat-question-option" key={optionIndex}>
            <input type="radio" name={name} checked={choice?.option === optionIndex} onChange={() => setAnswer(question.id, { option: optionIndex })} />
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
          </label>)}
          {question.other && question.options.length > 0 && <label className="chat-question-option">
            <input type="radio" name={name} checked={choice?.text !== undefined} onChange={() => setAnswer(question.id, { text: "" })} />
            <span>其他</span>
          </label>}
          {freeText && <input className="chat-question-input" type={question.secret ? "password" : "text"}
            aria-label={`${question.header || question.text}的回答`} autoComplete="off" maxLength={2000}
            value={choice?.text ?? ""} onChange={event => setAnswer(question.id, { text: event.target.value })} placeholder="填写回答" />}
        </fieldset>;
      })}
    </div>
    <div className="chat-question-actions">
      {error && <p className="chat-error" role="alert">{error}</p>}
      {submission === "queued" && <p className="chat-hint" role="status">回答已排队，等待原会话处理。</p>}
      <button type="submit" className="chat-send" disabled={!canSubmit} aria-label={sendLabel}
        title={sendLabel} aria-busy={submission === "sending"}>
        <ArrowUp size={17} aria-hidden="true" />
      </button>
    </div>
  </form>;
}
