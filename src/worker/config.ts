import path from 'node:path';
import { z } from 'zod';
import { instanceId, instanceToken, runtimeSelection } from '../control.ts';
import { readPrivate, writePrivate } from './private-files.ts';

const gatewayOrigin = z.url({ protocol: /^https$/ }).max(512).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
}).transform((v) => new URL(v).origin);
export const scopeSchema = z.strictObject({ gateway: gatewayOrigin, instance: instanceId });
export type Scope = z.infer<typeof scopeSchema>;
// Old files still load, but polling needs explicit acceptance in the local panel.
export const bootstrapSchema = scopeSchema.extend({ token: instanceToken, selection: runtimeSelection.optional() });
export type Bootstrap = z.infer<typeof bootstrapSchema>;
export const sameScope = (a: Scope, b: Scope) => a.gateway === b.gateway && a.instance === b.instance;
export const scopeOf = ({ gateway, instance }: Scope): Scope => ({ gateway, instance });

const file = (root: string) => path.join(root, 'bootstrap-v1.json');
export const loadBootstrap = (root: string): Bootstrap | null => {
  const data = readPrivate(file(root), 4_096);
  return data === null ? null : bootstrapSchema.parse(JSON.parse(data));
};
export const saveBootstrap = (root: string, value: Bootstrap) => writePrivate(file(root), JSON.stringify(value));
