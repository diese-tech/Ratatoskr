import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHelpSections, HELP_SECTIONS, type HelpSection } from './help.js';

test('HELP_SECTIONS documents every entry with a non-empty usage and description', () => {
  for (const section of HELP_SECTIONS) {
    for (const entry of section.entries) {
      assert.ok(entry.usage.trim().length > 0, `usage must not be blank (section "${section.title}")`);
      assert.ok(entry.description.trim().length > 0, `description must not be blank (usage "${entry.usage}")`);
    }
  }
});

test('formatHelpSections omits sections with no entries', () => {
  const sections: HelpSection[] = [
    { title: 'Has Entries', entries: [{ usage: '/x', description: 'does x' }] },
    { title: 'Empty', entries: [] },
  ];

  const formatted = formatHelpSections(sections);
  assert.equal(formatted.length, 1);
  assert.equal(formatted[0].name, 'Has Entries');
});

test('formatHelpSections renders each entry as a usage line followed by its description', () => {
  const sections: HelpSection[] = [{ title: 'Section', entries: [{ usage: '/x arg:<y>', description: 'Does the thing.' }] }];

  const formatted = formatHelpSections(sections);
  assert.equal(formatted[0].value, '`/x arg:<y>`\nDoes the thing.');
});

test('every help section fits within Discord embed field limits', () => {
  for (const field of formatHelpSections(HELP_SECTIONS)) {
    assert.ok(field.value.length <= 1_024, `${field.name} is ${field.value.length} characters`);
  }
});

test('scout help explains the complete current workflow in plain language', () => {
  const scout = HELP_SECTIONS.find((section) => section.title.includes('Scout'));
  assert.ok(scout);
  const rendered = scout.entries.map((entry) => `${entry.usage}\n${entry.description}`).join('\n');

  for (const expected of [
    '/scout create',
    '/scout cancel',
    'require a Discord role to join',
    'Fill',
    'same time',
    'two games',
    'Shuffle',
    'Publish',
    'Replace player',
  ]) {
    assert.ok(rendered.includes(expected), `scout help should explain ${expected}`);
  }
});

test('admin help documents the read-only season status command', () => {
  const admin = HELP_SECTIONS.find((section) => section.title.includes('Admin Setup'));
  assert.ok(admin);
  const status = admin.entries.find((entry) => entry.usage.startsWith('/season status'));
  assert.ok(status);
  assert.match(status.description, /without changing|read-only/i);
});

test('admin help explains the previewed season close lifecycle and preserved Discord channels', () => {
  const close = HELP_SECTIONS.find((section) => section.title.includes('Season Turnover'))?.entries[0];
  assert.ok(close);
  assert.ok(close.usage.startsWith('/season close'), 'closing is the first turnover step');
  assert.match(close.usage, /checked:true/);
  assert.match(close.description, /preview/i);
  assert.match(close.description, /season number/i);
  assert.match(close.description, /archive/i);
  assert.match(close.description, /channels.*unchanged|does not change.*channels/i);
});

test('season turnover help documents the off-season commands with confirm:true', () => {
  const turnover = HELP_SECTIONS.find((section) => section.title.includes('Season Turnover'));
  assert.ok(turnover);
  for (const prefix of ['/season clear-rosters', '/season remove-roles', '/season start']) {
    const entry = turnover.entries.find((item) => item.usage.startsWith(prefix));
    assert.ok(entry, `${prefix} should be documented`);
    assert.match(entry.usage, /confirm:true/);
    assert.match(entry.description, /preview/i);
  }
  const remove = turnover.entries.find((item) => item.usage.startsWith('/season remove-roles'));
  assert.match(remove?.description ?? '', /free_agents:true/);
});
