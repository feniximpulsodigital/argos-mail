import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  can,
  effectivePermissions,
  permissionListSchema,
  systemActor,
  type Actor,
  type Permission,
} from './permissions.ts';

const member = (permissions: Permission[]): Actor => ({
  kind: 'user',
  userId: 'u',
  email: 'm@x.test',
  name: 'M',
  role: 'member',
  workspaceId: 'w',
  permissions: new Set(permissions),
  ip: null,
  impersonator: null,
});

describe('can()', () => {
  it.each<[string, Actor, Permission, boolean]>([
    ['owner pode tudo', { ...member([]), role: 'owner' } as Actor, 'settings.write', true],
    ['membro sem nada não lê', member([]), 'contacts.read', false],
    ['leitura não dá escrita', member(['contacts.read']), 'contacts.write', false],
    ['escrita dá leitura', member(['contacts.write']), 'contacts.read', true],
    ['escrita de um recurso não vale em outro', member(['contacts.write']), 'lists.read', false],
    ['sistema pode tudo', systemActor('job'), 'broadcasts.write', true],
    ['visitante público nada', { kind: 'public', label: 'form', workspaceId: 'w', ip: null }, 'contacts.read', false],
  ])('%s', (_name, actor, permission, expected) => {
    expect(can(actor, permission)).toBe(expected);
  });

  it('permissões efetivas e normalização da lista', () => {
    expect(effectivePermissions(member(['lists.write']))).toEqual(['lists.read', 'lists.write']);
    expect(ALL_PERMISSIONS).toHaveLength(18);
    expect(permissionListSchema.parse(['lists.write', 'contacts.read', 'lists.write'])).toEqual([
      'contacts.read',
      'lists.write',
    ]);
    expect(permissionListSchema.safeParse(['contacts.delete']).success).toBe(false);
  });
});
