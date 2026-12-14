import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toDateTimeLocalValue } from '../../shared/format';
import type { RepeatRule, Todo, TodoKind } from '../../shared/types';
import { NO_REPEAT, TODO_KINDS, TODO_KIND_LABELS } from '../../shared/types';
import { resolveDeadlineDraft } from '../lib/deadline-draft';
import {
  defaultExpanded,
  sectionSummaries,
  type EditorSectionKey,
  type EditorSectionState,
} from '../lib/editor-sections';
import { CollapsibleSection } from './CollapsibleSection';
import { FloatingBack } from './FloatingBack';
import { RepeatPicker } from './RepeatPicker';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const TITLE_MAX_LENGTH = 100;
const CONTENT_MAX_LENGTH = 2000;

export interface TodoEditorProps {
  /** 编辑既有待办时传入；新建时为 null */
  todo: Todo | null;
  onCancel: () => void;
  onSubmit: (input: {
    kind: TodoKind;
    title: string;
    content: string;
    deadline: number | null;
    advanceReminder: boolean;
    repeat: RepeatRule;
  }) => Promise<void>;
  /** 标记完成（仅编辑未完成待办时可用） */
  onDone?: (todo: Todo) => Promise<void>;
  /** 删除（仅编辑时可用） */
  onDelete?: (todo: Todo) => Promise<void>;
  /** 表单是否有未保存改动（返回键要用它决定是否弹确认） */
  onDirtyChange?: (dirty: boolean) => void;
}

/** 默认截止时间：1 小时后，取整到 5 分钟 */
function defaultDeadline(): number {
  const base = Date.now() + HOUR_MS;
  return Math.ceil(base / (5 * MINUTE_MS)) * 5 * MINUTE_MS;
}

/** 今晚 20:00（已过则顺延到明天 20:00） */
function tonightAt20(): number {
  const date = new Date();
  date.setHours(20, 0, 0, 0);
  if (date.getTime() <= Date.now()) {
    date.setDate(date.getDate() + 1);
  }
  return date.getTime();
}

/** 明天 9:00 */
function tomorrowAt9(): number {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

/** 倒数日默认日期：30 天后 00:00（比「1 小时后」更像一个日子） */
function defaultCountdownDate(): string {
  const date = new Date();
  date.setDate(date.getDate() + 30);
  date.setHours(0, 0, 0, 0);
  return toDateTimeLocalValue(date.getTime());
}

/** 切换形式时需要同步重置的表单片段 */
interface KindDefaults {
  hasDeadline: boolean;
  deadlineInput: string;
  repeat: RepeatRule;
  advanceReminder: boolean;
}

/**
 * 按目标形式给出一组合理默认值。
 *
 * 关键不是「多一个下拉框」，而是让表单真的变成另一种东西：
 * 备忘没有时间、倒数日默认按年且只到点、习惯打卡默认每天且只到点。
 *
 * @param kind 目标形式
 * @param deadlineInput 当前截止时间文本（尽量保留用户已经选过的日期）
 * @param repeat 当前重复规则（尽量保留用户已经选过的周期）
 */
function defaultsForKind(kind: TodoKind, deadlineInput: string, repeat: RepeatRule): KindDefaults {
  switch (kind) {
    case 'memo':
      return { hasDeadline: false, deadlineInput, repeat: NO_REPEAT, advanceReminder: true };
    case 'countdown':
      return {
        hasDeadline: true,
        deadlineInput: defaultCountdownDate(),
        repeat: { kind: 'yearly' },
        advanceReminder: false,
      };
    case 'habit':
      return {
        hasDeadline: true,
        deadlineInput,
        repeat: repeat.kind === 'weekly' ? repeat : { kind: 'daily' },
        advanceReminder: false,
      };
    default:
      return {
        hasDeadline: true,
        deadlineInput,
        repeat: repeat.kind === 'yearly' ? NO_REPEAT : repeat,
        advanceReminder: true,
      };
  }
}

/**
 * 新建 / 编辑待办（全屏页）。
 *
 * **详情页已被删除，这里是唯一的查看+编辑入口**，所以除了字段编辑还要承担
 * 「标记完成」「删除」两个危险操作（都放在底部操作栏上方的次要操作区，
 * 且都要二次确认 —— 它们在视觉上不是主按钮，但在数据上是不可逆的）。
 *
 * 三条「不打扰用户」的细节：
 * 1. **编辑时不动时间就不改时间**：`datetime-local` 只能精确到分钟，
 *    而待办可能带着秒（例如 23:45:37）。如果用户只是进来看看内容就保存，
 *    直接把输入框的值写回去会把 37 秒抹掉 —— 用 `initialDeadlineInput` 记住
 *    进页面时输入框的原始文本，只有真的变了才算「动过」。
 * 2. **逾期待办只改标题必须能保存**：判定在 `resolveDeadlineDraft` 里，
 *    没动过时间就沿用原始时间戳，不做「必须晚于现在」校验。
 * 3. **不设时间时把无意义的开关藏起来**：没有截止时间就没有重复与提前档位。
 */
export function TodoEditor({
  todo,
  onCancel,
  onSubmit,
  onDone,
  onDelete,
  onDirtyChange,
}: TodoEditorProps): JSX.Element {
  const [kind, setKind] = useState<TodoKind>(todo?.kind ?? 'todo');
  const [title, setTitle] = useState<string>(todo?.title ?? '');
  const [content, setContent] = useState<string>(todo?.content ?? '');
  const [hasDeadline, setHasDeadline] = useState<boolean>(todo === null || todo.deadline !== null);
  const [deadlineValue, setDeadlineValue] = useState<string>(() =>
    toDateTimeLocalValue(todo?.deadline ?? defaultDeadline()),
  );
  const [advanceReminder, setAdvanceReminder] = useState<boolean>(todo?.advanceReminder ?? true);
  const [repeat, setRepeat] = useState<RepeatRule>(todo?.repeat ?? NO_REPEAT);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [secondaryBusy, setSecondaryBusy] = useState<boolean>(false);

  /** 原始截止时间（含秒）；编辑老待办时用它兜住「没动过就原样保存」 */
  const originalDeadline = useRef<number | null>(todo?.deadline ?? null);
  /**
   * 进页面时输入框里的原始文本。
   *
   * 用「文本是否变过」判断「用户动没动过时间」，而不是用 `onChange` 打标记：
   * 用户改了又改回原来那一分钟，应该算「没动过」（此时按原值保存，秒不会丢）。
   */
  const initialDeadlineInput = useRef<string>(deadlineValue);

  /**
   * 三个折叠区块的展开状态（受控，状态留在这一层）。
   *
   * 默认策略：**编辑已有待办时三块全收**（用户进来多半只是改标题或内容，
   * 不想先滚过一堆控件）；**新建时展开「截止时间」**，否则用户不知道系统
   * 已经默认给了「1 小时后」，会误以为没设时间。
   */
  const [expanded, setExpanded] = useState<EditorSectionState>(() => defaultExpanded(todo === null));

  /**
   * 切换某一块的展开状态。
   *
   * @param key 区块名
   */
  const toggleSection = useCallback((key: EditorSectionKey): void => {
    setExpanded((previous) => ({ ...previous, [key]: !previous[key] }));
  }, []);

  /**
   * 切换记录形式：不是只改一个标签，而是把时间/重复/提前提醒一起切到该形式的合理默认。
   * 用户已经选过的日期与周期尽量保留，避免来回切两次就全丢。
   */
  const handleKindChange = useCallback(
    (next: TodoKind): void => {
      if (next === kind) {
        return;
      }
      const defaults = defaultsForKind(next, deadlineValue, repeat);
      setKind(next);
      setHasDeadline(defaults.hasDeadline);
      setDeadlineValue(defaults.deadlineInput);
      setRepeat(defaults.repeat);
      setAdvanceReminder(defaults.advanceReminder);
      setExpanded({ deadline: next !== 'memo', repeat: false, advance: false });
      setError(null);
    },
    [kind, deadlineValue, repeat],
  );

  // 切换到另一条待办编辑时同步表单
  //
  // 依赖刻意是 `todo?.id` 而不是 `todo` 对象本身：`App` 每次回到前台都会重新 `load()`
  // 生成一批新对象，对象身份变了但「还是同一条待办」。如果按对象身份重置，
  // 用户在一次切后台回来之后，正在编辑、还没保存的内容会被**静默清空**。
  useEffect(() => {
    const nextKind = todo?.kind ?? 'todo';
    const originalDeadlineValue = todo !== null && todo.deadline !== null ? todo.deadline : null;
    const nextInput =
      originalDeadlineValue !== null
        ? toDateTimeLocalValue(originalDeadlineValue)
        : nextKind === 'countdown'
          ? defaultCountdownDate()
          : toDateTimeLocalValue(defaultDeadline());
    setKind(nextKind);
    setTitle(todo?.title ?? '');
    setContent(todo?.content ?? '');
    setHasDeadline(todo === null || todo.deadline !== null);
    setDeadlineValue(nextInput);
    setAdvanceReminder(todo?.advanceReminder ?? true);
    setRepeat(todo?.repeat ?? NO_REPEAT);
    setError(null);
    setExpanded(defaultExpanded(todo === null));
    originalDeadline.current = todo?.deadline ?? null;
    initialDeadlineInput.current = nextInput;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上面的注释：只认 id
  }, [todo?.id]);

  /** 用户是否动过时间输入框（含快捷按钮） */
  const deadlineTouched = deadlineValue !== initialDeadlineInput.current;

  /** 表单是否有未保存改动（新建时为空表单 = 没改动，返回可以直接走） */
  const dirty = useMemo<boolean>(() => {
    const baseRepeat = todo?.repeat ?? NO_REPEAT;
    return (
      kind !== (todo?.kind ?? 'todo') ||
      title !== (todo?.title ?? '') ||
      content !== (todo?.content ?? '') ||
      hasDeadline !== (todo === null || todo.deadline !== null) ||
      (hasDeadline && deadlineTouched) ||
      advanceReminder !== (todo?.advanceReminder ?? true) ||
      JSON.stringify(repeat) !== JSON.stringify(baseRepeat)
    );
  }, [kind, title, content, hasDeadline, deadlineTouched, advanceReminder, repeat, todo]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const changeDeadline = useCallback((value: string): void => {
    setDeadlineValue(value);
  }, []);

  const handleSubmit = async (): Promise<void> => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setError('请填写标题');
      return;
    }
    if (trimmedTitle.length > TITLE_MAX_LENGTH) {
      setError(`标题不能超过 ${TITLE_MAX_LENGTH} 字`);
      return;
    }
    if (content.trim().length > CONTENT_MAX_LENGTH) {
      setError(`内容不能超过 ${CONTENT_MAX_LENGTH} 字`);
      return;
    }
    if (kind === 'countdown' && !hasDeadline) {
      setError('倒数日需要选择日期');
      return;
    }
    if (kind === 'habit') {
      if (!hasDeadline) {
        setError('习惯打卡需要设置时间');
        return;
      }
      if (repeat.kind === 'none') {
        setError('习惯打卡需要选择周期');
        return;
      }
    }

    // 逾期待办只改标题时必须能保存：没动过时间就沿用原始时间戳，不做「晚于现在」校验
    const draft = resolveDeadlineDraft({
      isNew: todo === null,
      hasDeadline,
      dirty: deadlineTouched,
      originalDeadline: originalDeadline.current,
      inputValue: deadlineValue,
      now: Date.now(),
    });
    if (!draft.ok) {
      setError(draft.reason === 'past' ? '截止时间必须晚于现在' : '请选择截止时间');
      return;
    }
    if (hasDeadline && repeat.kind === 'weekly' && repeat.weekdays.length === 0) {
      setError('每周重复至少要选一天');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        kind,
        title: trimmedTitle,
        content: content.trim(),
        deadline: kind === 'memo' ? null : draft.deadline,
        // 倒数日与习惯打卡只在到点响一次；普通待办沿用原来的提前档位开关
        advanceReminder: kind === 'memo' ? true : kind === 'todo' && hasDeadline ? advanceReminder : false,
        repeat: kind === 'memo' || !hasDeadline ? { kind: 'none' } : repeat,
      });
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  /** 标记完成 / 删除：二次确认在 App 侧统一做（与列表里的删除走同一条路径） */
  const runSecondary = async (action: () => Promise<void>): Promise<void> => {
    setSecondaryBusy(true);
    setError(null);
    try {
      await action();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : '操作失败');
    } finally {
      setSecondaryBusy(false);
    }
  };

  /**
   * 折叠区块头部的摘要文案。
   *
   * 摘要必须**跟着 state 走**：收起状态下用户看不到控件，只剩这行字，
   * 它要是滞后的，用户就会以为改动没生效（或者以为没设置）。
   * 刻意不做 memo —— 一次 `formatDeadline` 的开销远小于传错值的代价。
   */
  const summaries = sectionSummaries({
    hasDeadline,
    deadlineInput: deadlineValue,
    repeat,
    advanceReminder,
    now: Date.now(),
  });

  return (
    <div className="pb-44">
      <div className="mb-5 flex items-center">
        <h1 className="text-[22px] font-semibold leading-none text-ink">
          {todo ? '编辑' : '新建'}{TODO_KIND_LABELS[kind]}
        </h1>
      </div>

      <div className="mb-4">
        <span className="label">形式</span>
        <div className="mt-1 grid grid-cols-4 gap-1.5">
          {TODO_KINDS.map((option) => {
            const active = option === kind;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                onClick={() => handleKindChange(option)}
                className={`h-10 rounded-control border text-[13px] ${
                  active ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong bg-surface text-soft'
                }`}
              >
                {TODO_KIND_LABELS[option]}
              </button>
            );
          })}
        </div>
      </div>

      <label className="block">
        <span className="label">标题</span>
        <input
          autoFocus={!todo}
          className="field mt-1"
          placeholder="要做什么"
          value={title}
          maxLength={TITLE_MAX_LENGTH}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>

      <label className="mt-4 block">
        <span className="label">内容</span>
        <textarea
          className="field mt-1 resize-none"
          rows={3}
          placeholder="补充说明，可以留空"
          value={content}
          maxLength={CONTENT_MAX_LENGTH}
          onChange={(event) => setContent(event.target.value)}
        />
        <span className="mt-1 block text-right text-[11px] text-faint">
          {content.length} / {CONTENT_MAX_LENGTH}
        </span>
      </label>

      {kind === 'memo' ? (
        <p className="card mt-5 px-3 py-3 text-[11px] leading-relaxed text-soft">
          随手记不会产生任何提醒。保存后可在编辑页点「归档」收起来，随时恢复。
        </p>
      ) : (
        <div className="mt-5">
        <CollapsibleSection
          title="截止时间"
          summary={summaries.deadline}
          open={expanded.deadline}
          onToggle={() => toggleSection('deadline')}
          sectionId="section-deadline"
        >
          {kind === 'todo' ? (
            <div className="flex gap-1.5">
              <button
                type="button"
                aria-pressed={hasDeadline}
                onClick={() => setHasDeadline(true)}
                className={`rounded-control border px-3 py-2 text-[13px] ${
                  hasDeadline ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong bg-surface text-soft'
                }`}
              >
                设置截止时间
              </button>
              <button
                type="button"
                aria-pressed={!hasDeadline}
                onClick={() => setHasDeadline(false)}
                className={`rounded-control border px-3 py-2 text-[13px] ${
                  !hasDeadline ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong bg-surface text-soft'
                }`}
              >
                不设时间
              </button>
            </div>
          ) : null}

          {hasDeadline ? (
            <>
              <input
                type="datetime-local"
                className="field mt-2"
                value={deadlineValue}
                onChange={(event) => changeDeadline(event.target.value)}
              />
              {kind === 'countdown' ? (
                <button
                  type="button"
                  aria-pressed={repeat.kind === 'yearly'}
                  onClick={() => setRepeat(repeat.kind === 'yearly' ? NO_REPEAT : { kind: 'yearly' })}
                  className={`mt-2 rounded-control border px-3 py-2 text-[13px] ${
                    repeat.kind === 'yearly'
                      ? 'border-accent bg-accent-soft text-accent'
                      : 'border-line-strong bg-surface text-soft'
                  }`}
                >
                  {repeat.kind === 'yearly' ? '每年重复 · 已开启' : '每年重复'}
                </button>
              ) : null}
              {kind !== 'countdown' ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className="btn-ghost !px-3 !py-2 text-xs"
                  onClick={() => changeDeadline(toDateTimeLocalValue(Date.now() + 30 * MINUTE_MS))}
                >
                  30 分钟后
                </button>
                <button
                  type="button"
                  className="btn-ghost !px-3 !py-2 text-xs"
                  onClick={() => changeDeadline(toDateTimeLocalValue(Date.now() + HOUR_MS))}
                >
                  1 小时后
                </button>
                <button
                  type="button"
                  className="btn-ghost !px-3 !py-2 text-xs"
                  onClick={() => changeDeadline(toDateTimeLocalValue(Date.now() + 3 * HOUR_MS))}
                >
                  3 小时后
                </button>
                <button
                  type="button"
                  className="btn-ghost !px-3 !py-2 text-xs"
                  onClick={() => changeDeadline(toDateTimeLocalValue(tonightAt20()))}
                >
                  今晚 20:00
                </button>
                <button
                  type="button"
                  className="btn-ghost !px-3 !py-2 text-xs"
                  onClick={() => changeDeadline(toDateTimeLocalValue(tomorrowAt9()))}
                >
                  明天 9:00
                </button>
              </div>
              ) : null}
            </>
          ) : (
            <p className="mt-2 text-[11px] leading-relaxed text-faint">
              不设时间的待办不会有任何提醒，只作为清单记着。
            </p>
          )}
        </CollapsibleSection>

        {kind !== 'countdown' ? (
        <CollapsibleSection
          title="重复"
          summary={summaries.repeat}
          open={hasDeadline && expanded.repeat}
          onToggle={() => toggleSection('repeat')}
          disabled={!hasDeadline}
          sectionId="section-repeat"
        >
          <RepeatPicker value={repeat} onChange={setRepeat} disabled={!hasDeadline} />
          {hasDeadline ? null : (
            <p className="mt-1 text-[11px] leading-relaxed text-faint">重复需要截止时间。</p>
          )}
        </CollapsibleSection>
        ) : null}

        {kind === 'todo' ? (
        <CollapsibleSection
          title="提前提醒"
          summary={summaries.advance}
          open={hasDeadline && expanded.advance}
          onToggle={() => toggleSection('advance')}
          disabled={!hasDeadline}
          sectionId="section-advance"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] leading-relaxed text-faint">
              {advanceReminder ? '截止前分档提醒（会按重复周期自动收窄档位）。' : '关闭后只在到点那一刻提醒一次。'}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={advanceReminder}
              aria-label="提前提醒"
              onClick={() => setAdvanceReminder((value) => !value)}
              className={`relative h-6 w-11 shrink-0 rounded-full border ${
                advanceReminder ? 'border-accent bg-accent' : 'border-line-strong bg-paper'
              }`}
            >
              <span
                className={`absolute top-0.5 h-5 w-5 rounded-full bg-surface transition-all ${
                  advanceReminder ? 'left-[22px]' : 'left-0.5'
                }`}
                aria-hidden="true"
              />
            </button>
          </div>
        </CollapsibleSection>
        ) : null}
        </div>
      )}

      <p className="mt-4 text-[11px] leading-relaxed text-faint">
        {kind === 'memo'
          ? '随手记只保存在本机，不联网、不提醒。'
          : kind === 'countdown'
            ? '倒数日只在当天静音提醒一次；开启「每年重复」后会按此日期逐年倒数。'
            : kind === 'habit'
              ? '习惯打卡只在到点提醒一次；完成即打卡并自动推进到下一次。'
              : '提醒只在相关时间内静音弹出，不会响铃；已过去的档位不补发。'}
      </p>

      {error ? (
        <p className="mt-3 rounded-control border border-alert-line bg-alert-soft px-3 py-2 text-[13px] text-alert">
          {error}
        </p>
      ) : null}

      {/* 次要操作区：两个等宽描边按钮（绿=完成、红=删除），都不可逆，点击后都要二次确认 */}
      {todo ? (
        <div className="mt-5 border-t border-line pt-3">
          <div className="flex gap-2">
            {todo.done ? (
              <p className="flex h-11 flex-1 items-center justify-center text-[14px] text-faint">
                {kind === 'memo' ? '已归档' : '这件事已完成'}
              </p>
            ) : kind === 'countdown' ? (
              <p className="flex h-11 flex-1 items-center justify-center text-[14px] text-faint">倒数日无需完成</p>
            ) : (
              <button
                type="button"
                className="flex h-11 flex-1 items-center justify-center rounded-[10px] border border-accent bg-transparent text-[14px] font-medium text-accent active:bg-accent-soft disabled:opacity-40"
                disabled={busy || secondaryBusy}
                onClick={() => (onDone ? void runSecondary(() => onDone(todo)) : undefined)}
              >
                {kind === 'memo'
                  ? '归档'
                  : kind === 'habit'
                    ? '打卡'
                    : todo.repeat.kind === 'none'
                      ? '标记完成'
                      : '完成这一次'}
              </button>
            )}
            <button
              type="button"
              className="flex h-11 flex-1 items-center justify-center rounded-[10px] border border-alert bg-transparent text-[14px] font-medium text-alert active:bg-alert-soft disabled:opacity-40"
              disabled={busy || secondaryBusy}
              onClick={() => (onDelete ? void runSecondary(() => onDelete(todo)) : undefined)}
            >
              删除这件事
            </button>
          </div>
        </div>
      ) : null}

      {/* 底部固定操作栏：取消在左、保存在右（保存更宽，符合「这页主要是来改东西的」） */}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-20 mx-auto max-w-md border-t border-line bg-paper px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
        <div className="pointer-events-auto flex gap-2">
          <button type="button" className="btn-ghost flex-1" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary flex-[2]"
            onClick={() => void handleSubmit()}
            disabled={busy}
          >
            {busy ? '保存中' : '保存'}
          </button>
        </div>
      </div>

      <FloatingBack onBack={onCancel} disabled={busy} />
    </div>
  );
}
