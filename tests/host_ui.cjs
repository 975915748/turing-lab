const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const site = process.argv[2];
const artifacts = path.resolve(__dirname, '../artifacts');
fs.mkdirSync(artifacts, { recursive: true });
async function mutate(context, route, data, method = 'POST') {
  const me = await (await context.request.get(site + '/api/me')).json();
  const response = await context.request.fetch(site + route, { method, data,
    headers: me.user ? { 'X-CSRF-Token': me.user.csrf } : {} });
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}
async function submit(page, form, fields) {
  if (form === 'room') {
    const disclosure = page.locator('#createRoomDetails');
    if (await disclosure.count() && !(await disclosure.evaluate(el => el.open))) {
      await disclosure.locator('summary').click();
    }
  }
  const node = page.locator(`form[data-form="${form}"]`);
  for (const [name, value] of Object.entries(fields)) {
    const input = node.locator(`[name="${name}"]`);
    if (await input.evaluate(el => el.tagName === 'SELECT')) await input.selectOption(value);
    else await input.fill(value);
  }
  await node.locator('[type="submit"]').click();
}
async function scene(page,name){
  const menu=page.locator('[data-action="room-menu"]');
  if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
  await page.locator('.room-view-menu [data-view="'+name+'"]').click();
}
async function screenshot(page, name) {
  await page.screenshot({ path: path.join(artifacts, name), fullPage: true, animations: 'disabled' });
}
async function logout(page) {
  const loginForm=page.locator('form[data-form="login"]');
  if(await loginForm.isVisible())return;
  const button=page.locator('[data-action="profile-logout"]');
  if(!(await button.count())){
    const profile=page.locator('[data-action="personal-center"]');
    if(await profile.count()&&await profile.isEnabled())await profile.click();
  }
  if(!(await button.count())){
    const basic=page.locator('[data-profile-section="basic"]');
    if(await basic.count()){
      if(!(await basic.isVisible())){
        const menu=page.locator('[data-action="profile-menu"]');
        if(await menu.count()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
      }
      await basic.click();
    }
  }
  await button.waitFor({state:'visible'});
  await button.click();
  await page.locator('form[data-form="login"]').waitFor();
}

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await hostContext.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => dialog.accept());
  try {
    await page.goto(site);
    await page.locator('.auth').waitFor();
    await page.waitForFunction(() => window.turingDimensionUI?.version === '1.2.1');
    await page.waitForFunction(() => document.body.dataset.view === 'login');
    assert.equal(await page.locator('.dimension-constellation').count(), 1);
    assert.equal(await page.locator('.dimension-constellation .constellation-node').count(), 5);
    const grainBackground = await page.evaluate(() =>
      getComputedStyle(document.body, '::before').backgroundImage
    );
    assert.match(grainBackground, /dimension-grain\.svg/);
    assert.equal(await page.locator('#fontSize').inputValue(), '16');
    assert.equal(await page.locator('.dimension-atom-anchor').count(), 1);
    assert.equal(await page.locator('.dimension-atom .atom-orbit-path').count(), 3);
    assert.equal(await page.locator('.dimension-atom .atom-electron').count(), 3);
    assert.equal(await page.locator('.dimension-atom .atom-nucleus-core').count(), 1);
    assert.equal(await page.locator('.dimension-atom .atom-nucleus-satellite').count(), 0);
    const electronStart = await page.locator('.dimension-atom .electron-a').boundingBox();
    await page.waitForTimeout(400);
    const electronMoved = await page.locator('.dimension-atom .electron-a').boundingBox();
    assert(electronStart && electronMoved);
    assert(Math.hypot(electronMoved.x - electronStart.x, electronMoved.y - electronStart.y) > 3,
      'The first electron must move along its orbit without user input');

    // Observe all three electrons for 30 seconds: each sample must move smoothly,
    // and each orbit must return near its starting phase after one full period.
    const atomSamples = [];
    for (let sample = 0; sample < 61; sample += 1) {
      await page.waitForTimeout(500);
      atomSamples.push(await page.locator('.dimension-atom .atom-electron').evaluateAll(nodes =>
        nodes.map(node => {
          const rect = node.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        })
      ));
    }
    for (let electron = 0; electron < 3; electron += 1) {
      const steps = atomSamples.slice(1).map((sample, index) =>
        Math.hypot(
          sample[electron].x - atomSamples[index][electron].x,
          sample[electron].y - atomSamples[index][electron].y
        )
      );
      assert(steps.every(distance => distance > .2 && distance < 90),
        'Electron ' + electron + ' must move continuously without a visible jump');
    }
    for (const [electron, periodSamples] of [[0, 16], [1, 22], [2, 28]]) {
      const start = atomSamples[0][electron];
      const cycle = atomSamples[periodSamples][electron];
      assert(Math.hypot(cycle.x - start.x, cycle.y - start.y) < 20,
        'Electron ' + electron + ' must complete a smooth full orbit');
    }
    const atomViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    fs.writeFileSync(
      path.join(artifacts, 'atom-motion-30s.json'),
      JSON.stringify({
        page: 'login',
        viewportCssPixels: atomViewport,
        durationMs: 30500,
        sampleIntervalMs: 500,
        orbitalPeriodsMs: [8000, 11000, 14000],
        coordinates: 'CSS viewport pixels; each point is the electron center',
        samples: atomSamples.map((electrons, index) => ({
          elapsedMs: (index + 1) * 500,
          electrons
        }))
      }, null, 2)
    );
    await page.screenshot({ path: path.join(artifacts, 'atom-motion-30s.png'), fullPage: true });

    await page.evaluate(() => {
      const svg = document.querySelector('.dimension-atom');
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.__atomPausedAt = svg.getCurrentTime();
    });
    await page.waitForTimeout(180);
    const pausedAt = await page.evaluate(() => document.querySelector('.dimension-atom').getCurrentTime());
    const pauseReference = await page.evaluate(() => window.__atomPausedAt);
    assert(Math.abs(pausedAt - pauseReference) < 0.03,
      'The atom timeline must pause while the page is hidden');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
    });
    await page.waitForTimeout(180);
    const resumedAt = await page.evaluate(() => document.querySelector('.dimension-atom').getCurrentTime());
    assert(resumedAt > pausedAt, 'The atom timeline must resume from its previous phase');

    const reducedContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce'
    });
    const reducedPage = await reducedContext.newPage();
    await reducedPage.goto(site);
    await reducedPage.locator('.auth').waitFor();
    await reducedPage.waitForFunction(() => window.turingDimensionUI?.version === '1.2.1');
    await reducedPage.waitForFunction(() => document.body.dataset.view === 'login');
    assert.equal(await reducedPage.locator('.dimension-atom-anchor').count(), 1);
    assert.notEqual(
      await reducedPage.locator('.dimension-atom-anchor').evaluate(el => getComputedStyle(el).display),
      'none'
    );
    assert.equal(await reducedPage.locator('.dimension-atom').evaluate(svg => svg.animationsPaused()), true);
    await reducedPage.emulateMedia({ reducedMotion: 'no-preference' });
    await reducedPage.waitForFunction(() => !document.querySelector('.dimension-atom').animationsPaused());
    await reducedContext.close();

    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'dark');
    assert.equal(await page.evaluate(() =>
      getComputedStyle(document.body, '::before').mixBlendMode
    ), 'screen');
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'light');

    await page.locator('[data-action="tab-register"]').click();
    assert.equal(await page.locator('#authUsername').getAttribute('placeholder'), '请输入用户名。');
    assert.equal(await page.getByText('注册后平台会分配唯一 UID。', { exact: true }).count(), 1);
    await submit(page, 'register', { username: '普通房主', password: 'host-password' });
    await page.locator('form[data-form="room"]').waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.body.dataset.view === 'lobby');
    assert.equal(
      await page.locator('.dimension-caption').evaluate(el => getComputedStyle(el).display),
      'none',
      'The fixed Turing caption must not overlap lobby content'
    );
    await page.waitForFunction(() =>
      document.querySelector('form[data-form="room"]')?.dataset.communityEnhanced === 'true' &&
      document.querySelector('#communityLobbyPanels')
    );
    assert.equal(await page.locator('form[data-form="join"]').isVisible(), true);
    assert.equal(await page.locator('#createRoomDetails').evaluate(el => el.open), false);
    assert.equal(await page.locator('#communityLobbyPanels').count(), 1);
    assert.equal(await page.evaluate(() => {
      const join = document.querySelector('#lobbyJoinSection');
      const create = document.querySelector('#createRoomDetails');
      const panels = document.querySelector('#communityLobbyPanels');
      return !!(join && create && panels &&
        (join.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        (create.compareDocumentPosition(panels) & Node.DOCUMENT_POSITION_FOLLOWING));
    }), true);
    await page.locator('#joinRoomCode').focus();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'joinRoomCode');
    await screenshot(page, 'lobby-desktop-1440.png');
    await page.setViewportSize({ width: 1920, height: 1080 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'lobby-desktop-1920.png');
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const lobbyAtom = page.locator('.dimension-atom-anchor');
    await page.waitForFunction(() => {
      const atom = document.querySelector('.dimension-atom-anchor');
      if (!atom) return false;
      const width = Number.parseFloat(getComputedStyle(atom).width);
      return width >= 150 && width <= 190;
    }, null, { timeout: 5000 });
    const lobbyAtomWidth = await lobbyAtom.evaluate(el => Number.parseFloat(getComputedStyle(el).width));
    assert(lobbyAtomWidth >= 150 && lobbyAtomWidth <= 190,
      'The lobby atom must settle at its compact mobile width; got ' + lobbyAtomWidth + 'px');
    await screenshot(page, 'lobby-mobile-390.png');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.waitForFunction(() => {
      const node = document.querySelector('.dimension-constellation .node-lobby');
      return node?.classList.contains('is-active') && Number(getComputedStyle(node).opacity) >= 0.8;
    });
    assert.equal(await page.getByText('请输入房主分享的房间邀请码（不是网站密码）。', { exact: true }).count(), 0);
    await page.locator('#createRoomDetails summary').click();
    assert.equal(await page.locator('#createRoomDetails').evaluate(el => el.open), true);
    await submit(page, 'room', { title: '房间重复使用验收' });
    for (const [view,node] of [['round','match'],['prepare','match'],['human-judges','human-judges'],['ai','ai'],['settings','admin'],['participants','admin']]) {
      await page.locator(`[data-action="room-view"][data-view="${view}"]`).click();
      await page.waitForFunction(
        expected => document.body.dataset.view === 'room' && document.body.dataset.roomView === expected,
        view
      );
      await page.waitForFunction(nodeName => {
        const node = document.querySelector('.dimension-constellation .node-' + nodeName);
        return node?.classList.contains('is-active') && Number(getComputedStyle(node).opacity) >= 0.8;
      }, node);
    }
    await page.getByRole('heading', { name: '参赛者', exact: true }).waitFor();
    const roomColumns = await page.evaluate(() => {
      const nav = document.querySelector('.room-view-menu').getBoundingClientRect();
      const main = document.querySelector('.room-layout > .stack').getBoundingClientRect();
      const auxiliary = document.querySelector('.room-layout > .aside').getBoundingClientRect();
      return { navRight: nav.right, mainLeft: main.left, mainRight: main.right, auxiliaryLeft: auxiliary.left };
    });
    assert(roomColumns.navRight <= roomColumns.mainLeft + 2, 'Room navigation must be left of the workspace');
    assert(roomColumns.mainRight <= roomColumns.auxiliaryLeft + 2, 'Auxiliary roster must sit right of the workspace');

    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const mobileAtomStart = await page.locator('.dimension-atom .electron-a').boundingBox();
    await page.waitForTimeout(350);
    const mobileAtomMoved = await page.locator('.dimension-atom .electron-a').boundingBox();
    assert(mobileAtomStart && mobileAtomMoved &&
      Math.hypot(mobileAtomMoved.x - mobileAtomStart.x, mobileAtomMoved.y - mobileAtomStart.y) > 2,
      'The atom must keep moving on mobile');
    await screenshot(page, 'room-mobile-390.png');
    const auxiliary = page.locator('details[data-room-auxiliary]');
    if (await auxiliary.evaluate(el => el.open)) await auxiliary.locator('summary').click();
    assert.equal(await auxiliary.evaluate(el => el.open), false);
    await page.locator('[data-action="room-menu"]').click();
    await page.locator('.room-view-menu [data-view="ai"]').click();
    assert.equal(await auxiliary.evaluate(el => el.open), false, 'Auxiliary collapse state must survive room rerenders');
    await page.setViewportSize({ width: 360, height: 800 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-mobile-360.png');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForFunction(() => document.querySelector('details[data-room-auxiliary]')?.open === true);
    assert.equal(
      await auxiliary.evaluate(el => el.open),
      true,
      'Auxiliary roster and rounds must reopen when returning to desktop width'
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-desktop-1920.png');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.room-view-menu [data-view="ai"]').click();
    await submit(page, 'add-ai', { name: '手工AI' });
    const info = await (await hostContext.request.get(site + '/api/me')).json();
    const rid = info.rooms[0].id;
    const base = `/api/rooms/${rid}`;
    const room = await (await hostContext.request.get(site + base)).json();
    assert.equal(room.is_admin, false);
    assert.equal(room.can_manage, true);
    const playerContext = await browser.newContext();
    await mutate(playerContext, '/api/register', { username: '参赛玩家', password: 'player-password' });
    await mutate(playerContext, '/api/join', { code: room.invite_code });
    const playerPage = await playerContext.newPage();
    playerPage.setDefaultTimeout(10000);
    playerPage.on('pageerror', error => errors.push(String(error)));
    await page.locator('[data-action="sync"]').click();

    // Hovering filled controls must not replace their selected/danger colors in either theme.
    await page.locator('[data-action="room-view"][data-view="participants"]').click();
    const selectedNav = page.locator('.room-view-menu button.room-view-link.active[data-view="participants"]');
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'danger-hover-probe';
      button.type = 'button';
      button.className = 'danger';
      button.textContent = '危险操作悬停测试';
      document.body.append(button);
    });
    const dangerButton = page.locator('#danger-hover-probe');
    await selectedNav.waitFor({ state: 'visible' });
    await dangerButton.waitFor({ state: 'visible' });

    const selectedNavSelector = '.room-view-menu button.room-view-link.active[data-view="participants"]';
    const dangerButtonSelector = '#danger-hover-probe';

    async function waitForExpectedColors(selector, theme, background, border) {
      await page.waitForFunction(({ selector, theme, background, border }) => {
        if (document.body.dataset.theme !== theme) return false;
        const control = document.querySelector(selector);
        if (!control) return false;

        function resolveColor(property, value) {
          const probe = document.createElement('span');
          probe.style.setProperty(property, value);
          document.body.append(probe);
          const color = getComputedStyle(probe).getPropertyValue(property);
          probe.remove();
          return color;
        }

        const expectedText = resolveColor('color', 'var(--buttontext)');
        const expectedBackground = resolveColor('background-color', background);
        const expectedBorder = resolveColor('border-color', border);
        const style = getComputedStyle(control);
        const text = control.querySelector('strong, span');
        return style.color === expectedText &&
          style.backgroundColor === expectedBackground &&
          style.borderColor === expectedBorder &&
          (!text || getComputedStyle(text).color === expectedText);
      }, { selector, theme, background, border }, { timeout: 10000 });
    }

    async function assertHoverPreservesColors(locator, label, selector, theme, background, border) {
      const control = locator.first();
      await waitForExpectedColors(selector, theme, background, border);
      const before = await control.evaluate(el => {
        const style = getComputedStyle(el);
        const text = el.querySelector('strong, span');
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
          childColor: text ? getComputedStyle(text).color : null
        };
      });
      await control.hover();
      await waitForExpectedColors(selector, theme, background, border);
      const after = await control.evaluate(el => {
        const style = getComputedStyle(el);
        const text = el.querySelector('strong, span');
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
          childColor: text ? getComputedStyle(text).color : null
        };
      });
      assert.deepEqual(after, before, label + ' hover must preserve its foreground and background');
    }

    // Move off the navigation button so the first assertion compares its
    // normal selected state with the actual hover state.
    await page.mouse.move(0, 0);
    await assertHoverPreservesColors(
      selectedNav, 'Selected room navigation', selectedNavSelector,
      'light', 'var(--button)', 'var(--button)'
    );
    await assertHoverPreservesColors(
      dangerButton, 'Danger action', dangerButtonSelector,
      'light', 'var(--danger)', 'color-mix(in srgb, var(--danger) 55%, transparent)'
    );
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'dark');
    await assertHoverPreservesColors(
      selectedNav, 'Selected room navigation (dark theme)', selectedNavSelector,
      'dark', 'var(--button)', 'var(--button)'
    );
    await assertHoverPreservesColors(
      dangerButton, 'Danger action (dark theme)', dangerButtonSelector,
      'dark', 'var(--danger)', 'color-mix(in srgb, var(--danger) 55%, transparent)'
    );
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'light');
    await waitForExpectedColors(
      selectedNavSelector, 'light', 'var(--button)', 'var(--button)'
    );
    await dangerButton.evaluate(el => { el.hidden = true; });

    // Room public chat is live across pages, persists on refresh, and renders plain text safely.
    await page.locator('[data-action="room-view"][data-view="round"]').click();
    await playerPage.goto(site + `#room=${rid}`);
    await playerPage.locator('.chat-card').waitFor();
    const longChat = '字'.repeat(2000) + '🙂';
    await submit(playerPage, 'chat', { text: longChat });
    await playerPage.locator('form[data-form="chat"]').getByText('消息不能超过 2000 字').waitFor();
    assert.equal(await playerPage.locator('#roomChatInput').inputValue(), longChat);
    assert.equal((await (await playerContext.request.get(site + base + '/chat?match_number=1')).json()).messages.length, 0);
    await submit(playerPage, 'chat', { text: '字'.repeat(1999) + '🙂' });
    await page.locator('.chat-body').filter({ hasText: '字'.repeat(1999) + '🙂' }).waitFor();
    await submit(playerPage, 'chat', { text: '<script>alert(1)</script>' });
    await page.locator('.chat-body').filter({ hasText: '<script>alert(1)</script>' }).waitFor();
    assert.equal(await page.locator('.chat-body script').count(), 0);
    await submit(page, 'chat', { text: '房主发来的消息' });
    await playerPage.locator('.chat-body').filter({ hasText: '房主发来的消息' }).waitFor();
    await playerPage.reload();
    await playerPage.locator('.chat-body').filter({ hasText: '房主发来的消息' }).waitFor();

    // Visual coverage: chat on desktop/mobile in both light and dark themes.
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
    await screenshot(page, 'room-chat-desktop-light.png');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
    await screenshot(page, 'room-chat-desktop-dark.png');
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-chat-mobile-dark.png');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-chat-mobile-light.png');
    await page.setViewportSize({ width: 1440, height: 1000 });

    async function delayedChatProbe(text, mutateState, verifyState) {
      let capturedResolve, releaseResolve;
      const captured = new Promise(resolve => { capturedResolve = resolve; });
      const release = new Promise(resolve => { releaseResolve = resolve; });
      const pattern = `**/api/rooms/${rid}/chat`;
      const handler = async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        capturedResolve();
        await release;
        await route.fulfill({ response });
      };
      await playerPage.route(pattern, handler);
      const form = playerPage.locator('form[data-form="chat"]');
      await form.locator('[name="text"]').fill(text);
      await form.locator('[type="submit"]').click();
      await captured;
      await mutateState();
      releaseResolve();
      await playerPage.waitForTimeout(250);
      await verifyState();
      await playerPage.unroute(pattern, handler);
    }

    // A late success response after the client has observed formal completion must not restore chat.
    await delayedChatProbe('完赛后不得回填的旧消息',
      async () => playerPage.evaluate(() => {
        state.room.status = 'finished';
        state.chat = [];
        state.chatDraft = '';
        renderRoom();
      }),
      async () => {
        assert.equal(await playerPage.getByText('完赛后不得回填的旧消息', { exact: true }).count(), 0);
        assert.equal(await playerPage.evaluate(() => state.chat.length), 0);
      });
    await playerPage.reload();
    await playerPage.locator('.chat-card').waitFor();

    // A response from the previous room must not enter the new room state or clear its draft.
    await delayedChatProbe('切房后不得串入的旧消息',
      async () => playerPage.evaluate(() => {
        state.roomId = 999999;
        state.room = { id: 999999, match_number: 77, status: 'open', is_judge: false };
        state.chat = [];
        state.chatDraft = '新房间仍在编辑的草稿';
      }),
      async () => {
        const probe = await playerPage.evaluate(() => ({ chat: state.chat, draft: state.chatDraft }));
        assert.deepEqual(probe.chat, []);
        assert.equal(probe.draft, '新房间仍在编辑的草稿');
      });
    await playerPage.reload();
    await playerPage.locator('.chat-card').waitFor();

    // Pause delivery of the successful POST. The latest draft must be
    // compared after the ACK, without rebuilding the room or duplicating the message.
    async function chatAckDraftProbe(sent, nextDraft) {
      await playerPage.evaluate(() => {document.querySelector('#toast').textContent='';});
      const input = playerPage.locator('#roomChatInput');
      await delayedChatProbe(sent, async () => {
        assert.equal(await input.inputValue(),sent);
        if(nextDraft!==null)await input.fill(nextDraft);
      }, async () => {
        await playerPage.waitForFunction(() => document.querySelector('#toast').textContent === '消息已发送');
        const expected=nextDraft??'';
        assert.equal(await playerPage.evaluate(() => state.chatDraft),expected);
        assert.equal(await input.inputValue(),expected);
        assert.equal(await playerPage.locator('.chat-body').filter({hasText:sent}).count(),1);
      });
    }
    await chatAckDraftProbe('回执等待期间已发送的消息','回执等待期间新输入的未发送草稿');
    await chatAckDraftProbe('正常发送后应清空的原草稿',null);

    // Personal center is available from the room, survives refresh, and returns to the same room.
    await page.locator('[data-action="personal-center"]').first().click();
    const profileForm = page.locator('form[data-form="profile-name"]');
    await profileForm.waitFor();
    assert.equal(await profileForm.locator('[name="display_name"]').count(), 1);
    await profileForm.locator('[name="display_name"]').fill('改名后的房主');
    await profileForm.locator('[type="submit"]').click();
    await page.getByText('名字已更新', { exact: true }).waitFor();
    await page.reload();
    await page.locator('form[data-form="profile-name"]').waitFor();
    assert.equal(await page.locator('[name="display_name"]').inputValue(), '改名后的房主');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#themeBtn').click();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'personal-center-mobile-dark.png');
    await page.locator('#themeBtn').click();
    await page.locator('[data-action="personal-back"]').click();
    await page.locator('.chat-card').waitFor();
    await page.setViewportSize({width:1440,height:1000});
    await scene(page,'prepare');

    await submit(page, 'question', { question: '第一场的问题' });
    await mutate(playerContext, base + '/answers', { text: '第一场的回答' });
    await page.locator('.room-view-menu [data-view="participants"]').click();
    const removeInProgress=page.locator('[data-action="remove-human"]');
    await removeInProgress.waitFor();
    assert(await removeInProgress.isDisabled());
    assert(await page.getByText('开赛后须保留至少两名参赛者。').isVisible());
    assert.equal(await page.locator('[data-action="start-round"],form[data-form="round-timer"]').count(),0);
    await page.locator('.room-view-menu [data-view="ai"]').click();
    await submit(page, 'ai-answer', { answer: '第一场AI回答' });
    await page.locator('#judgeNotice[open]').waitFor();
    await page.locator('#judgeNoticeClose').click();
    await scene(page,'prepare');
    await submit(page, 'verdict', { 'pred-A': 'AI', 'pred-B': 'Human', evidence: '判断依据' });
    await page.locator('.room-view-menu [data-view="round"]').click();
    const reveal = page.locator('[data-action="reveal"]');
    await reveal.waitFor();
    assert.equal(await reveal.count(), 1);
    await reveal.click();
    await page.locator('#match-results-title').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'match-results-title');
    assert(await page.locator('#match-results-title').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.top < innerHeight;
    }));
    await page.locator('[data-action="restart-match"]').waitFor();
    await screenshot(page, 'host-finished-desktop.png');
    await scene(page,'round');
    assert(await page.getByText('第一场的回答', { exact: true }).isVisible());
    const firstMatchNumber = await page.evaluate(() => state.room.match_number);
    await page.locator('[data-action="restart-match"]').click();
    await page.waitForFunction(previous => state.room?.match_number === previous + 1, firstMatchNumber);
    await scene(page,'prepare');
    await page.locator('form[data-form="question"]').waitFor();
    assert.equal(await page.locator('form[data-form="question"] textarea').inputValue(), '');
    assert.equal(await page.locator('#judgeNotice').getAttribute('open'), null);
    await submit(page, 'question', { question: '第二场的新问题' });
    await mutate(playerContext, base + '/answers', { text: '第二场人类回答' });
    await page.locator('.room-view-menu [data-view="ai"]').click();
    await submit(page, 'ai-answer', { answer: '第二场AI回答' });
    // Round 1 completion reminder must appear again in match 2.
    await page.locator('#judgeNotice[open]').waitFor();
    await page.locator('#judgeNoticeClose').click();
    await scene(page,'prepare');
    await submit(page, 'verdict', { 'pred-A': 'AI', 'pred-B': 'Human', evidence: '第二场依据' });
    const operatorContext = await browser.newContext();
    await mutate(operatorContext, '/api/login', {uid:'TL00000001', password:'browser-password'});
    const operator = await operatorContext.newPage();
    operator.on('pageerror', error => errors.push(String(error)));
    operator.on('dialog', dialog => dialog.accept());
    await operator.goto(site + '#room=' + rid);
    await operator.locator('#judgeNotice[open]').waitFor();
    await operator.locator('#judgeNoticeClose').click();
    await operator.locator('[data-action="reveal"]').click();
    await operator.locator('#match-results-title').waitFor();
    await page.locator('#match-results-title').waitFor();
    await playerPage.locator('#match-results-title').waitFor();
    for (const viewer of [page, playerPage]) {
      await viewer.locator('#match-results').getByText('第二场依据',{exact:true}).waitFor();
      assert.equal(await viewer.locator('[data-action="match-results"]').count(),1);
    }
    await playerPage.locator('.room-view-menu [data-view="ai"]').click();
    await playerPage.getByRole('heading',{name:'本场 AI 席位人设',exact:true}).waitFor();
    assert.equal(await playerPage.locator('[data-form="add-ai"],[data-form="bind-ai-player-model"],[data-action="generate-ai-answers"]').count(),0);
    await playerPage.locator('[data-action="match-results"]').click();
    await screenshot(page, 'admin-reveal-ordinary-host-online.png');
    await operatorContext.close();
    await page.locator('[data-action="restart-match"]').waitFor();
    const strangerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mutate(strangerContext, '/api/register', { username: '不在该房间', password: 'stranger-password' });
    const stranger = await strangerContext.newPage();
    stranger.on('pageerror', error => errors.push(String(error)));
    await stranger.goto(site);
    await stranger.locator('form[data-form="room"]').waitFor({ state: 'attached' });
    assert.equal(await stranger.locator('[data-action="delete-records"]').count(),0);
    assert.equal(await playerPage.locator('[data-action="delete-records"]').count(),0);
    assert(await stranger.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const erase = page.locator(`[data-action="delete-records"][data-id="${rid}"]`);
    // The saved result remains until its owner confirms.
    await erase.waitFor();
    await screenshot(page, 'completed-rooms-mobile.png');
    await erase.click();
    await erase.waitFor({state:'detached'});
    await page.getByRole('heading', { name: '开始下一场比赛', exact: true }).waitFor();
    assert.equal(await page.getByText('第二场人类回答', { exact: true }).count(), 0);
    await screenshot(page, 'host-records-cleared.png');
    const secondMatchNumber = await page.evaluate(() => state.room.match_number);
    await page.locator('[data-action="restart-match"]').click();
    await page.waitForFunction(previous => state.room?.match_number === previous + 1, secondMatchNumber);
    await scene(page,'prepare');
    await page.locator('form[data-form="question"]').waitFor();
    // Retained question remains startable if its only judge account is deleted.
    const formerJudgeContext = await browser.newContext();
    const formerJudge = await mutate(formerJudgeContext, '/api/register', { username: '临时裁判', password: 'judge-password' });
    await mutate(hostContext, base + '/judges/assign', { uid: formerJudge.uid, label: '留题裁判' });
    await mutate(formerJudgeContext, base + '/judge-questions', { text: '已删裁判保留的问题' });
    const adminContext = await browser.newContext();
    await mutate(adminContext, '/api/login', { uid: 'TL00000001', password: 'browser-password' });
    await mutate(adminContext, `/api/admin/users/${formerJudge.uid}`, { confirm: true }, 'DELETE');
    await scene(page,'prepare');
    await page.locator('[data-action="start-round"]').waitFor();
    await page.locator('[data-action="start-round"]').click();
    await scene(page,'round');
    await page.locator('.question').filter({ hasText: '已删裁判保留的问题' }).waitFor();
    // Admin account controls and access to rooms owned by others.
    await logout(page);
    await page.locator('[data-action="toggle-legacy-login"]').click();
    await submit(page, 'login', { username: 'browser_admin', password: 'browser-password' });
    assert.equal(await page.locator('[data-action="manage-users"]').count(), 0);
    await page.locator('[data-action="personal-center"]').click();
    await page.getByRole('heading', { name: '基本资料', exact: true }).waitFor();
    assert.equal((await page.locator('.profile-nav-group summary').allTextContents())[0], '用户管理');
    await screenshot(page, 'admin-profile-desktop-light.png');
    await page.setViewportSize({width:390,height:844});
    await screenshot(page,'admin-profile-mobile-light.png');
    await page.locator('[data-action="profile-menu"]').click();
    await page.locator('[data-profile-section="users"]').click();
    const row = page.locator('[data-account-uid="TL00000003"]');
    await row.locator('[data-action="toggle-password-reset"]').click();
    await row.locator('[name="password"]').fill('changed-password');
    await row.locator('[type="submit"]').click();
    await page.locator('#toast').filter({ hasText: '密码已修改' }).waitFor();
    assert.equal((await playerContext.request.get(site + '/api/me')).status(), 401);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('.dimension-spiral-track').evaluate(
      node => getComputedStyle(node).animationName
    ), 'none');
    await screenshot(page, 'admin-accounts-mobile.png');
    await row.locator('[data-action="delete-account"]').click();
    await row.waitFor({ state: 'detached' });
    assert.equal((await playerContext.request.post(site + '/api/login', {
      data: { uid: 'TL00000003', password: 'changed-password' } })).status(), 401);
    await page.locator('[data-action="personal-back"]').click();
    await page.locator(`[data-action="open"][data-id="${rid}"]`).click();
    await page.locator('[data-action="room-menu"]').waitFor();
    await scene(page,'participants');
    await page.getByRole('heading', { name: '参赛者', exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('Browser acceptance passed: ordinary hosts, reuse, manager-only record deletion, admin accounts');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
