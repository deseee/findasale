/**
 * A small in-memory stand-in for the Prisma client, for tests that run real services over many simulated days
 * (jest.setSystemTime): createdAt comes from the test's clock, which a real database would not follow.
 *
 * Tables are plain arrays. It knows the filters, writes and unique keys listed below and throws on anything else, so a test
 * never passes because a filter was silently ignored. Transactions run side by side, undo their writes when they fail, and
 * hold the advisory locks they take (pg_advisory_xact_lock) until they end, as in Postgres.
 */
import { matchField } from './prismaWhereMatcher';

export type Row = Record<string, any>;
type Relation = (row: Row) => Row | Row[] | null;

export interface MemoryPrismaOptions {
  /** Columns that are unique together, per table. */
  unique?: Record<string, string[][]>;
  /** What a relation field holds, per table: for include, select and filters on it. */
  relations?: Record<string, Record<string, Relation>>;
  /** Column values of a new row that the caller did not give. */
  defaults?: Record<string, () => Row>;
}

export function memoryPrisma({ unique = {}, relations = {}, defaults = {} }: MemoryPrismaOptions = {}) {
  const tables: Record<string, Row[]> = {};
  const table = (name: string) => (tables[name] ??= []);
  const locks = new Map<string, Promise<void>>();
  let ids = 0;

  const fieldFits = (value: any, cond: any): boolean => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const { contains, startsWith, isEmpty, has, mode: _mode, ...rest } = cond;
      if (has !== undefined && !(Array.isArray(value) && value.includes(has))) return false;
      if (contains !== undefined && !(typeof value === 'string' && value.includes(contains))) return false;
      if (startsWith !== undefined && !(typeof value === 'string' && value.startsWith(startsWith))) return false;
      if (isEmpty !== undefined && ((value ?? []).length === 0) !== isEmpty) return false;
      return Object.keys(rest).length === 0 || matchField(value, rest);
    }
    return matchField(value, cond);
  };

  const fits = (name: string, row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (cond === undefined) return true;
      if (key === 'AND') return [cond].flat().every((w: Row) => fits(name, row, w));
      if (key === 'OR') return (cond as Row[]).some((w) => fits(name, row, w));
      if (key === 'NOT') return ![cond].flat().some((w: Row) => fits(name, row, w));
      const relation = relations[name]?.[key];
      if (relation) {
        const other = relation(row);
        if (Array.isArray(other)) throw new Error(`memoryPrisma: filter on the list ${name}.${key}`);
        return other !== null && fits('', other, cond);
      }
      // { a_b: { a, b } }: a unique key of several columns
      if (key.includes('_') && !(key in row) && cond && typeof cond === 'object') return fits(name, row, cond);
      // A related row written into this one, such as workspace: { ownerId }
      const inside = row[key];
      if (Array.isArray(inside) && cond && typeof cond === 'object' && 'some' in cond) return inside.some((r) => fits('', r, (cond as Row).some));
      if (inside && typeof inside === 'object' && !Array.isArray(inside) && !(inside instanceof Date)) return fits('', inside, cond as Row);
      return fieldFits(inside, cond);
    });

  const show = (name: string, row: Row, args: Row = {}): Row => {
    const wanted = args.select ?? args.include;
    const out: Row = args.select ? {} : { ...row };
    for (const [key, pick] of Object.entries(wanted ?? {})) {
      if (!pick) continue;
      const relation = relations[name]?.[key];
      const nested = pick === true ? {} : (pick as Row);
      if (!relation) { out[key] = row[key] ?? null; continue; }
      const other = relation(row);
      out[key] = Array.isArray(other) ? other.map((r) => show('', r, nested)) : other && show('', other, nested);
    }
    return out;
  };

  const change = (row: Row, data: Row, undo?: Array<() => void>) => {
    const before = { ...row };
    undo?.push(() => { for (const key of Object.keys(row)) delete row[key]; Object.assign(row, before); });
    for (const [key, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        if ('increment' in v) row[key] = (row[key] ?? 0) + v.increment;
        else if ('decrement' in v) row[key] = (row[key] ?? 0) - v.decrement;
        else if ('set' in v) row[key] = v.set;
        else throw new Error(`memoryPrisma: write ${JSON.stringify(v)}`);
      } else row[key] = v;
    }
  };

  const insert = (name: string, data: Row, undo?: Array<() => void>): Row => {
    const row: Row = { id: `${name}_${++ids}`, createdAt: new Date(), ...(defaults[name]?.() ?? {}) };
    change(row, data);
    for (const columns of unique[name] ?? []) {
      if (columns.every((c) => row[c] != null) && table(name).some((r) => columns.every((c) => r[c] === row[c]))) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: columns } });
      }
    }
    table(name).push(row);
    undo?.push(() => { table(name).splice(table(name).indexOf(row), 1); });
    return row;
  };

  const find = (name: string, args: Row = {}): Row[] => {
    let rows = table(name).filter((row) => fits(name, row, args.where));
    const order = [args.orderBy ?? []].flat() as Row[];
    rows = [...rows].sort((a, b) => {
      for (const by of order) {
        const [[key, dir]] = Object.entries(by);
        const [x, y] = [a[key], b[key]].map((v) => (v instanceof Date ? v.getTime() : v));
        if (x !== y) return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
    if (args.distinct) {
      const seen = new Set<string>();
      rows = rows.filter((row) => {
        const key = JSON.stringify([args.distinct].flat().map((c: string) => row[c]));
        return !seen.has(key) && !!seen.add(key);
      });
    }
    return rows.slice(args.skip ?? 0, args.take === undefined ? undefined : (args.skip ?? 0) + args.take);
  };

  const model = (name: string, undo?: Array<() => void>) => {
    const one = (args: Row) => {
      const [row] = find(name, { where: args.where });
      if (!row) throw Object.assign(new Error(`memoryPrisma: no ${name} to change`), { code: 'P2025' });
      return row;
    };
    const ops: Record<string, (args: Row) => unknown> = {
      findMany: (args) => find(name, args).map((row) => show(name, row, args)),
      findFirst: (args) => find(name, args).slice(0, 1).map((row) => show(name, row, args))[0] ?? null,
      findUnique: (args) => find(name, args).map((row) => show(name, row, args))[0] ?? null,
      count: (args) => find(name, args).length,
      aggregate: (args) => ({
        _sum: Object.fromEntries(Object.keys(args._sum ?? {}).map((c) => {
          const rows = find(name, args);
          return [c, rows.length ? rows.reduce((sum, row) => sum + (row[c] ?? 0), 0) : null];
        })),
      }),
      create: (args) => show(name, insert(name, args.data, undo), args),
      createMany: (args) => {
        let count = 0;
        for (const data of [args.data].flat()) {
          try { insert(name, data, undo); count++; } catch (err) {
            if (!args.skipDuplicates || (err as { code?: string }).code !== 'P2002') throw err;
          }
        }
        return { count };
      },
      update: (args) => { const row = one(args); change(row, args.data, undo); return show(name, row, args); },
      updateMany: (args) => { const rows = find(name, args); rows.forEach((row) => change(row, args.data, undo)); return { count: rows.length }; },
      upsert: (args) => {
        const [row] = find(name, { where: args.where });
        if (!row) return show(name, insert(name, args.create, undo), args);
        change(row, args.update, undo);
        return show(name, row, args);
      },
    };
    return new Proxy({}, {
      get: (_t, op: string) => async (args: Row = {}) => {
        await null; // like a query: whatever else is waiting gets its turn
        if (!ops[op]) throw new Error(`memoryPrisma: ${name}.${op}`);
        return ops[op](args);
      },
    });
  };

  const client = (undo?: Array<() => void>, held?: Array<() => void>): any =>
    new Proxy({}, {
      get: (_t, key: string) => {
        if (key === 'then') return undefined; // it is not a promise
        if (key === '$transaction') return transaction;
        if (key === '$executeRaw' || key === '$queryRaw') {
          return async (sql: TemplateStringsArray, lockKey: string) => {
            if (!held || !sql.join('?').includes('pg_advisory_xact_lock')) throw new Error(`memoryPrisma: raw SQL ${sql.join('?')}`);
            const before = locks.get(lockKey) ?? Promise.resolve();
            let release: () => void = () => undefined;
            locks.set(lockKey, before.then(() => new Promise<void>((done) => { release = done; })));
            await before;
            await null;
            held.push(() => release());
            return 1;
          };
        }
        return model(key, undo);
      },
    });

  async function transaction(work: any): Promise<unknown> {
    if (Array.isArray(work)) return Promise.all(work);
    const undo: Array<() => void> = [];
    const held: Array<() => void> = [];
    try {
      return await work(client(undo, held));
    } catch (err) {
      undo.reverse().forEach((step) => step());
      throw err;
    } finally {
      held.forEach((release) => release());
    }
  }

  return {
    db: client(),
    table,
    /** Empties every table. */
    reset: () => { for (const name of Object.keys(tables)) tables[name].length = 0; locks.clear(); ids = 0; },
  };
}
