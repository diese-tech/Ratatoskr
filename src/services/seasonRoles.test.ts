import assert from 'node:assert/strict';
import test from 'node:test';
import { Collection, PermissionFlagsBits, PermissionsBitField, RESTJSONErrorCodes, type Guild } from 'discord.js';
import { LeagueMutationValidationError, type LeagueTeam } from '../domain/leagueOperations.js';
import { DiscordLeagueGateway } from './leagueDiscord.js';
import { buildSeasonRolePlan, runSeasonRoleRemoval } from './seasonRoles.js';

const team = (teamRoleId: string, divisionRoleId: string, active = true) => ({ teamRoleId, divisionRoleId, active }) as LeagueTeam;
const teams = [team('team-a', 'div-1'), team('team-old', 'div-1', false), team('team-n', 'div-niflheim')];
const person = (discordId: string, roleIds: string[]) => ({ discordId, displayName: `Player ${discordId}`, roleIds });
const plan = (members: ReturnType<typeof person>[], includeFreeAgents = false) =>
  buildSeasonRolePlan({ teams, members, freeAgentRoleId: 'free', includeFreeAgents });
const discordError = (code: number) => Object.assign(Error(`discord ${code}`), { code });

/** Fake guild: `held` is Discord's truth; each fetch returns a fresh snapshot of it. */
function fake(initial: Record<string, string[]>) {
  const held = new Map(Object.entries(initial).map(([id, roles]) => [id, new Set(roles)]));
  const writes: string[] = [];
  const broken = new Set<string>();
  const bots = new Set<string>();
  const roles = new Collection(['team-a', 'team-old', 'team-n', 'div-1', 'div-niflheim', 'free', 'keep'].map((id) =>
    [id, { id, guild: { id: 'guild' }, managed: false, editable: true, permissions: new PermissionsBitField() }]));
  const hooks: { onRemove?: (id: string, roleId: string) => void } = {};
  const guild = {
    id: 'guild',
    roles: { fetch: async () => roles },
    members: { fetch: async (options?: { user: string; force: boolean }) => {
      assert.ok(options?.user && options.force, 'only targeted fresh member reads');
      const set = held.get(options.user);
      if (!set) throw discordError(RESTJSONErrorCodes.UnknownMember);
      return { user: { bot: bots.has(options.user) }, roles: {
        cache: new Collection([...set].map((id) => [id, {}])),
        remove: async (roleId: unknown) => {
          assert.equal(typeof roleId, 'string');
          if (broken.has(options.user)) throw discordError(RESTJSONErrorCodes.MissingPermissions);
          hooks.onRemove?.(options.user, roleId as string);
          writes.push(`${options.user}:${roleId}`);
          set.delete(roleId as string);
        },
        add: async () => assert.fail('roles are never added'),
      } };
    } },
  } as unknown as Guild;
  return { held, writes, broken, bots, roles, hooks, discord: new DiscordLeagueGateway(guild, 'transactions') };
}
const run = (discord: DiscordLeagueGateway, value: ReturnType<typeof plan>, authorize = async () => {}) =>
  runSeasonRoleRemoval({ plan: value, discord, authorize });
const everyone = (count: number) => Array.from({ length: count }, (_, i) => person(`m${String(i).padStart(2, '0')}`, ['team-a', 'div-1']));
const rolesOf = (members: ReturnType<typeof person>[]) => Object.fromEntries(members.map((m) => [m.discordId, m.roleIds]));

test('plan lists only team and division roles, including Niflheim and inactive teams', () => {
  const value = plan([person('2', ['keep', 'team-n', 'div-niflheim', 'free']), person('1', ['team-old']), person('3', ['keep', 'free'])]);
  assert.deepEqual(value.roleIds, ['div-1', 'div-niflheim', 'team-a', 'team-n', 'team-old']);
  assert.deepEqual(value.members, [person('1', ['team-old']), person('2', ['div-niflheim', 'team-n'])]);
  assert.equal(value.includesFreeAgents, false);
});

test('Free Agent is listed only when chosen, and an overlapping configuration is refused', () => {
  const value = plan([person('3', ['keep', 'free'])], true);
  assert.ok(value.roleIds.includes('free'));
  assert.deepEqual(value.members, [person('3', ['free'])]);
  for (const includeFreeAgents of [true, false])
    assert.throws(() => buildSeasonRolePlan({ teams, members: [], freeAgentRoleId: 'div-1', includeFreeAgents }), LeagueMutationValidationError);
});

test('only approved roles are removed', async () => {
  const state = fake({ a: ['team-a', 'div-1', 'free', 'keep'] });
  const value = plan([person('a', ['team-a', 'div-1', 'free', 'keep'])]);
  assert.equal((await run(state.discord, value)).removed, 1);
  assert.deepEqual([...state.held.get('a')!], ['free', 'keep']);
});

test('running again after a stop halfway writes nothing for finished members', async () => {
  const members = everyone(30);
  const state = fake(rolesOf(members));
  const value = plan(members);
  state.hooks.onRemove = (id) => { if (id >= 'm15') throw Error('crash'); };
  await assert.rejects(() => run(state.discord, value), /crash/);
  delete state.hooks.onRemove;
  state.writes.length = 0;
  const progress: number[] = [];
  const result = await runSeasonRoleRemoval({ plan: value, discord: state.discord, authorize: async () => {}, onProgress: (done) => progress.push(done) });
  assert.deepEqual([result.alreadyClear, result.removed, state.writes.length], [15, 15, 30]);
  assert.ok(state.writes.every((write) => write >= 'm15'));
  assert.deepEqual(progress, [25, 30]);
});

test('one failure is recorded and the rest continue', async () => {
  const members = everyone(3);
  const state = fake(rolesOf(members));
  state.broken.add('m01');
  const result = await run(state.discord, plan(members));
  assert.equal(result.removed, 2);
  assert.deepEqual(result.failed, [{ discordId: 'm01', displayName: 'Player m01' }]);
});

test('five failures in a row stop the run', async () => {
  const members = everyone(8);
  const state = fake(rolesOf(members));
  for (const member of members.slice(0, 5)) state.broken.add(member.discordId);
  await assert.rejects(() => run(state.discord, plan(members)), /discord 50013/);
  assert.equal(state.writes.length, 0);
});

test('failed authorization or a privileged role means no writes', async () => {
  const members = everyone(2);
  const state = fake(rolesOf(members));
  await assert.rejects(() => run(state.discord, plan(members), async () => { throw Error('not staff'); }), /not staff/);
  state.roles.get('div-1')!.permissions = new PermissionsBitField(PermissionFlagsBits.ManageRoles);
  await assert.rejects(() => run(state.discord, plan(members)), LeagueMutationValidationError);
  state.roles.get('div-1')!.permissions = new PermissionsBitField();
  state.roles.get('team-n')!.editable = false;
  await assert.rejects(() => run(state.discord, plan(members)), LeagueMutationValidationError);
  assert.equal(state.writes.length, 0);
});

test('deleted roles are skipped, including one deleted midway', async () => {
  const state = fake({ a: ['team-a', 'div-1'] });
  state.roles.delete('team-old');
  state.hooks.onRemove = (_id, roleId) => { if (roleId === 'div-1') throw discordError(RESTJSONErrorCodes.UnknownRole); };
  const result = await run(state.discord, plan([person('a', ['team-a', 'div-1'])]));
  assert.deepEqual([result.removed, result.failed.length, state.writes], [1, 0, ['a:team-a']]);
});

test('members who left, before or during removal, and bots are not failures', async () => {
  const state = fake({ b: ['team-a'], c: ['team-a'] });
  state.bots.add('c');
  state.hooks.onRemove = (id) => { state.held.delete(id); };
  const result = await run(state.discord, plan([person('a', ['team-a']), person('b', ['team-a']), person('c', ['team-a'])]));
  assert.deepEqual([result.leftServer, result.alreadyClear, result.failed.length], [2, 1, 0]);
});

test('a removal that does not take effect is a failure', async () => {
  const state = fake({ a: ['team-a'] });
  state.held.get('a')!.delete = () => false;
  const result = await run(state.discord, plan([person('a', ['team-a'])]));
  assert.equal(result.failed.length, 1);
});

test('access lost during the first member read stops the whole step before any role is removed', async () => {
  const members = everyone(8);
  const state = fake(rolesOf(members));
  let checks = 0;
  await assert.rejects(() => run(state.discord, plan(members), async () => { if (++checks === 2) throw Error('access lost'); }), /access lost/);
  assert.equal(checks, 2);
  assert.deepEqual(state.writes, []);
});

test('an approving admin who left the server stops the step; players are not reported as gone', async () => {
  const members = everyone(3);
  const state = fake(rolesOf(members));
  let checks = 0;
  await assert.rejects(() => run(state.discord, plan(members), async () => {
    if (++checks > 1) throw discordError(RESTJSONErrorCodes.UnknownMember);
  }), { code: RESTJSONErrorCodes.UnknownMember });
  assert.deepEqual(state.writes, []);
});
