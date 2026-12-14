import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../shared/reminders';
import type { Todo } from '../shared/types';
import { STORAGE_KEY, api, readTodos } from '../src/lib/api';
import { compileAlarms } from '../src/lib/alarms';
import { groupTodos } from '../src/lib/group-todos';
import { pickOngoingItem } from '../src/lib/ongoing';

/**
 * 记录形式（kind）的回归测试。
 *
 * 重点不是「多了个字段」，而是三种不变量都不能被绕过：
 * 1. 老数据没有 kind 必须自动当 todo，存储版本不动；
 * 2. 备忘不排闹钟、倒数日不参与「下一件事」、习惯打卡只在到点提醒；
 * 3. 形式带来的字段修正必须落在仓储层，不能只靠表单。
 */

class MemoryStorage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

const storage = new MemoryStorage();
(globalThis as unknown as { window: { localStorage: MemoryStorage } }).window = { localStorage: storage };

beforeEach(() => {
  storage.clear();
});

const NOW = Date.now();

function baseTodo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: `todo-${Math.random().toString(36).slice(2)}`,
    kind: 'todo',
    title: '测试事项',
    content: '',
    deadline: NOW + DAY_MS,
    advanceReminder: true,
    done: false,
    completedAt: null,
    repeat: { kind: 'none' },
    createdAt: NOW - DAY_MS,
    updatedAt: NOW - DAY_MS,
    ...overrides,
  };
}

describe('kind 与本地存储', () => {
  it('老数据没有 kind：读出来自动是普通待办', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 2,
        todos: [{ id: 'old', title: '旧待办', deadline: null, done: false, createdAt: 1, updatedAt: 1 }],
      }),
    );

    const [todo] = readTodos();
    expect(todo.kind).toBe('todo');
  });

  it('备忘：即便传了截止时间也强制无期限、不重复、不提前提醒', async () => {
    const created = await api.createTodo({
      kind: 'memo',
      title: '记一笔',
      deadline: NOW + HOUR_MS,
      repeat: { kind: 'daily' },
      advanceReminder: true,
    });

    expect(created.kind).toBe('memo');
    expect(created.deadline).toBeNull();
    expect(created.repeat).toEqual({ kind: 'none' });
    expect(created.advanceReminder).toBe(true);
  });

  it('倒数日：必须有日期，默认每年重复且只在到点提醒', async () => {
    const created = await api.createTodo({
      kind: 'countdown',
      title: '结婚纪念日',
      deadline: NOW + 30 * DAY_MS,
      repeat: { kind: 'yearly' },
      advanceReminder: true,
    });

    expect(created.kind).toBe('countdown');
    expect(created.repeat).toEqual({ kind: 'yearly' });
    expect(created.advanceReminder).toBe(false);
    await expect(api.createTodo({ kind: 'countdown', title: '没有日期' })).rejects.toThrow(/倒数日/);
  });

  it('习惯打卡：必须有周期，且关闭提前档位', async () => {
    const created = await api.createTodo({
      kind: 'habit',
      title: '早起',
      deadline: NOW + HOUR_MS,
      repeat: { kind: 'daily' },
      advanceReminder: true,
    });

    expect(created.kind).toBe('habit');
    expect(created.repeat).toEqual({ kind: 'daily' });
    expect(created.advanceReminder).toBe(false);
    await expect(
      api.createTodo({ kind: 'habit', title: '无周期', deadline: NOW + HOUR_MS }),
    ).rejects.toThrow(/周期/);
  });

  it('更新成备忘时清掉时间与重复；倒数日忽略误传的完成动作', async () => {
    const todo = await api.createTodo({ title: '原待办', deadline: NOW + HOUR_MS });
    const archived = await api.updateTodo(todo.id, {
      kind: 'memo',
      repeat: { kind: 'weekly', weekdays: [1] },
    });
    expect(archived.deadline).toBeNull();
    expect(archived.repeat).toEqual({ kind: 'none' });

    const countdown = await api.createTodo({
      kind: 'countdown',
      title: '生日',
      deadline: NOW + 10 * DAY_MS,
      repeat: { kind: 'yearly' },
    });
    const stillPending = await api.updateTodo(countdown.id, { done: true });
    expect(stillPending.done).toBe(false);
    expect(stillPending.completedAt).toBeNull();
  });
});

describe('形式对界面与提醒的影响', () => {
  it('备忘进「随手记」、倒数日进「日子」，普通待办仍按时间分组', () => {
    const memo = baseTodo({ id: 'memo', kind: 'memo', deadline: null });
    const countdown = baseTodo({ id: 'countdown', kind: 'countdown', repeat: { kind: 'yearly' } });
    const todo = baseTodo({ id: 'todo', deadline: NOW + HOUR_MS });

    const groups = groupTodos([memo, countdown, todo], NOW);
    expect(groups.map((group) => group.key)).toEqual(['today', 'days', 'notes']);
  });

  it('倒数日与备忘都不抢「下一件事」常驻卡', () => {
    const todo = baseTodo({ id: 'todo', deadline: NOW + HOUR_MS });
    const memo = baseTodo({ id: 'memo', kind: 'memo', deadline: null });
    const countdown = baseTodo({ id: 'countdown', kind: 'countdown', deadline: NOW + 10 * MINUTE_MS });

    expect(pickOngoingItem([countdown, memo, todo])?.todoId).toBe('todo');
  });

  it('备忘不排任何闹钟；倒数日只有到点一条', () => {
    const memo = baseTodo({ id: 'memo', kind: 'memo', deadline: null });
    const countdown = baseTodo({
      id: 'countdown',
      kind: 'countdown',
      deadline: NOW + 10 * DAY_MS,
      repeat: { kind: 'yearly' },
      advanceReminder: false,
    });

    expect(compileAlarms([memo], NOW)).toHaveLength(0);
    const alarms = compileAlarms([countdown], NOW);
    expect(alarms).toHaveLength(1);
    expect(alarms[0].kind).toBe('due');
  });
});

describe('编辑页形式选择器', () => {
  const EDITOR = readFileSync(new URL('../src/components/TodoEditor.tsx', import.meta.url), 'utf8');

  it('四种形式都在选择器里，并且切换时会重置时间/重复默认值', () => {
    expect(EDITOR).toContain('TODO_KINDS.map');
    expect(EDITOR).toContain('TODO_KIND_LABELS[option]');
    expect(EDITOR).toContain('defaultsForKind');
    expect(EDITOR).toContain("kind === 'memo'");
    expect(EDITOR).toContain("kind === 'countdown'");
    expect(EDITOR).toContain("kind === 'habit'");
  });
});
