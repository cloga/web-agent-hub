import assert from 'node:assert/strict';

export async function measureSessionActionRows({ send, evaluate, viewport, touch }) {
  const one = '.workspace-sessions .tree-session-item:has(.tree-session-actions > button:only-child)';
  const two = '.workspace-sessions .tree-session-item:has(.tree-session-actions > button + button)';
  const room = '.room-list .tree-session-item:has(.tree-session-actions > button + button)';
  const cases = [
    [one, 'current', 1], [two, 'current', 2], [room, 'current', 2],
    [one, 'wrapper-active', 1], [two, 'attention', 2], [two, 'idle', 2],
  ];
  if (touch) cases.push([two, 'narrow', 2]);
  const originalTheme = await evaluate('document.documentElement.getAttribute("data-theme")');
  const results = [];
  for (const theme of ['tech', 'business', 'playful']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    for (const [selector, state, count] of cases) {
      const targetSection = selector === room ? 'rooms' : 'machines';
      await evaluate(`(() => {
        const btn = document.querySelector('[data-sidebar-disclosure="${targetSection}"]');
        if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
      })()`);
      const { root: freshRoot } = await send('DOM.getDocument');
      const item = `document.querySelector(${JSON.stringify(selector)})`;
      const label = `${viewport}px ${touch ? 'touch' : 'mouse'} ${theme} ${selector === room ? 'room' : 'workspace'} ${state} ${count}-action`;
      const { nodeId } = await send('DOM.querySelector', { nodeId: freshRoot.nodeId, selector });
      assert.ok(nodeId, `${label}: the real sidebar must render this fixture.`);
      const original = await evaluate(`(() => {
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const original = [item.className, row.className, row.getAttribute('aria-current'), item.parentElement.style.inlineSize];
        item.classList.toggle('active', '${state}' === 'wrapper-active');
        item.classList.toggle('state-attention', '${state}' === 'attention');
        row.classList.toggle('state-attention', '${state}' === 'attention');
        if ('${state}' === 'current') row.setAttribute('aria-current', 'true');
        else row.removeAttribute('aria-current');
        if ('${state}' === 'narrow') item.parentElement.style.inlineSize = '180px';
        return original;
      })()`);
      const measure = () => evaluate(`(() => {
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const title = row.querySelector('.tree-session-title').getBoundingClientRect();
        const actions = item.querySelector('.tree-session-actions');
        const box = actions.getBoundingClientRect();
        const fade = getComputedStyle(actions, '::before');
        const star = item.querySelector('.favorite-star')?.getBoundingClientRect();
        const buttons = [...actions.querySelectorAll('button')];
        const rowBox = row.getBoundingClientRect();
        const itemStyle = getComputedStyle(item);
        const rowStyle = getComputedStyle(row);
        const actionStyle = getComputedStyle(actions);
        const separate = (a, b) => a.right <= b.left + 0.1 || b.right <= a.left + 0.1
          || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1;
        const centered = (a, b) => Math.abs(a.top + a.bottom - b.top - b.bottom) <= 2;
        return {
          itemBackground: itemStyle.backgroundColor, rowBackground: rowStyle.backgroundColor,
          marked: itemStyle.boxShadow !== 'none' || rowStyle.boxShadow !== 'none',
          actionBackground: actionStyle.backgroundColor, actionImage: actionStyle.backgroundImage,
          fadeBackground: fade.backgroundColor, fadeImage: fade.backgroundImage,
          actionsVisible: actionStyle.opacity === '1' && actionStyle.pointerEvents === 'auto',
          count: buttons.length,
          fitsButtons: Math.abs(box.width - buttons.reduce((sum, button) => sum + button.getBoundingClientRect().width, 0)) <= 0.1,
          rowHeight: rowBox.height, titleWidth: title.width,
          clearOfTitle: separate({ ...box.toJSON(), left: box.left - parseFloat(fade.width) }, title),
          hasStar: Boolean(star),
          starClear: !star || (separate(star, title) && separate(star, box)),
          starAlignedWithActions: !star || centered(star, box),
          singleRow: centered(title, box) && centered(title, rowBox),
          fallbackSpaced: title.top - rowBox.top >= 4 && box.top > title.bottom && rowBox.bottom - box.bottom >= 4,
        };
      })()`);
      const idle = await measure();
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      const hover = await measure();
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      await evaluate(`${item}.querySelector('.room-edit-btn').focus({ preventScroll: true })`);
      const focus = await measure();
      await evaluate(`(() => {
        document.activeElement.blur();
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const [className, rowClassName, current, inlineSize] = ${JSON.stringify(original)};
        item.className = className;
        row.className = rowClassName;
        if (current === null) row.removeAttribute('aria-current');
        else row.setAttribute('aria-current', current);
        item.parentElement.style.inlineSize = inlineSize;
      })()`);
      results.push({ label, state, count, star: selector !== room, mobile: touch || viewport <= 768, idle, hover, focus });
    }
  }
  await evaluate(`(() => {
    const theme = ${JSON.stringify(originalTheme)};
    if (theme === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.dataset.theme = theme;
    const btn = document.querySelector('[data-sidebar-disclosure="machines"]');
    if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
  })()`);
  return results;
}
