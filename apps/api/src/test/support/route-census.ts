import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import {
  ALL_PERMISSIONS_KEY,
  NO_PERMISSION_REQUIRED_KEY,
  PERMISSIONS_KEY,
} from '../../access/permissions/decorators/permissions.decorator.js';
import { REQUIRE_SUDO_KEY } from '../../access/permissions/decorators/sudo.decorator.js';
import { ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN } from '../../access/permissions/decorators/skill-distribution-execution-token.decorator.js';

/**
 * ALY-95.1 (D-05): the shared, metadata-only route walker used by the architecture censuses and by the route
 * inventory. It never instantiates a provider and never touches a database.
 */

type AnyModule = { module?: unknown; imports?: unknown[]; controllers?: unknown[]; forwardRef?: () => unknown };

/** Every controller registered in the module graph (static imports, dynamic modules, forwardRef). */
export function collectControllers(root: unknown): Function[] {
  const seen = new Set<unknown>();
  const controllers = new Set<Function>();
  const visit = (entry: unknown) => {
    if (!entry) return;
    const resolved = (entry as AnyModule).forwardRef ? (entry as AnyModule).forwardRef!() : entry;
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    const dynamic = resolved as AnyModule;
    const cls = typeof resolved === 'function' ? resolved : dynamic.module;
    const imports = [
      ...((cls && Reflect.getMetadata(MODULE_METADATA.IMPORTS, cls as object)) ?? []),
      ...(typeof resolved === 'function' ? [] : dynamic.imports ?? []),
    ];
    const ctrls = [
      ...((cls && Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, cls as object)) ?? []),
      ...(typeof resolved === 'function' ? [] : dynamic.controllers ?? []),
    ];
    for (const c of ctrls) controllers.add(c as Function);
    for (const i of imports) visit(i);
  };
  visit(root);
  return [...controllers];
}

/** Handler functions through the prototype chain up to Object.prototype (first seen name wins, as at runtime). */
export function handlersOf(ctrl: Function): Array<{ name: string; fn: Function }> {
  const out: Array<{ name: string; fn: Function }> = [];
  const names = new Set<string>();
  for (let proto = ctrl.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || names.has(name)) continue;
      names.add(name);
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof descriptor?.value === 'function') out.push({ name, fn: descriptor.value });
    }
  }
  return out;
}

const asList = (p: unknown): string[] => (Array.isArray(p) ? p : [p]).filter((x): x is string => typeof x === 'string');
const trim = (p: string) => p.replace(/^\/+|\/+$/g, '');

/** Paths main.ts excludes from the `api` global prefix (`setGlobalPrefix('api', { exclude: ['/health', '/docs'] })`). */
export const GLOBAL_PREFIX = 'api';
export const GLOBAL_PREFIX_EXCLUDES: readonly string[] = ['health', 'docs'];

/** `<METHOD> <full path>` for every path combination of the handler (array PATH_METADATA yields several). */
export function labelsOf(ctrl: Function, fn: Function): string[] {
  const method = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
  const methodName = method === undefined ? 'UNKNOWN' : RequestMethod[method];
  const bases = asList(Reflect.getMetadata(PATH_METADATA, ctrl));
  const paths = asList(Reflect.getMetadata(PATH_METADATA, fn));
  return (bases.length ? bases : ['']).flatMap((b) =>
    (paths.length ? paths : ['']).map((h) => {
      const path = [trim(b), trim(h)].filter(Boolean).join('/');
      const excluded = GLOBAL_PREFIX_EXCLUDES.some((x) => path === x || path.startsWith(`${x}/`));
      return routeKey(methodName, path, !excluded);
    }),
  );
}

/** `METHOD /api/<path>` (or `METHOD /<path>` for the prefix-excluded routes). */
export function routeKey(method: string, path: string, prefixed = true): string {
  const clean = trim(path);
  return `${method} /${[prefixed ? GLOBAL_PREFIX : '', clean].filter(Boolean).join('/')}`;
}

export interface RouteInventoryEntry {
  key: string;
  controller: string;
  handler: string;
  guards: string[];
  permissions: string[];
  sudo: boolean;
  /** ALY-223.3: reason of the effective `@NoPermissionRequired` (handler-level first, then class); omitted when absent. */
  permissionOptOut?: string;
  skillDistributionToken: boolean;
  /** Filled by ALY-95.2; the walker only ever emits null. */
  disposition: string | null;
  reason: string | null;
  /** Primary matrix case id of the route (ALY-95.2). */
  coverageId: string | null;
  /** Further matrix case ids covering the same route (sorted); omitted from the file when empty. */
  coverageIds?: string[];
}

const guardName = (g: unknown): string => {
  if (typeof g === 'function') return g.name;
  const ctor = (g as { constructor?: { name?: string } } | null)?.constructor;
  return ctor?.name ?? String(g);
};

type PermissionList = Array<{ module: string; action: string }>;

/**
 * Effective permission requirement (ALY-223.3, D-04): the handler's own metadata (either key) overrides the
 * class-level metadata as a whole; with none at handler level the class-level metadata applies.
 */
function permissionKeys(fn: Function, ctrl?: Function): string[] {
  const read = (target: object | undefined) =>
    target
      ? ([[PERMISSIONS_KEY, 'any'], [ALL_PERMISSIONS_KEY, 'all']] as const).map(
          ([meta, mode]) => [mode, Reflect.getMetadata(meta, target) as PermissionList | undefined] as const,
        )
      : [];
  const handlerLevel = read(fn);
  const levels = handlerLevel.some(([, v]) => v) ? handlerLevel : read(ctrl);
  const out: string[] = [];
  for (const [mode, value] of levels) for (const p of value ?? []) out.push(`${mode}:${p.module}:${p.action}`);
  return out.sort();
}

/** Reason of the opt-out that applies when the effective permission list is empty (handler first, then class). */
function permissionOptOutOf(fn: Function, ctrl: Function): string | undefined {
  return (
    (Reflect.getMetadata(NO_PERMISSION_REQUIRED_KEY, fn) as string | undefined) ||
    (Reflect.getMetadata(NO_PERMISSION_REQUIRED_KEY, ctrl) as string | undefined) ||
    undefined
  );
}

/**
 * ALY-223.3 (AC-08): labelled routes that run PermissionsGuard with neither an effective permission nor a
 * `@NoPermissionRequired` opt-out. `pinned` are route keys knowingly left out (each with a reason at the caller).
 */
export function undecoratedPermissionRoutes(entries: RouteInventoryEntry[], pinned: readonly string[] = []): string[] {
  const skip = new Set(pinned);
  return entries
    .filter((e) => e.guards.includes('PermissionsGuard') && e.permissions.length === 0 && !e.permissionOptOut && !skip.has(e.key))
    .map((e) => `${e.key} [${e.controller}.${e.handler}]`);
}

/** Inventory of every routed handler of the given controllers, sorted by key (then controller, handler). */
export function buildInventory(controllers: Function[]): RouteInventoryEntry[] {
  const entries = controllers.flatMap((ctrl) =>
    handlersOf(ctrl)
      .filter(({ fn }) => Reflect.getMetadata(METHOD_METADATA, fn) !== undefined)
      .flatMap(({ name, fn }) => {
        const guards = [
          ...((Reflect.getMetadata(GUARDS_METADATA, ctrl) as unknown[] | undefined) ?? []),
          ...((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[] | undefined) ?? []),
        ].map(guardName);
        const sudo = Boolean(Reflect.getMetadata(REQUIRE_SUDO_KEY, fn) || Reflect.getMetadata(REQUIRE_SUDO_KEY, ctrl));
        const skillDistributionToken = Boolean(
          Reflect.getMetadata(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, fn) ||
            Reflect.getMetadata(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, ctrl),
        );
        const permissions = permissionKeys(fn, ctrl);
        const optOut = permissions.length === 0 ? permissionOptOutOf(fn, ctrl) : undefined;
        return [...new Set(labelsOf(ctrl, fn))].map(
          (key): RouteInventoryEntry => ({
            key,
            controller: ctrl.name,
            handler: name,
            guards,
            permissions,
            sudo,
            ...(optOut ? { permissionOptOut: optOut } : {}),
            skillDistributionToken,
            disposition: null,
            reason: null,
            coverageId: null,
          }),
        );
      }),
  );
  return entries.sort(compareEntries);
}

const compareStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareEntries = (a: RouteInventoryEntry, b: RouteInventoryEntry) =>
  compareStr(a.key, b.key) || compareStr(a.controller, b.controller) || compareStr(a.handler, b.handler);

const identityOf = (e: RouteInventoryEntry) => `${e.key} [${e.controller}.${e.handler}]`;
const DERIVED_FIELDS = ['guards', 'permissions', 'permissionOptOut', 'sudo', 'skillDistributionToken'] as const;

export interface InventoryDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/**
 * Pure diff of the derived fields (disposition, reason and coverageId are human-owned and not compared here).
 * An added and a removed entry sharing the same key (handler or controller moved) is reported as changed.
 */
export function diffInventory(approved: RouteInventoryEntry[], live: RouteInventoryEntry[]): InventoryDiff {
  const approvedById = new Map(approved.map((e) => [identityOf(e), e]));
  const liveById = new Map(live.map((e) => [identityOf(e), e]));
  const added = live.filter((e) => !approvedById.has(identityOf(e)));
  const removed = approved.filter((e) => !liveById.has(identityOf(e)));
  const changed: string[] = [];

  for (const [id, entry] of liveById) {
    const before = approvedById.get(id);
    if (!before) continue;
    const fields = DERIVED_FIELDS.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(entry[f]));
    if (fields.length) {
      changed.push(
        `${entry.key} [${entry.controller}.${entry.handler}]: ${fields
          .map((f) => `${f} ${JSON.stringify(before[f])} -> ${JSON.stringify(entry[f])}`)
          .join('; ')}`,
      );
    }
  }

  const removedKeys = new Set(removed.map((e) => e.key));
  const moved = added.filter((e) => removedKeys.has(e.key));
  for (const entry of moved) {
    const before = removed.find((e) => e.key === entry.key)!;
    changed.push(`${entry.key}: moved ${before.controller}.${before.handler} -> ${entry.controller}.${entry.handler}`);
  }
  const movedKeys = new Set(moved.map((e) => e.key));
  return {
    added: added.filter((e) => !movedKeys.has(e.key)).map(identityOf).sort(),
    removed: removed.filter((e) => !movedKeys.has(e.key)).map(identityOf).sort(),
    changed: changed.sort(),
  };
}

export const isEmptyDiff = (d: InventoryDiff) => !d.added.length && !d.removed.length && !d.changed.length;

/** Live walk with the human-owned fields (disposition, reason, coverageId, coverageIds) carried over from the previous file. */
export function mergeInventory(live: RouteInventoryEntry[], previous: RouteInventoryEntry[]): RouteInventoryEntry[] {
  const previousById = new Map(previous.map((e) => [identityOf(e), e]));
  return live.map((e) => {
    const before = previousById.get(identityOf(e));
    if (!before) return e;
    const merged: RouteInventoryEntry = { ...e, disposition: before.disposition, reason: before.reason, coverageId: before.coverageId };
    if (before.coverageIds?.length) merged.coverageIds = [...before.coverageIds].sort();
    return merged;
  });
}

/** Deterministic file content: sorted entries, 2-space JSON, trailing newline, no timestamps. */
export const serializeInventory = (entries: RouteInventoryEntry[]): string =>
  `${JSON.stringify(
    entries.map((e) => {
      const { coverageIds, ...rest } = e;
      return coverageIds?.length ? { ...rest, coverageIds: [...coverageIds].sort() } : rest;
    }),
    null,
    2,
  )}\n`;

/** ALY-213.3: keys of the handlers guarded by AuthGuard (the routes a PAT bearer can reach), sorted and unique. */
export function authGuardRoutes(live: RouteInventoryEntry[]): string[] {
  return [...new Set(live.filter((e) => e.guards.includes('AuthGuard')).map((e) => e.key))].sort();
}

export interface TableKeyDiff {
  /** Live routes without a table entry. */
  missing: string[];
  /** Table entries without a live route. */
  stale: string[];
}

/** Pure comparison of a route table's keys with the live route keys (both directions). */
export function tableKeyDiff(tableKeys: readonly string[], liveKeys: readonly string[]): TableKeyDiff {
  const table = new Set(tableKeys);
  const liveSet = new Set(liveKeys);
  return {
    missing: [...liveSet].filter((k) => !table.has(k)).sort(),
    stale: [...table].filter((k) => !liveSet.has(k)).sort(),
  };
}
