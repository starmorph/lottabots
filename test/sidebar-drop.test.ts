import test from 'node:test';
import assert from 'node:assert/strict';
import { applySidebarMove, sidebarDropBefore, sidebarMoveChangesOrder } from '../web/lib/sidebar-drop.ts';
import { sameSidebarGroup, sortSidebarBots } from '../shared/contracts/bot-sidebar.ts';
import type { Sidebar } from '../shared/contracts/entities.ts';

const rows = [
  { id: 'scout', top: 32, bottom: 96 },
  { id: 'maker', top: 98, bottom: 162 },
  { id: 'reviewer', top: 164, bottom: 228 },
];

test('section headers and gaps select the adjacent insertion point instead of the section end', () => {
  assert.equal(sidebarDropBefore(rows, 16, 'visitor'), 'scout');
  assert.equal(sidebarDropBefore(rows, 97, 'visitor'), 'maker');
  assert.equal(sidebarDropBefore(rows, 163, 'visitor'), 'reviewer');
  assert.equal(sidebarDropBefore(rows, 240, 'visitor'), null);
});

test('crossing a row midpoint changes the visible insertion boundary in either direction', () => {
  assert.equal(sidebarDropBefore(rows, 129, 'visitor'), 'maker');
  assert.equal(sidebarDropBefore(rows, 130, 'visitor'), 'reviewer');
  assert.equal(sidebarDropBefore(rows, 195, 'visitor'), 'reviewer');
  assert.equal(sidebarDropBefore(rows, 196, 'visitor'), null);
});

test('the dragged bot never becomes its own destination', () => {
  assert.equal(sidebarDropBefore(rows, 100, 'maker'), 'reviewer');
  assert.equal(sidebarDropBefore(rows, 160, 'maker'), 'reviewer');
  assert.equal(sidebarDropBefore(rows, 16, 'scout'), 'maker');
  assert.equal(sidebarDropBefore([], 100, 'scout'), null);
});

test('unchanged positions are not saved while moves between sections still are', () => {
  const ids = rows.map(row => row.id);
  assert.equal(sidebarMoveChangesOrder(ids, 'scout', 'maker'), false);
  assert.equal(sidebarMoveChangesOrder(ids, 'maker', 'reviewer'), false);
  assert.equal(sidebarMoveChangesOrder(ids, 'reviewer', null), false);
  assert.equal(sidebarMoveChangesOrder(ids, 'scout', null), true);
  assert.equal(sidebarMoveChangesOrder(ids, 'reviewer', 'scout'), true);
  assert.equal(sidebarMoveChangesOrder(ids, 'visitor', null), true);
  assert.equal(sidebarMoveChangesOrder([], 'visitor', null), true);
});

test('optimistic moves stay in place across stale polls without rolling back fresh content', () => {
  const bots = rows.map(row => ({id: row.id, content: 'original', sidebar: {} as Sidebar}));
  const move = {id: 'reviewer', pinned: false, section: '', beforeId: 'scout'};
  const ids = (items: typeof bots) => sortSidebarBots(items).map(bot => bot.id);
  const optimistic = applySidebarMove(bots, move);
  assert.deepEqual(ids(optimistic), ['reviewer', 'scout', 'maker']);
  const poll = bots.map(bot => ({...bot, content: 'new message', sidebar: {...bot.sidebar, unread: true}}));
  const pending = applySidebarMove(poll, move);
  assert.deepEqual(ids(pending), ids(optimistic));
  assert.ok(pending.every(bot => bot.content === 'new message' && bot.sidebar.unread));
  assert.deepEqual(applySidebarMove(pending, move), pending);
  // Removing the projection on failure exposes the latest server state, not an old snapshot.
  assert.deepEqual(ids(poll), ['scout', 'maker', 'reviewer']);
  assert.ok(bots.every(bot => Object.keys(bot.sidebar).length === 0));
});

test('optimistic moves use server ordering for sections, pinned groups and excluded peers', () => {
  const bots = [
    {id: 'scout', sidebar: {order: 4}},
    {id: 'maker', sidebar: {section: 'Research', order: 7}},
    {id: 'reviewer', sidebar: {section: 'Research', order: 2}},
    {id: 'hidden', sidebar: {section: 'Research', hidden: true}},
    {id: 'deleting', sidebar: {section: 'Research'}, deletingAt: 1},
  ];
  const move = {id: 'scout', pinned: false, section: 'Research', beforeId: 'maker'};
  const result = applySidebarMove(bots, move);
  assert.deepEqual(sortSidebarBots(result.filter(bot => !bot.sidebar.hidden && !bot.deletingAt)).map(bot => bot.id), ['reviewer', 'scout', 'maker']);
  assert.strictEqual(result[3], bots[3]);
  assert.strictEqual(result[4], bots[4]);
  const pinned = applySidebarMove(result, {...move, pinned: true, section: '', beforeId: null});
  assert.deepEqual(pinned.filter(bot => sameSidebarGroup(bot.sidebar, {pinned: true})).map(bot => bot.id), ['scout']);
  assert.strictEqual(applySidebarMove(bots, {...move, beforeId: 'missing'}), bots);
});
