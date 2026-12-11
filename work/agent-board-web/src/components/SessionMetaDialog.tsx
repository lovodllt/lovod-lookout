import { useState, type FormEvent } from "react";
import { PencilLine, Tags } from "lucide-react";
import type { SessionMeta, Task } from "../types";
import { MAX_ALIAS_LENGTH, MAX_TAGS, normalizeTag, normalizeTags, parseTags } from "../logic/meta";
import { Modal } from "./Modal";
import { TagChip } from "./ui";

export type MetaEditMode = "rename" | "tags";

export function SessionMetaDialog({ task, meta, mode, allTags, synced, saving, error, onSave, onClose }: {
  task: Task; meta: SessionMeta; mode: MetaEditMode; allTags: string[]; synced: boolean; saving: boolean; error: string;
  onSave: (patch: Partial<SessionMeta>) => void; onClose: () => void;
}) {
  const [alias, setAlias] = useState(meta.alias ?? "");
  const [tags, setTags] = useState(meta.tags ?? []);
  const [input, setInput] = useState("");
  const suggestions = allTags.filter(tag => !tags.some(item => item.toLowerCase() === tag.toLowerCase())
    && (!input || tag.toLowerCase().includes(normalizeTag(input).toLowerCase()))).slice(0, 10);

  function addTag(raw: string) {
    setTags(current => normalizeTags([...current, ...parseTags(raw)]));
    setInput("");
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (mode === "rename") onSave({ alias: alias.trim() });
    else onSave({ tags: normalizeTags(input.trim() ? [...tags, ...parseTags(input)] : tags) });
  }

  const syncNote = synced ? "仅修改看板显示，使用同一同步主机的新版客户端可见。" : "演示改动仅保存在当前浏览器。";
  return (
    <Modal title={mode === "rename" ? "重命名会话" : "编辑标签"} icon={mode === "rename" ? <PencilLine size={15} /> : <Tags size={15} />} onClose={onClose}>
      <form className="api-form" onSubmit={submit}>
        {mode === "rename" ? (
          <>
            <label className="api-field">显示名称
              <input autoFocus value={alias} maxLength={MAX_ALIAS_LENGTH} placeholder={task.title} onChange={event => setAlias(event.target.value)} />
            </label>
            <p className="api-note">原始标题：{task.title}。留空即恢复原始标题。</p>
          </>
        ) : (
          <>
            <div className="tag-editor">
              {tags.map(tag => <TagChip key={tag} tag={tag} onRemove={() => setTags(current => current.filter(item => item !== tag))} />)}
              <input autoFocus value={input} placeholder={tags.length >= MAX_TAGS ? "标签已达上限" : "回车添加，多个标签用空格分开"}
                disabled={tags.length >= MAX_TAGS} aria-label="新标签"
                onChange={event => setInput(event.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if ((event.key === "Enter" || event.key === "," || event.key === "，") && input.trim()) { event.preventDefault(); addTag(input); }
                  else if (event.key === "Backspace" && !input && tags.length) setTags(current => current.slice(0, -1));
                }} />
            </div>
            {suggestions.length > 0 && <div className="tag-suggestions">
              <span>常用</span>
              {suggestions.map(tag => <TagChip key={tag} tag={tag} onClick={() => addTag(tag)} />)}
            </div>}
            <p className="api-note">最多 {MAX_TAGS} 个标签。在搜索框输入 <code>#标签</code> 可快速筛选。</p>
          </>
        )}
        <p className="api-note meta-sync-note">{syncNote}</p>
        {error && <p role="alert" className="api-result">{error}</p>}
        <div className="api-actions">
          <button type="button" onClick={onClose}>取消</button>
          <button type="submit" disabled={saving} className="api-primary">{saving ? "保存中…" : "保存"}</button>
        </div>
      </form>
    </Modal>
  );
}
