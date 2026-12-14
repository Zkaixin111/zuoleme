import type { ReminderKind, ReminderPlanItem, RepeatRule } from './types';
import { cycleLengthMs } from './repeat';

/**
 * 六档提醒的纯逻辑（前后端 / Worker 共用，无任何 IO）。
 *
 * 产品规则：
 * - 每条待办在「截止前 7 天、3 天、1 天、3 小时、1 小时」以及「到点」各提醒一次；
 * - 只生成 fire_at 严格大于当前时间的档位；已经过去的档位直接丢弃，**不回补**；
 * - 因此「3 小时后截止」只会生成 1h 与 due 两档。
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export interface ReminderOffset {
  readonly kind: ReminderKind;
  /** 距截止时间的提前量（毫秒） */
  readonly offsetMs: number;
  /** 人类可读的提前量，用于通知文案 */
  readonly label: string;
}

/** 档位定义（顺序：由远及近，生成后 fire_at 天然升序） */
export const REMINDER_OFFSETS: readonly ReminderOffset[] = [
  { kind: '7d', offsetMs: 7 * DAY_MS, label: '7 天' },
  { kind: '3d', offsetMs: 3 * DAY_MS, label: '3 天' },
  { kind: '1d', offsetMs: 1 * DAY_MS, label: '1 天' },
  { kind: '3h', offsetMs: 3 * HOUR_MS, label: '3 小时' },
  { kind: '1h', offsetMs: HOUR_MS, label: '1 小时' },
  { kind: 'due', offsetMs: 0, label: '到点' },
];

/** 全部合法 kind，顺序与档位一致 */
export const REMINDER_KINDS: readonly ReminderKind[] = REMINDER_OFFSETS.map((item) => item.kind);

/**
 * 判断字符串是否为合法提醒档位。
 *
 * @param value 待判定值
 */
export function isReminderKind(value: string): value is ReminderKind {
  return (REMINDER_KINDS as readonly string[]).includes(value);
}

/**
 * 按重复周期收缩档位：**只保留提前量严格短于周期**的档位。
 *
 * 为什么必须收缩：一条「每天 9:00」的任务如果保留 7 天档，
 * 上一周期的 7 天档与下一周期的 due 档会互相穿插，用户会在同一天收到
 * 好几条指向不同实例的提醒，完全失去意义。周期短于提前量的档位本来就不可能成立。
 *
 * 推导结果（周期长度见 `cycleLengthMs`）：
 * - `none`（周期无穷）→ 6 档全留；
 * - `daily`（1 天）→ 1 天档不短于周期被剔除 → 3h / 1h / due；
 * - `weekly`（7 天）→ 7 天档被剔除 → 3d / 1d / 3h / 1h / due；
 * - `monthly`（按 30 天估）→ 6 档全留；
 * - `yearly`（按 365 天估）→ 6 档全留（倒数日在表单层强制关掉提前档位）；
 * - `interval(6h)` → 3h / 1h / due。
 *
 * @param repeat 重复规则
 * @param advance 是否启用提前档位；false 时只保留「到点」一档（用户主动关掉提前提醒）
 */
export function reminderOffsetsFor(
  repeat: RepeatRule,
  advance: boolean = true,
): readonly ReminderOffset[] {
  if (!advance) {
    // 关掉提前提醒 = 只在到点那一刻提醒一次。这里用过滤而不是新造数组，
    // 保持返回的元素仍是同一个 REMINDER_OFFSETS 引用（下游按 kind/offsetMs 比较，不依赖顺序来源）。
    return REMINDER_OFFSETS.filter((item) => item.kind === 'due');
  }
  const cycle = cycleLengthMs(repeat);
  if (!Number.isFinite(cycle)) {
    return REMINDER_OFFSETS;
  }
  if (cycle <= 0) {
    return REMINDER_OFFSETS.filter((item) => item.kind === 'due');
  }
  return REMINDER_OFFSETS.filter((item) => item.offsetMs < cycle);
}

/**
 * 按重复规则生成提醒计划（`planReminders` 的重复任务版本）。
 *
 * `planReminders` 的签名与行为保持不变——一次性任务的旧语义不能被改坏。
 *
 * @param deadline 本次实例的截止时间；`null` = 不设时间，不产生任何提醒
 * @param repeat 重复规则
 * @param now 当前时间
 * @param advance 是否启用提前档位，默认 true
 */
export function planRemindersFor(
  deadline: number | null,
  repeat: RepeatRule,
  now: number,
  advance: boolean = true,
): ReminderPlanItem[] {
  if (deadline === null || !Number.isFinite(deadline) || !Number.isFinite(now)) {
    return [];
  }

  const plans: ReminderPlanItem[] = [];
  for (const { kind, offsetMs } of reminderOffsetsFor(repeat, advance)) {
    const fireAt = deadline - offsetMs;
    if (fireAt > now) {
      plans.push({ kind, fireAt });
    }
  }
  plans.sort((a, b) => a.fireAt - b.fireAt);
  return plans;
}

/**
 * 根据截止时间生成提醒计划。
 *
 * @param deadline 截止时间（毫秒时间戳）
 * @param now 当前时间（毫秒时间戳），由调用方注入以便测试
 * @returns 按 fireAt 升序排列的提醒计划；截止时间不在未来时返回空数组
 */
export function planReminders(deadline: number, now: number): ReminderPlanItem[] {
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) {
    return [];
  }

  const plans: ReminderPlanItem[] = [];
  for (const { kind, offsetMs } of REMINDER_OFFSETS) {
    const fireAt = deadline - offsetMs;
    // 必须严格大于 now：恰好等于 now 的档位也丢弃，
    // 否则「刚创建就立刻收到一条过期档位提醒」，与「不回补」的产品规则冲突。
    if (fireAt > now) {
      plans.push({ kind, fireAt });
    }
  }

  plans.sort((a, b) => a.fireAt - b.fireAt);
  return plans;
}

/**
 * 取最近一条待发提醒时间。
 *
 * @param plans 提醒计划
 * @returns 最早 fireAt，空计划返回 null
 */
export function earliestFireAt(plans: readonly ReminderPlanItem[]): number | null {
  if (plans.length === 0) {
    return null;
  }
  return plans.reduce((min, item) => (item.fireAt < min ? item.fireAt : min), plans[0].fireAt);
}

/**
 * 某档位的通知正文文案。
 *
 * @param kind 提醒档位
 */
export function reminderBody(kind: ReminderKind): string {
  const offset = REMINDER_OFFSETS.find((item) => item.kind === kind);
  if (!offset || kind === 'due') {
    return '已到截止时间';
  }
  return `还有 ${offset.label}截止`;
}

/**
 * 通知分组标签：不同事项、不同档位互不覆盖（产品要求「每件事单独弹出提醒」）。
 *
 * @param todoId 待办 id
 * @param kind 提醒档位
 */
export function reminderTag(todoId: string, kind: ReminderKind): string {
  return `todo:${todoId}:${kind}`;
}

/**
 * 补发窗口：提醒过了 fire_at 之后最多再补发 **24 小时**。
 *
 * 历史上这里是 1 小时，理由是「7d 档的文案是『还有 7 天截止』，迟到 3 小时文案就失真」。
 * 现在通知正文是**触发时刻现算的剩余时间**（见 Kotlin 侧 remainingText），迟到多久文案都准确，
 * 所以窗口放宽到 24 小时：晚上关机、第二天早上开机仍能补上昨晚该响的提醒。
 *
 * **注意这两个常量的真实关系**：窗口是 24 小时，但 `REMINDER_MAX_ATTEMPTS = 60`
 * 会**先于**窗口生效——每分钟一轮、60 次 ≈ 1 小时，所以实际退避上限仍然约 1 小时。
 * 24 小时只在「每分钟都能重试」的前提下才是上界（例如前 59 轮都没跑满一分钟的极端情况）。
 */
export const REMINDER_GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** 单条提醒最多尝试次数（每分钟一轮，60 次 ≈ 1 小时，会先于 24 小时窗口触发） */
export const REMINDER_MAX_ATTEMPTS = 60;

/** 一轮扫描后对单条提醒的处置结论 */
export type ReminderOutcome = 'sent' | 'retry' | 'give_up';

export interface ReminderOutcomeInput {
  /** 本轮是否至少有一个订阅推送成功 */
  pushSucceeded: boolean;
  /** 该提醒此前的已尝试次数（来自 reminders.attempts，本轮不计入） */
  attempts: number;
  /** 提醒应触发时间（毫秒时间戳） */
  fireAt: number;
  /** 当前时间（毫秒时间戳） */
  now: number;
}

/**
 * 决定一条到期提醒在本轮之后怎么处置（纯函数，便于单测）。
 *
 * 判定顺序：
 * 1. 本轮有成功推送 → `sent`（标记 sent=1）
 * 2. 已过补发窗口（`now - fireAt >= REMINDER_GIVE_UP_MS`，当前是 24 小时，等于也算超窗）→ `give_up`
 * 3. 已尝试次数达到上限（`attempts >= 60`，约 1 小时，**先于** 24 小时窗口生效）→ `give_up`
 * 4. 其余 → `retry`（保留 sent=0，下一轮再试）
 *
 * `sent` 与 `give_up` 都写 sent=1，区别是 `give_up` 必须记 error 日志，避免静默丢提醒。
 *
 * @param input 判定输入
 */
export function decideReminderOutcome(input: ReminderOutcomeInput): ReminderOutcome {
  const { pushSucceeded, attempts, fireAt, now } = input;

  if (pushSucceeded) {
    return 'sent';
  }

  if (!Number.isFinite(fireAt) || !Number.isFinite(now)) {
    // 数据异常时不无限重试，直接放弃由调用方记日志
    return 'give_up';
  }

  if (now - fireAt >= REMINDER_GIVE_UP_MS) {
    return 'give_up';
  }

  if (attempts >= REMINDER_MAX_ATTEMPTS) {
    return 'give_up';
  }

  return 'retry';
}

